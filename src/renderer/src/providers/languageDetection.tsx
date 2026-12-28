import { createContext, useContext, useCallback, useMemo, useState, useEffect } from 'react';
import { detectLanguage, isCode, mapToSyntaxHighlighterLanguage } from '../utils/languageDetection';

/**
 * Language detection context for managing code detection and syntax highlighting settings
 */

export interface LanguageDetectionSettings {
  codeDetectionEnabled: boolean;
  showLanguageLabel: boolean;
}

export interface DetectedLanguageInfo {
  language: string | null;
  isCode: boolean;
  syntaxHighlighterLanguage: string;
}

export interface LanguageDetectionContextType {
  // Settings
  settings: LanguageDetectionSettings;
  updateSettings: (newSettings: Partial<LanguageDetectionSettings>) => void;

  // Language detection functions
  detectTextLanguage: (text: string) => DetectedLanguageInfo;
  isCodeDetectionEnabled: boolean;
  /** Row tag on code clips; false while code detection is off. */
  isLanguageLabelEnabled: boolean;
}

const defaultSettings: LanguageDetectionSettings = {
  codeDetectionEnabled: true,
  showLanguageLabel: true,
};

// eslint-disable-next-line react-refresh/only-export-components
export const LanguageDetectionContext = createContext<LanguageDetectionContextType>({
  settings: defaultSettings,
  updateSettings: () => {},
  detectTextLanguage: () => ({ language: null, isCode: false, syntaxHighlighterLanguage: 'text' }),
  isCodeDetectionEnabled: true,
  isLanguageLabelEnabled: true,
});

// eslint-disable-next-line react-refresh/only-export-components
export const useLanguageDetection = (): LanguageDetectionContextType =>
  useContext(LanguageDetectionContext);

export function LanguageDetectionProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettings] = useState<LanguageDetectionSettings>(defaultSettings);
  const [pendingChanges, setPendingChanges] = useState<Partial<LanguageDetectionSettings> | null>(
    null
  );

  // Load settings on mount and again once the background storage load completes.
  useEffect(() => {
    const loadSettings = async () => {
      if (!window.api) return;

      try {
        const storedSettings = await window.api.storageGetSettings();
        if (storedSettings) {
          setSettings((prevSettings) => ({
            ...prevSettings,
            codeDetectionEnabled:
              storedSettings.codeDetectionEnabled ?? defaultSettings.codeDetectionEnabled,
            showLanguageLabel:
              storedSettings.showLanguageLabel ?? defaultSettings.showLanguageLabel,
          }));
        }
      } catch (error) {
        console.error('Failed to load language detection settings:', error);
      }
    };

    loadSettings();
    return window.api?.onStorageReady?.(loadSettings);
  }, []);

  // Only explicit user changes are saved; loading or receiving settings must never write.
  useEffect(() => {
    if (pendingChanges === null) return;

    const saveSettings = async () => {
      if (!window.api) return;

      try {
        await window.api.storageSaveSettings(pendingChanges);
        setPendingChanges((current) => (current === pendingChanges ? null : current));
      } catch (error) {
        console.error('Failed to save language detection settings:', error);
      }
    };

    // Debounce saves
    const timeoutId = setTimeout(saveSettings, 500);
    return () => clearTimeout(timeoutId);
  }, [pendingChanges]);

  // Listen for settings updates from other windows
  useEffect(() => {
    if (!window.api?.onSettingsUpdated) return;

    const handleSettingsUpdate = (updatedSettings: Partial<LanguageDetectionSettings>) => {
      if (!updatedSettings) return;
      setSettings((prevSettings) => {
        const next = { ...prevSettings };
        if (typeof updatedSettings.codeDetectionEnabled === 'boolean') {
          next.codeDetectionEnabled = updatedSettings.codeDetectionEnabled;
        }
        if (typeof updatedSettings.showLanguageLabel === 'boolean') {
          next.showLanguageLabel = updatedSettings.showLanguageLabel;
        }
        return next;
      });
    };

    return window.api.onSettingsUpdated(handleSettingsUpdate);
  }, []);

  /**
   * Update language detection settings
   */
  const updateSettings = useCallback(
    (newSettings: Partial<LanguageDetectionSettings>) => {
      const changes: Partial<LanguageDetectionSettings> = {};
      for (const key of ['codeDetectionEnabled', 'showLanguageLabel'] as const) {
        if (typeof newSettings[key] === 'boolean' && newSettings[key] !== settings[key]) {
          changes[key] = newSettings[key];
        }
      }
      if (Object.keys(changes).length === 0) return;

      setSettings((previous) => ({ ...previous, ...changes }));
      setPendingChanges((previous) => ({ ...previous, ...changes }));
    },
    [settings]
  );

  /**
   * Detect the language of a text snippet
   */
  const detectTextLanguage = useCallback(
    (text: string): DetectedLanguageInfo => {
      if (!settings.codeDetectionEnabled) {
        return {
          language: null,
          isCode: false,
          syntaxHighlighterLanguage: 'text',
        };
      }

      const detectedLanguage = detectLanguage(text);
      const appearsToBeCode = isCode(text);
      const syntaxHighlighterLanguage = detectedLanguage
        ? mapToSyntaxHighlighterLanguage(detectedLanguage)
        : appearsToBeCode
          ? 'text'
          : 'text';

      return {
        language: detectedLanguage,
        isCode: appearsToBeCode,
        syntaxHighlighterLanguage,
      };
    },
    [settings.codeDetectionEnabled]
  );

  const providerValue = useMemo(
    () => ({
      settings,
      updateSettings,
      detectTextLanguage,
      isCodeDetectionEnabled: settings.codeDetectionEnabled,
      isLanguageLabelEnabled: settings.codeDetectionEnabled && settings.showLanguageLabel,
    }),
    [settings, updateSettings, detectTextLanguage]
  );

  return (
    <LanguageDetectionContext.Provider value={providerValue}>
      {children}
    </LanguageDetectionContext.Provider>
  );
}
