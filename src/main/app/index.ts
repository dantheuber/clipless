import { app, safeStorage } from 'electron';
import { electronApp, optimizer } from '@electron-toolkit/utils';
import { storage } from '../storage';
import { hotkeyManager } from '../hotkeys';
import { getTray, setIsQuitting } from '../tray';
import { configureAutoUpdater, setupAutoUpdaterEvents, runAutomaticUpdateCheck } from '../updater';
import { setupMainIPC } from '../ipc';
import {
  initializeWindowSystem,
  getMainWindow,
  getSettingsWindow,
  syncWindowBoundsWithSetting,
  applyRememberPositionSetting,
} from '../window';
import { applyWindowSettings } from '../window/settings';
import {
  applyWindowBackgroundTheme,
  watchSystemThemeForWindowBackground,
} from '../window/background';
import { applyAutoStart } from '../autoStart';
import { initializeAnalytics } from '../analytics';

export async function initializeApp(): Promise<void> {
  // Playwright launches Electron with --password-store=basic, and with that store Linux
  // reports no encryption, so every encrypted write fails. The e2e suite sets this variable
  // to use an in-memory key instead; nothing else does, and it is ignored off Linux.
  if (process.env.CLIPLESS_PLAINTEXT_STORAGE === '1' && process.platform === 'linux') {
    safeStorage.setUsePlainTextEncryption(true);
  }

  // Set app user model id for windows. This must be unique to Clipless: on
  // Windows it is also used as the registry value name for the autostart login
  // item, so a shared default (e.g. 'com.electron') would collide with other
  // Electron apps and let dev builds clobber the installed app's entry.
  electronApp.setAppUserModelId('com.clipless.app');

  // Keep window backgrounds in step with the OS theme for theme: 'system'
  watchSystemThemeForWindowBackground();

  // Create window first for better perceived performance
  await initializeWindowSystem();

  // Initialize everything else in parallel to avoid blocking UI
  Promise.all([
    // Initialize secure storage in background
    storage
      .initialize()
      .then(() => {
        console.log('Secure storage initialized successfully');
      })
      .catch((error) => {
        console.error('Failed to initialize secure storage:', error);
      }),
  ]);

  // Set up callback to re-apply window settings and notify renderer after background storage loading completes
  storage.setOnBackgroundLoadComplete(async () => {
    const mainWindow = getMainWindow();
    if (mainWindow) {
      console.log('Background storage loading complete, re-applying window settings');
      applyWindowSettings(mainWindow);

      // Notify renderer that storage data is ready for re-fetching
      mainWindow.webContents.send('storage-ready');
    }

    // A Settings window opened during the load holds startup defaults, and its saves send
    // the whole snapshot. Tell it to reload before it can write those defaults back.
    const settingsWindow = getSettingsWindow();
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send('storage-ready');
    }

    // Reconcile OS login-item state with persisted setting
    try {
      const settings = await storage.getSettings();
      applyAutoStart(settings.autoStart);
      // The window opened before the setting could be read: ready-to-show may have seen
      // the defaults, which enable Remember position. Now the persisted value is known,
      // move the live window off a stale saved position and drop the saved bounds.
      if (mainWindow) {
        applyRememberPositionSetting(mainWindow, settings);
      }
      await syncWindowBoundsWithSetting(settings);
      // Windows were created before storage was ready, so their background
      // still reflects the OS preference — correct it to the stored theme.
      applyWindowBackgroundTheme(settings.theme);
    } catch (error) {
      console.error('Failed to apply auto-start setting on startup:', error);
    }

    // Silently check for updates in the background. Errors are swallowed
    // inside the function so unsupported platforms (e.g. unsigned macOS
    // builds) never surface failures to the user.
    runAutomaticUpdateCheck();
  });
}

/**
 * Bring the existing main window back in front of the user: un-minimize it, show it if
 * close-to-tray hid it, and give it focus. Returns false when there is no live window
 * to surface so the caller can decide whether to create one.
 */
function surfaceMainWindow(): boolean {
  const mainWindow = getMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
  return true;
}

export function setupAppEvents(): void {
  // When a second launch is attempted, the new process quits itself via the
  // single-instance lock (see index.ts) and fires this event on the primary
  // instance — surface the existing window instead of starting over.
  app.on('second-instance', () => {
    surfaceMainWindow();
  });

  // macOS fires this when the Dock icon is clicked or the running app is reopened
  // from Finder/Spotlight. Closing the main window only hides it (see the close
  // handler in window/creation.ts), so BrowserWindow.getAllWindows() still counts
  // it and the window must be shown again rather than treated as open. Only create
  // a fresh window when there is no usable one.
  app.on('activate', () => {
    if (!surfaceMainWindow()) {
      initializeWindowSystem();
    }
  });

  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q. With tray, we don't quit when windows are closed.
  app.on('window-all-closed', () => {
    // Don't quit the app when all windows are closed if we have a tray
    if (process.platform !== 'darwin' && !getTray()) {
      app.quit();
    }
  });

  // Handle app before quit to set the quitting flag
  app.on('before-quit', () => {
    setIsQuitting(true);
    hotkeyManager.cleanup();
  });

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });
}

export function initializeServices(): void {
  initializeAnalytics();
  // Setup IPC handlers
  setupMainIPC();

  // Configure and setup auto-updater
  configureAutoUpdater();
  setupAutoUpdaterEvents();
}
