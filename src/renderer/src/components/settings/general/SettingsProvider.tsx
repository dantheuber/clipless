import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SettingsApplyResult, UserSettings } from '../../../../../shared/types';
import {
  SAVED_LABEL_MS,
  SettingsContext,
  UNDO_MS,
  previousPatch,
  type CommitOptions,
  type RowStatus,
  type SettingsStore,
} from './useSetting';
import { errorText } from '../../../utils/errorText';

/**
 * One load of the settings for the whole window (spec 15.2) and the one write path.
 * A change is applied to the control at once, sent through settings-changed, and put
 * back if the main process says no. No control is ever disabled by another control's
 * save: commits run side by side and each owns only its status keys.
 */
export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettingsState] = useState<UserSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, RowStatus>>({});
  const settingsRef = useRef<UserSettings | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>[]>());
  // Limits out with the clips window, by key, with the saved value they replace. The
  // control shows the new limit meanwhile, but another control's write must not carry
  // it: saved without its check, the settings-updated relay would delete clips (#231).
  const unconfirmed = useRef(new Map<string, { token: object; saved: unknown }>());

  const setSettings = useCallback((next: UserSettings) => {
    settingsRef.current = next;
    setSettingsState(next);
  }, []);

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const loaded = await window.api.storageGetSettings();
      // Reflect the real login-item state so the toggle cannot drift from what happens
      // at boot; null means the OS does not manage it here (Linux, dev builds).
      const osAutoStart = await window.api.getAutoStartState();
      if (typeof osAutoStart === 'boolean') loaded.autoStart = osAutoStart;
      setSettings(loaded);
    } catch (error) {
      setLoadError(errorText(error));
    }
  }, [setSettings]);

  useEffect(() => {
    reload();
  }, [reload]);

  const clearTimers = useCallback((keys: string[]) => {
    for (const key of keys) {
      for (const timer of timers.current.get(key) ?? []) clearTimeout(timer);
      timers.current.delete(key);
    }
  }, []);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const list of map.values()) for (const timer of list) clearTimeout(timer);
      map.clear();
    };
  }, []);

  const schedule = useCallback((keys: string[], delay: number, work: () => void) => {
    const timer = setTimeout(work, delay);
    for (const key of keys) {
      timers.current.set(key, [...(timers.current.get(key) ?? []), timer]);
    }
  }, []);

  const mark = useCallback((keys: string[], status: RowStatus | null) => {
    setStatuses((current) => {
      const next = { ...current };
      for (const key of keys) {
        if (status) next[key] = status;
        else delete next[key];
      }
      return next;
    });
  }, []);

  const setStatus = useCallback(
    (key: string, status: RowStatus | null) => {
      clearTimers([key]);
      mark([key], status);
    },
    [clearTimers, mark]
  );

  /** What a write sends: the settings, with any other control's unconfirmed limit put back. */
  const outgoing = useCallback(
    (settings: UserSettings, patch: Partial<UserSettings>): UserSettings => {
      const sent = { ...settings } as Record<string, unknown>;
      for (const [key, entry] of unconfirmed.current) {
        if (!(key in patch)) sent[key] = entry.saved;
      }
      return sent as unknown as UserSettings;
    },
    []
  );

  const commit = useCallback(
    async (
      patch: Partial<UserSettings>,
      keys: string[],
      options: CommitOptions = {}
    ): Promise<SettingsApplyResult> => {
      const previous = settingsRef.current;
      if (!previous) return { ok: false, failed: [], message: 'settings are not loaded' };

      clearTimers(keys);
      setSettings({ ...previous, ...patch });
      mark(keys, { kind: 'saving' });

      const token = {};
      if (options.confirmedClips) {
        for (const key of Object.keys(patch)) {
          unconfirmed.current.set(key, { token, saved: previous[key as keyof UserSettings] });
        }
      }
      let result: SettingsApplyResult;
      try {
        const next = outgoing({ ...previous, ...patch }, patch);
        result = options.confirmedClips
          ? await window.api.settingsChanged(next, options.confirmedClips)
          : await window.api.settingsChanged(next);
      } catch (error) {
        result = { ok: false, failed: [], message: errorText(error) };
      } finally {
        for (const [key, entry] of unconfirmed.current) {
          if (entry.token === token) unconfirmed.current.delete(key);
        }
      }

      const accepted = (options.accept ?? ((r: SettingsApplyResult) => r.ok))(result);
      if (!accepted && result.clipCounts) {
        // The clips window refused a limit because its counts moved: nothing was saved, so
        // only the control goes back. The caller asks again with the counts in the answer.
        setSettings({
          ...(settingsRef.current as UserSettings),
          ...previousPatch(previous, patch),
        });
        mark(keys, null);
      } else if (accepted) {
        const undo =
          options.undo === false
            ? undefined
            : typeof options.undo === 'function'
              ? options.undo
              : () =>
                  commit(previousPatch(previous, patch), keys, {
                    undo: false,
                    accept: options.accept,
                  });
        mark(keys, { kind: 'saved', label: true, undo });
        schedule(keys, SAVED_LABEL_MS, () =>
          mark(keys, undo ? { kind: 'saved', label: false, undo } : null)
        );
        if (undo) schedule(keys, UNDO_MS, () => mark(keys, null));
      } else {
        // Put the controls back, and the main process with them, so a refused hotkey
        // or login item never stays half applied. Other in-flight changes keep theirs.
        const back = {
          ...(settingsRef.current as UserSettings),
          ...previousPatch(previous, patch),
        };
        setSettings(back);
        window.api.settingsChanged(outgoing(back, patch)).catch(() => {});
        mark(keys, {
          kind: 'error',
          message: result.message,
          retry: options.retry ?? (() => commit(patch, keys, options)),
        });
      }
      return result;
    },
    [clearTimers, mark, outgoing, schedule, setSettings]
  );

  const store = useMemo<SettingsStore>(
    () => ({ settings, loadError, reload, statuses, commit, setStatus }),
    [settings, loadError, reload, statuses, commit, setStatus]
  );

  return <SettingsContext.Provider value={store}>{children}</SettingsContext.Provider>;
}
