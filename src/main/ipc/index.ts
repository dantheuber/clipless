import { ipcMain } from 'electron';
import { autoUpdater } from 'electron-updater';
import { is } from '@electron-toolkit/utils';
import { storage } from '../storage';
import { DEFAULT_HOTKEY_SETTINGS } from '../storage/defaults';
import { hotkeyManager } from '../hotkeys';
import { getMainWindow, getSettingsWindow, createSettingsWindow } from '../window/creation';
import { applyWindowSettings } from '../window/settings';
import { syncWindowBoundsWithSetting } from '../window/bounds';
import { applyWindowBackgroundTheme } from '../window/background';
import {
  checkForUpdatesWithRetry,
  getUpdateState,
  setUpdateState,
  updateErrorMessage,
} from '../updater';
import { applyAutoStart } from '../autoStart';
import { restartApp } from '../app/restart';
import { openAppPath } from '../app/open-path';
import { setupTextExportIPC } from './save-text';
import {
  CLIPS_LIMIT_NO_ANSWER,
  limitNeedsClipsWindow,
  reportClipsLimit,
  requestClipsLimit,
} from './clips-limit';
import { createSerialQueue } from './serial';
import type {
  AppPathName,
  ClipCounts,
  ClipsLimitResult,
  SettingsApplyResult,
  UserSettings,
} from '../../shared/types';

export function setupMainIPC(): void {
  setupTextExportIPC();

  // IPC test
  ipcMain.on('ping', () => console.log('pong'));

  // Settings window IPC handlers
  ipcMain.handle('open-settings', (_event, tab?: string) => {
    createSettingsWindow(tab);
  });

  // The one write path for settings: save, apply, re-register the hotkeys, relay to
  // every window, and answer what the OS refused so the row can say "not saved" (15.3).
  // A Clips to keep change arrives with the counts it was confirmed against; the clips
  // window applies it against its live list first, and a refusal saves nothing (15.5).
  // A write that changes the limit without counts goes through the window too, and is
  // saved only when it deletes nothing: no path saves a limit the user did not confirm.
  // Writes run one at a time, relay included: a write that read the saved limit before a
  // later limit change was applied would otherwise save and relay that older limit
  // afterwards, and the relay would shrink the live list without a dialog (#231).
  const settingsWrites = createSerialQueue();
  ipcMain.handle(
    'settings-changed',
    (_event, settings: UserSettings, confirmedClips?: ClipCounts): Promise<SettingsApplyResult> =>
      settingsWrites(() => applySettingsChange(settings, confirmedClips))
  );

  async function applySettingsChange(
    settings: UserSettings,
    confirmedClips?: ClipCounts
  ): Promise<SettingsApplyResult> {
    try {
      const mainWindow = getMainWindow();
      const previous = await storage.getSettings();
      if (
        mainWindow &&
        !mainWindow.isDestroyed() &&
        limitNeedsClipsWindow(previous, settings, confirmedClips)
      ) {
        const answer = await requestClipsLimit(mainWindow, settings.maxClips, confirmedClips);
        if (!answer) {
          return { ok: false, failed: [], message: CLIPS_LIMIT_NO_ANSWER };
        }
        if (!answer.applied) {
          return {
            ok: false,
            failed: [],
            message: confirmedClips
              ? 'the clip count changed'
              : 'the limit is below the clip count',
            clipCounts: answer.counts,
          };
        }
      }

      await storage.saveSettings(settings);
      // Turning Remember position off also forgets the position saved so far
      await syncWindowBoundsWithSetting(settings);

      // The one expected refusal on General: the OS declining the login item (15.5)
      const autoStartApplied = applyAutoStart(settings.autoStart);
      const autoStartRefused = !autoStartApplied && settings.autoStart !== previous.autoStart;

      if (mainWindow) {
        await applyWindowSettings(mainWindow);
      }
      applyWindowBackgroundTheme(settings.theme);

      const hotkeys = await hotkeyManager.onSettingsChanged();

      const settingsWindow = getSettingsWindow();
      if (mainWindow) {
        mainWindow.webContents.send('settings-updated', settings);
      }
      if (settingsWindow) {
        settingsWindow.webContents.send('settings-updated', settings);
      }

      if (autoStartRefused) {
        return {
          ok: false,
          failed: hotkeys.failed,
          message: 'the system refused the login item',
        };
      }
      return { ok: hotkeys.ok, failed: hotkeys.failed };
    } catch (error) {
      console.error('Failed to save settings:', error);
      return {
        ok: false,
        failed: [],
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // The clips window's answer to a clips-limit-request; only that window may answer
  ipcMain.handle('clips-limit-result', (event, result: ClipsLimitResult) => {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    reportClipsLimit(result);
  });

  // Import with replace restarts (15.5); the restart waits for the save queue first
  ipcMain.handle('app-restart', () => restartApp());

  // The About panel's data folder and log links (15.4)
  ipcMain.handle('open-app-path', (_event, name: AppPathName) => openAppPath(name));

  // The one copy of the hotkey defaults; the settings window reads them from here
  ipcMain.handle('hotkeys-get-defaults', () => DEFAULT_HOTKEY_SETTINGS);

  // Auto-updater IPC handlers. The electron-updater events move the state; the
  // handlers only cover what the events cannot see (a timeout, a dev build).
  ipcMain.handle('get-update-state', () => getUpdateState());

  ipcMain.handle('check-for-updates', async () => {
    if (!is.dev) {
      try {
        setUpdateState({ status: 'checking' });
        const result = await checkForUpdatesWithRetry();
        return result;
      } catch (error) {
        console.error('Update check failed:', error);
        setUpdateState({ status: 'error', message: updateErrorMessage(error) });
        throw new Error(
          `Failed to check for updates: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    }
    // Dev builds cannot check; report up to date as the old prose status did
    setUpdateState({ status: 'upToDate' });
    return null;
  });

  ipcMain.handle('download-update', async () => {
    if (!is.dev) {
      try {
        return await autoUpdater.downloadUpdate();
      } catch (error) {
        console.error('Update download failed:', error);
        setUpdateState({ status: 'error', message: updateErrorMessage(error) });
        throw new Error(
          `Failed to download update: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    }
    return null;
  });

  ipcMain.handle('quit-and-install', () => {
    if (!is.dev) {
      try {
        autoUpdater.quitAndInstall();
      } catch (error) {
        console.error('Failed to quit and install:', error);
        throw new Error(
          `Failed to install update: ${error instanceof Error ? error.message : 'Unknown error'}`
        );
      }
    }
  });
}
