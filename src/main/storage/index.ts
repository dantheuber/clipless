import { app } from 'electron';
import { join } from 'path';
import { promises as fs } from 'fs';
import type {
  ClipItem,
  StoredClip,
  UserSettings,
  AppData,
  StorageStats,
  Template,
  SearchTerm,
  QuickTool,
  QuickClipsConfig,
  QuickClipsImportMode,
  GroupColours,
  TemplatesData,
  StorageMeta,
  StorageLoadError,
  StorageLoadState,
  StoredClipsSnapshot,
} from '../../shared/types';

// Import utility modules
import { DEFAULT_SETTINGS } from './defaults';
import { migrateData, migrateLegacyStorage } from './migration';
import {
  saveEncryptedJson,
  loadEncryptedJson,
  saveJsonFile,
  loadJsonFile,
  ensureDataDirectory,
  isEncryptionAvailable,
} from './file-operations';
import { convertToStoredClips, getClipStats } from './clips';
import { normalizeSettings, mergeSettings } from './settings';
import { SaveQueue } from './save-queue';
import { pruneGroupColours, mergeGroupColours } from './group-colours';
import {
  createTemplateObject,
  generateTemplateId,
  updateTemplateObject,
  sortTemplatesByOrder,
  reorderTemplatesArray,
} from './templates';
import { generateTextFromTemplate } from '../../shared/templates';
import {
  generateId,
  createSearchTermObject,
  updateSearchTermObject,
  sortSearchTermsByOrder,
  reorderSearchTermsArray,
} from './search-terms';
import {
  createQuickToolObject,
  updateQuickToolObject,
  sortQuickToolsByOrder,
  reorderQuickToolsArray,
  processQuickClipsConfig,
} from './quick-tools';
import { saveWindowBounds, getWindowBounds, deleteWindowBounds } from './window-bounds';
import { saveImage, loadImage, deleteImage, deleteAllImages } from './image-store';

const CURRENT_STORAGE_VERSION = 1;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_TEMPLATES_DATA: TemplatesData = {
  templates: [],
  searchTerms: [],
  quickTools: [],
};

class SecureStorage {
  private dataPath: string;
  private settingsPath: string;
  private clipsPath: string;
  private templatesPath: string;
  private metaPath: string;
  private isInitialized = false;
  private isBackgroundLoadComplete = false;
  // Set when the stored history could not be read; saves stay refused so it is not overwritten
  private loadError: StorageLoadError | null = null;

  // Domain-specific data stores
  private settings: UserSettings = DEFAULT_SETTINGS;
  private clips: StoredClip[] = [];
  private templatesData: TemplatesData = { ...DEFAULT_TEMPLATES_DATA };
  private meta: StorageMeta = { version: __APP_VERSION__, storageVersion: CURRENT_STORAGE_VERSION };

  // One write at a time per domain file; a save arriving mid-write waits and then writes
  private saveQueue = new SaveQueue();
  // Bumped by clearAllData. A write queued under an older value carries the deleted history
  // and is refused instead of written, so a clear cannot be undone by a save it overtook.
  private clearGeneration = 0;
  // True from the moment clearAllData starts refusing writes until the files are gone. A save
  // arriving mid-delete would otherwise capture the new generation and write the history it
  // still holds into place after the delete, undoing the clear.
  private clearing = false;

  // Exports still reading image files; clearAllData waits for these before it deletes
  private pendingExports = new Set<Promise<string>>();

  private onBackgroundLoadComplete?: () => void;

  constructor() {
    // Store data in the user data directory
    const userDataPath = app.getPath('userData');
    this.dataPath = join(userDataPath, 'clipless-data');
    this.settingsPath = join(this.dataPath, 'settings.enc');
    this.clipsPath = join(this.dataPath, 'clips.enc');
    this.templatesPath = join(this.dataPath, 'templates.enc');
    this.metaPath = join(this.dataPath, 'meta.json');
    console.log(`Secure storage initialized at: ${this.dataPath}`);
  }

  /**
   * Initialize the storage system
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    // Start with default data immediately for fast startup
    this.settings = { ...DEFAULT_SETTINGS };
    this.clips = [];
    this.templatesData = { ...DEFAULT_TEMPLATES_DATA };
    this.meta = { version: __APP_VERSION__, storageVersion: CURRENT_STORAGE_VERSION };
    this.isInitialized = true;

    // Load actual data in the background
    this.loadDataInBackground();
  }

  /**
   * Load data in the background without blocking initialization
   */
  private async loadDataInBackground(): Promise<void> {
    const generation = this.clearGeneration;
    try {
      // Ensure data directory exists
      await ensureDataDirectory(this.dataPath);

      // Check if safeStorage is available
      if (!isEncryptionAvailable()) {
        console.warn('Encryption not available, keeping default data');
        this.loadError = {
          message: 'Encryption is not available on this system',
          recoverable: true,
        };
        this.isBackgroundLoadComplete = true;
        this.onBackgroundLoadComplete?.();
        return;
      }

      // Migrate legacy data.enc if needed
      await migrateLegacyStorage(this.dataPath);

      // Load each domain independently
      await this.loadAllDomains();

      // Mark background loading as complete and notify
      this.isBackgroundLoadComplete = true;
      this.onBackgroundLoadComplete?.();
    } catch (error) {
      console.error('Failed to load data in background:', error);
      // Keep using default data, but refuse to write over the unread history. Nothing that
      // lands here (a missing directory, a failed migration) is known to repeat on the next
      // launch, so a restart is worth suggesting. A clear during the load refuses the load's
      // own writes (the inline-image migration's save); that history is deleted, so the
      // refusal is not a load failure, and recording it would block every save after the clear.
      if (generation === this.clearGeneration) {
        this.loadError = { message: errorMessage(error), recoverable: true };
      }
      this.isBackgroundLoadComplete = true;
      this.onBackgroundLoadComplete?.();
    }
  }

  /**
   * Load all domain-specific data files
   */
  private async loadAllDomains(): Promise<void> {
    // Load settings
    try {
      const loadedSettings = await loadEncryptedJson<UserSettings>(this.settingsPath);
      if (loadedSettings && typeof loadedSettings === 'object') {
        this.settings = { ...DEFAULT_SETTINGS, ...loadedSettings };
      }
    } catch (error) {
      if ((error as Error).message !== 'FILE_NOT_FOUND') {
        console.error('Failed to load settings:', error);
      }
    }

    // Load clips
    try {
      const loadedClips = await loadEncryptedJson<StoredClip[]>(this.clipsPath);
      if (Array.isArray(loadedClips)) {
        // Validate clips through migrateData
        const validated = migrateData({ clips: loadedClips });
        this.clips = validated.clips;
      } else {
        // The file decrypted and parsed, but not to the shape we write. Treat it as unread
        // rather than as an empty history, so the guard below keeps the next save from
        // replacing it.
        throw new Error('Stored clips are not a list');
      }
    } catch (error) {
      if ((error as Error).message !== 'FILE_NOT_FOUND') {
        // A clips file exists but cannot be read (for example the keystore changed).
        // Reporting the history as empty here would let the renderer save over it, and a
        // decrypt failure repeats on every launch, so a restart will not clear it.
        console.error('Failed to load clips:', error);
        this.loadError = { message: errorMessage(error), recoverable: false };
      }
    }

    // Load templates data
    try {
      const loadedTemplates = await loadEncryptedJson<TemplatesData>(this.templatesPath);
      if (loadedTemplates && typeof loadedTemplates === 'object') {
        // Validate through migrateData
        const validated = migrateData(loadedTemplates);
        this.templatesData = {
          templates: validated.templates,
          searchTerms: validated.searchTerms,
          quickTools: validated.quickTools,
          ...(validated.groupColours && { groupColours: validated.groupColours }),
        };
      }
    } catch (error) {
      if ((error as Error).message !== 'FILE_NOT_FOUND') {
        console.error('Failed to load templates data:', error);
      }
    }

    // Load meta
    try {
      const loadedMeta = await loadJsonFile<StorageMeta>(this.metaPath);
      if (loadedMeta && typeof loadedMeta === 'object') {
        this.meta = {
          version: loadedMeta.version || __APP_VERSION__,
          storageVersion: loadedMeta.storageVersion || CURRENT_STORAGE_VERSION,
        };
      }
    } catch (error) {
      if ((error as Error).message !== 'FILE_NOT_FOUND') {
        console.error('Failed to load meta:', error);
      }
    }

    // Migrate inline base64 image clips to separate files
    await this.migrateInlineImages();

    console.log(`Loaded ${this.clips.length} clips from secure storage`);
  }

  /**
   * Migrate existing inline base64 image clips to separate encrypted files.
   * Clips with type 'image' and content starting with 'data:image/' are legacy inline images.
   */
  private async migrateInlineImages(): Promise<void> {
    let hasMigrated = false;

    for (const storedClip of this.clips) {
      if (
        storedClip.clip.type === 'image' &&
        storedClip.clip.content.startsWith('data:image/') &&
        !storedClip.clip.imageId
      ) {
        try {
          const imageId = generateId();
          const thumbnailDataUrl = await saveImage(imageId, storedClip.clip.content, this.dataPath);
          storedClip.clip.imageId = imageId;
          storedClip.clip.thumbnailDataUrl = thumbnailDataUrl;
          storedClip.clip.content = imageId;
          hasMigrated = true;
        } catch (error) {
          console.error('Failed to migrate inline image:', error);
        }
      }
    }

    if (hasMigrated) {
      await this.saveClipsData();
      console.log('Migrated inline base64 image clips to separate files');
    }
  }

  /**
   * Save a specific domain file. Writes to one file are serialised and the newest state
   * always reaches disk (see SaveQueue).
   */
  private async saveDomain(key: string, data: unknown, filePath: string): Promise<void> {
    this.assertNotClearing();
    const generation = this.clearGeneration;
    await this.saveQueue.run(key, () => {
      if (generation !== this.clearGeneration) {
        throw new Error('Storage was cleared before this save could be written');
      }
      return saveEncryptedJson(data, filePath);
    });
  }

  /**
   * Every write calls this before touching the in-memory state, so a write arriving while
   * clearAllData runs is refused instead of carrying the pre-clear history past the delete.
   */
  private assertNotClearing(): void {
    if (this.clearing) {
      throw new Error('Storage is being cleared');
    }
  }

  /**
   * Resolve once every pending write has reached disk. Call before a restart.
   */
  async flush(): Promise<void> {
    await this.saveQueue.idle();
  }

  /**
   * Save settings domain
   */
  private async saveSettingsData(): Promise<void> {
    await this.saveDomain('settings', this.settings, this.settingsPath);
  }

  /**
   * Save clips domain
   */
  private async saveClipsData(): Promise<void> {
    await this.saveDomain('clips', this.clips, this.clipsPath);
  }

  /**
   * Save templates domain (templates + search terms + quick tools)
   */
  private async saveTemplatesData(): Promise<void> {
    // A colour whose group appears in no term, tool or template is dropped on save (14.4)
    const pruned = pruneGroupColours(this.templatesData.groupColours, this.templatesData);
    if (pruned !== this.templatesData.groupColours) {
      this.templatesData = { ...this.templatesData, groupColours: pruned };
    }
    await this.saveDomain('templates', this.templatesData, this.templatesPath);
  }

  /**
   * Save storage metadata
   */
  private async saveMeta(): Promise<void> {
    await saveJsonFile(this.meta, this.metaPath);
  }

  /**
   * Whether the background load has finished, and whether the stored history was readable.
   */
  getLoadState(): StorageLoadState {
    return {
      complete: this.isBackgroundLoadComplete,
      error: this.loadError,
    };
  }

  /**
   * True once the stored history has been read successfully, so a save cannot replace it
   * with the empty defaults that stand in for it until then.
   */
  private get canSaveClips(): boolean {
    return this.isBackgroundLoadComplete && this.loadError === null;
  }

  /**
   * Set callback to be called when background loading completes
   */
  setOnBackgroundLoadComplete(callback: () => void): void {
    this.onBackgroundLoadComplete = callback;

    // If background loading is already complete, call the callback immediately
    if (this.isBackgroundLoadComplete) {
      callback();
    }
  }

  // ===== CLIP MANAGEMENT =====

  /**
   * Get all stored clips
   */
  async getClips(): Promise<StoredClip[]> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return [...this.clips];
  }

  /**
   * The clips and the load state read in the same step, so a caller is told whether what it
   * holds is the stored history or the placeholder served until that has loaded.
   */
  async getClipsSnapshot(): Promise<StoredClipsSnapshot> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return { loadState: this.getLoadState(), clips: [...this.clips] };
  }

  /**
   * Save clips to storage.
   * Cleans up orphaned image files for deleted image clips.
   */
  async saveClips(clips: ClipItem[], lockedIndices: Record<number, boolean>): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    // Until the history has loaded successfully, this.clips is a placeholder; replacing it
    // would overwrite the real history and delete every image it references.
    if (!this.canSaveClips) {
      throw new Error(
        this.loadError === null
          ? 'Storage has not finished loading'
          : `Storage could not be loaded: ${this.loadError.message}`
      );
    }

    // Collect image IDs from old clips for cleanup comparison
    const oldImageIds = new Set(
      this.clips.filter((c) => c.clip.imageId).map((c) => c.clip.imageId!)
    );

    this.clips = convertToStoredClips(clips, lockedIndices);

    // Collect image IDs from new clips
    const newImageIds = new Set(
      this.clips.filter((c) => c.clip.imageId).map((c) => c.clip.imageId!)
    );

    // Delete orphaned images (in old but not in new)
    for (const oldId of oldImageIds) {
      if (!newImageIds.has(oldId)) {
        deleteImage(oldId, this.dataPath).catch((err) =>
          console.error('Failed to delete orphaned image:', err)
        );
      }
    }

    await this.saveClipsData();
  }

  // ===== SETTINGS MANAGEMENT =====

  /**
   * Get user settings
   */
  async getSettings(): Promise<UserSettings> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const settings = normalizeSettings(this.settings);

    // Persist a migration (missing hotkeys, the openToolsLauncher rename, a missing
    // action) the first time it applies; after that normalizeSettings is a no-op.
    if (JSON.stringify(settings) !== JSON.stringify(this.settings)) {
      this.settings = settings;
      await this.saveSettingsData();
    }

    return settings;
  }

  /**
   * Save user settings
   */
  async saveSettings(settings: Partial<UserSettings>): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    // Renderer reads return defaults during startup; never persist those over stored preferences.
    if (!this.isBackgroundLoadComplete) {
      throw new Error('Storage has not finished loading');
    }

    this.settings = mergeSettings(this.settings, settings);
    await this.saveSettingsData();
  }

  /**
   * Update a specific setting
   */
  async updateSetting<K extends keyof UserSettings>(key: K, value: UserSettings[K]): Promise<void> {
    await this.saveSettings({ [key]: value } as Partial<UserSettings>);
  }

  // ===== TEMPLATE MANAGEMENT =====

  /**
   * Get all templates
   */
  async getTemplates(): Promise<Template[]> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return sortTemplatesByOrder(this.templatesData.templates);
  }

  /**
   * Create a new template
   */
  async createTemplate(name: string, content: string): Promise<Template> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const template = createTemplateObject(name, content, this.templatesData.templates.length);
    this.templatesData.templates.push(template);
    await this.saveTemplatesData();
    return template;
  }

  /**
   * Update an existing template
   */
  async updateTemplate(id: string, updates: Partial<Template>): Promise<Template> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const templateIndex = this.templatesData.templates.findIndex((t) => t.id === id);
    if (templateIndex === -1) {
      throw new Error('Template not found');
    }

    const updatedTemplate = updateTemplateObject(
      this.templatesData.templates[templateIndex],
      updates
    );
    this.templatesData.templates[templateIndex] = updatedTemplate;
    await this.saveTemplatesData();
    return updatedTemplate;
  }

  /**
   * Delete a template
   */
  async deleteTemplate(id: string): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const templateIndex = this.templatesData.templates.findIndex((t) => t.id === id);
    if (templateIndex === -1) {
      throw new Error('Template not found');
    }

    this.templatesData.templates.splice(templateIndex, 1);
    this.templatesData.templates = reorderTemplatesArray(this.templatesData.templates);
    await this.saveTemplatesData();
  }

  /**
   * Reorder templates
   */
  async reorderTemplates(templates: Template[]): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    // Update order for each template
    templates.forEach((template, index) => {
      const existingTemplate = this.templatesData.templates.find((t) => t.id === template.id);
      if (existingTemplate) {
        existingTemplate.order = index;
      }
    });

    // Sort templates by order
    this.templatesData.templates.sort((a, b) => a.order - b.order);
    await this.saveTemplatesData();
  }

  /**
   * Generate text from template using clipboard contents
   */
  async generateTextFromTemplate(
    templateId: string,
    clipContents: string[],
    captures?: Record<string, string>
  ): Promise<string> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const template = this.templatesData.templates.find((t) => t.id === templateId);
    if (!template) {
      throw new Error('Template not found');
    }

    return generateTextFromTemplate(template, clipContents, captures);
  }

  // ===== SEARCH TERMS MANAGEMENT =====

  /**
   * Get all search terms
   */
  async getSearchTerms(): Promise<SearchTerm[]> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return sortSearchTermsByOrder(this.templatesData.searchTerms);
  }

  /**
   * Create a new search term
   */
  async createSearchTerm(name: string, pattern: string): Promise<SearchTerm> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const searchTerm = createSearchTermObject(name, pattern, this.templatesData.searchTerms.length);
    this.templatesData.searchTerms.push(searchTerm);
    await this.saveTemplatesData();
    return searchTerm;
  }

  /**
   * Update an existing search term
   */
  async updateSearchTerm(id: string, updates: Partial<SearchTerm>): Promise<SearchTerm> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const searchTermIndex = this.templatesData.searchTerms.findIndex((t) => t.id === id);
    if (searchTermIndex === -1) {
      throw new Error('Search term not found');
    }

    const updatedSearchTerm = updateSearchTermObject(
      this.templatesData.searchTerms[searchTermIndex],
      updates
    );
    this.templatesData.searchTerms[searchTermIndex] = updatedSearchTerm;
    await this.saveTemplatesData();
    return updatedSearchTerm;
  }

  /**
   * Delete a search term
   */
  async deleteSearchTerm(id: string): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const searchTermIndex = this.templatesData.searchTerms.findIndex((t) => t.id === id);
    if (searchTermIndex === -1) {
      throw new Error('Search term not found');
    }

    this.templatesData.searchTerms.splice(searchTermIndex, 1);
    this.templatesData.searchTerms = reorderSearchTermsArray(this.templatesData.searchTerms);
    await this.saveTemplatesData();
  }

  // ===== QUICK TOOLS MANAGEMENT =====

  /**
   * Get all quick tools
   */
  async getQuickTools(): Promise<QuickTool[]> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return sortQuickToolsByOrder(this.templatesData.quickTools);
  }

  /**
   * Create a new quick tool
   */
  async createQuickTool(name: string, url: string, captureGroups: string[]): Promise<QuickTool> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const quickTool = createQuickToolObject(
      name,
      url,
      captureGroups,
      this.templatesData.quickTools.length
    );
    this.templatesData.quickTools.push(quickTool);
    await this.saveTemplatesData();
    return quickTool;
  }

  /**
   * Update an existing quick tool
   */
  async updateQuickTool(id: string, updates: Partial<QuickTool>): Promise<QuickTool> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const quickToolIndex = this.templatesData.quickTools.findIndex((t) => t.id === id);
    if (quickToolIndex === -1) {
      throw new Error('Quick tool not found');
    }

    const updatedQuickTool = updateQuickToolObject(
      this.templatesData.quickTools[quickToolIndex],
      updates
    );
    this.templatesData.quickTools[quickToolIndex] = updatedQuickTool;
    await this.saveTemplatesData();
    return updatedQuickTool;
  }

  /**
   * Delete a quick tool
   */
  async deleteQuickTool(id: string): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const quickToolIndex = this.templatesData.quickTools.findIndex((t) => t.id === id);
    if (quickToolIndex === -1) {
      throw new Error('Quick tool not found');
    }

    this.templatesData.quickTools.splice(quickToolIndex, 1);
    this.templatesData.quickTools = reorderQuickToolsArray(this.templatesData.quickTools);
    await this.saveTemplatesData();
  }

  // ===== GROUP COLOURS =====

  /**
   * Capture group name to colour bucket slot. Lives beside the search terms in templates.enc.
   */
  async getGroupColours(): Promise<GroupColours> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return { ...(this.templatesData.groupColours ?? {}) };
  }

  async setGroupColours(groupColours: GroupColours): Promise<GroupColours> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();
    this.templatesData = { ...this.templatesData, groupColours: { ...groupColours } };
    await this.saveTemplatesData();
    // The save may have pruned the map, so read it back rather than echo the argument
    return { ...this.templatesData.groupColours };
  }

  /**
   * Import a Quick Clips config. merge appends the file's terms, tools and templates and
   * keeps existing colours, adding missing ones; replace takes the file's lists and map.
   */
  async importQuickClipsConfig(
    config: QuickClipsConfig,
    mode: QuickClipsImportMode = 'merge'
  ): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    const { searchTerms, quickTools } = processQuickClipsConfig(config);

    let hasChanges = mode === 'replace';

    if (mode === 'replace') {
      this.templatesData = {
        templates: [],
        searchTerms: [],
        quickTools: [],
      };
    }

    // Add search terms
    if (searchTerms.length > 0) {
      searchTerms.forEach((searchTerm) => {
        searchTerm.order =
          this.templatesData.searchTerms.length > 0
            ? Math.max(...this.templatesData.searchTerms.map((t) => t.order)) + 1
            : 0;
        this.templatesData.searchTerms.push(searchTerm);
      });
      hasChanges = true;
    }

    // Add quick tools
    if (quickTools.length > 0) {
      quickTools.forEach((quickTool) => {
        quickTool.order =
          this.templatesData.quickTools.length > 0
            ? Math.max(...this.templatesData.quickTools.map((t) => t.order)) + 1
            : 0;
        this.templatesData.quickTools.push(quickTool);
      });
      hasChanges = true;
    }

    // Add templates (backwards-compatible: missing templates array is fine). A merge gives
    // each template a fresh id, as terms and tools get, so re-importing the same file never
    // leaves two templates sharing an id; replace keeps the file's ids as the list is empty.
    if (config.templates && Array.isArray(config.templates) && config.templates.length > 0) {
      config.templates.forEach((template) => {
        if (template.id && template.name && template.content) {
          const newTemplate = {
            ...template,
            id: mode === 'merge' ? generateTemplateId() : template.id,
            order:
              this.templatesData.templates.length > 0
                ? Math.max(...this.templatesData.templates.map((t) => t.order)) + 1
                : 0,
          };
          this.templatesData.templates.push(newTemplate);
        }
      });
      hasChanges = true;
    }

    const groupColours = mergeGroupColours(
      this.templatesData.groupColours,
      config.groupColours,
      mode
    );
    if (JSON.stringify(groupColours) !== JSON.stringify(this.templatesData.groupColours ?? {})) {
      this.templatesData = { ...this.templatesData, groupColours };
      hasChanges = true;
    }

    // Save only once at the end if there were changes
    if (hasChanges) {
      await this.saveTemplatesData();
    }
  }

  // ===== WINDOW BOUNDS MANAGEMENT =====

  /**
   * Save window bounds to storage
   */
  async saveWindowBounds(bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<void> {
    await saveWindowBounds(this.dataPath, bounds);
  }

  /**
   * Get window bounds from storage
   */
  async getWindowBounds(): Promise<{ x: number; y: number; width: number; height: number } | null> {
    return await getWindowBounds(this.dataPath);
  }

  /**
   * Forget the saved window bounds (Remember position turned off)
   */
  async clearWindowBounds(): Promise<void> {
    await deleteWindowBounds(this.dataPath);
  }

  // ===== UTILITY METHODS =====

  /**
   * Clear all data (for reset functionality)
   */
  async clearAllData(): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    // An export reads every image file, so deleting under it would fail the backup after
    // the history was already gone. Let in-flight exports settle either way, then delete.
    while (this.pendingExports.size > 0) {
      await Promise.allSettled([...this.pendingExports]);
    }

    // A write already in flight cannot be stopped: its temp file would be renamed into place
    // after the delete below and bring the history back. Refuse every write still queued,
    // then let the in-flight ones land so the delete is the last thing to touch the files.
    // New writes are refused outright until the delete has finished: one arriving mid-delete
    // would carry the pre-clear history and could land after the file it replaces is gone.
    this.clearing = true;
    try {
      this.clearGeneration++;
      await this.saveQueue.idle();

      this.settings = { ...DEFAULT_SETTINGS };
      this.clips = [];
      this.templatesData = { ...DEFAULT_TEMPLATES_DATA };
      this.meta = { version: __APP_VERSION__, storageVersion: CURRENT_STORAGE_VERSION };
      // The unreadable history the load error guarded is about to be deleted, and the empty
      // defaults are now the history, so saves may resume once this returns.
      this.loadError = null;
      this.isBackgroundLoadComplete = true;

      // Delete all domain files
      const filesToDelete = [this.settingsPath, this.clipsPath, this.templatesPath, this.metaPath];

      for (const filePath of filesToDelete) {
        try {
          await fs.unlink(filePath);
        } catch {
          // File might not exist, that's okay
        }
      }

      // Delete all image files
      await deleteAllImages(this.dataPath);
    } finally {
      this.clearing = false;
    }
  }

  /**
   * Export data (unencrypted for backup purposes)
   */
  async exportData(): Promise<string> {
    const pending = this.buildExport();
    this.pendingExports.add(pending);
    try {
      return await pending;
    } finally {
      this.pendingExports.delete(pending);
    }
  }

  private async buildExport(): Promise<string> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const clips = await Promise.all(
      this.clips.map((storedClip) => this.inlineFullImage(storedClip))
    );

    // Reconstruct AppData for export compatibility
    const data: AppData = {
      clips,
      settings: this.settings,
      templates: this.templatesData.templates,
      searchTerms: this.templatesData.searchTerms,
      quickTools: this.templatesData.quickTools,
      ...(this.templatesData.groupColours && { groupColours: this.templatesData.groupColours }),
      version: this.meta.version,
    };
    return JSON.stringify(data, null, 2);
  }

  /**
   * Replace an image clip's ID and thumbnail with the full image from the image store,
   * so a backup carries the original image. An image ID only means something to this
   * installation, so a clip whose image can't be loaded fails the whole export rather than
   * producing a backup that reports as saved but can't be restored elsewhere.
   */
  private async inlineFullImage(storedClip: StoredClip): Promise<StoredClip> {
    const { imageId } = storedClip.clip;
    if (storedClip.clip.type !== 'image' || !imageId) {
      return storedClip;
    }

    let content: string;
    try {
      content = await loadImage(imageId, this.dataPath);
    } catch (error) {
      console.error('Failed to load image for export:', error);
      throw new Error(`Image for clip ${storedClip.clip.id} could not be read`);
    }
    if (typeof content !== 'string' || !content.startsWith('data:image/')) {
      throw new Error(`Image for clip ${storedClip.clip.id} is not a valid image`);
    }

    const clip = { ...storedClip.clip, content };
    delete clip.imageId;
    delete clip.thumbnailDataUrl;
    return { ...storedClip, clip };
  }

  /**
   * Import data from backup
   */
  async importData(jsonData: string): Promise<void> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    this.assertNotClearing();

    try {
      const importedData = JSON.parse(jsonData);
      const migrated = migrateData(importedData);

      // Split into domain stores
      this.settings = migrated.settings;
      this.clips = migrated.clips;
      this.templatesData = {
        templates: migrated.templates,
        searchTerms: migrated.searchTerms,
        quickTools: migrated.quickTools,
        ...(migrated.groupColours && { groupColours: migrated.groupColours }),
      };
      this.meta = {
        version: migrated.version,
        storageVersion: CURRENT_STORAGE_VERSION,
      };

      // Save all domains
      await Promise.all([
        this.saveSettingsData(),
        this.saveClipsData(),
        this.saveTemplatesData(),
        this.saveMeta(),
      ]);
    } catch (error) {
      console.error('Failed to import data:', error);
      throw new Error('Invalid data format');
    }
  }

  /**
   * Get storage statistics
   */
  async getStorageStats(): Promise<StorageStats> {
    if (!this.isInitialized) {
      await this.initialize();
    }

    const { clipCount, lockedCount } = getClipStats(this.clips);

    let dataSize = 0;
    const filesToStat = [this.settingsPath, this.clipsPath, this.templatesPath, this.metaPath];
    for (const filePath of filesToStat) {
      try {
        const stats = await fs.stat(filePath);
        dataSize += stats.size;
      } catch {
        // File might not exist yet
      }
    }

    // Include images directory size
    try {
      const imagesDir = join(this.dataPath, 'images');
      const imageFiles = await fs.readdir(imagesDir);
      for (const file of imageFiles) {
        try {
          const stats = await fs.stat(join(imagesDir, file));
          dataSize += stats.size;
        } catch {
          // Skip files that can't be stat'd
        }
      }
    } catch {
      // Images directory might not exist
    }

    return { clipCount, lockedCount, dataSize };
  }
}

// Export singleton instance
export const storage = new SecureStorage();
