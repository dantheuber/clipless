import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClipCounts, SettingsApplyResult, UserSettings } from '../../../../../shared/types';
import {
  SAVED_LABEL_MS,
  SettingsContext,
  UNDO_MS,
  previousPatch,
  type CommitOptions,
  type RowStatus,
  type SettingsEdit,
  type SettingsStore,
} from './useSetting';
import { errorText } from '../../../utils/errorText';

/**
 * One load of the settings for the whole window (spec 15.2) and the one write path.
 * A change is applied to the control at once, sent through settings-changed, and put
 * back if the main process says no. No control is ever disabled by another control's
 * save: commits run side by side and each owns only its status keys. The one exception
 * is the write itself while a Clips to keep limit is out with the clips window: it is
 * sent once that limit is answered, so it carries the limit that was actually saved.
 */
export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const [settings, setSettingsState] = useState<UserSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, RowStatus>>({});
  const settingsRef = useRef<UserSettings | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>[]>());
  // Limits out with the clips window, by key. Another control's write waits for the answer
  // before it is sent. Sent with the pending limit, it would be saved without the check
  // and the settings-updated relay would delete clips (#231); sent with the saved limit,
  // it would put that back after the main process had already saved the new one.
  const inFlight = useRef(new Map<string, Promise<unknown>>());
  // The reload in progress, if any. A commit waits for it before it reads the snapshot it
  // patches and sends. Without the wait, a change made after storage-ready but before the
  // reload resolves would send the startup defaults the first read returned, and the main
  // process, done loading by then, would save them over every stored preference.
  const reloading = useRef<Promise<void> | null>(null);

  const setSettings = useCallback((next: UserSettings) => {
    settingsRef.current = next;
    setSettingsState(next);
  }, []);

  const reload = useCallback(() => {
    setLoadError(null);
    const load = async () => {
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
    };
    const pending: Promise<void> = load().then(() => {
      if (reloading.current === pending) reloading.current = null;
    });
    reloading.current = pending;
    return pending;
  }, [setSettings]);

  // Opened while storage is still loading, the first read returns startup defaults. send()
  // writes the whole snapshot, so reload from the real settings once the main process says
  // they are ready, or the first toggle would replace every saved preference with a default.
  useEffect(() => {
    reload();
    return window.api.onStorageReady?.(reload);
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

  /**
   * Send the current settings with the patch applied, once every limit transaction on
   * another key has been answered. The control already shows the patch; only the write
   * waits, and the answer decides which limit it carries.
   */
  const send = useCallback(async (patch: Partial<UserSettings>, confirmedClips?: ClipCounts) => {
    for (;;) {
      const waits: Promise<unknown>[] = [...inFlight.current]
        .filter(([key]) => !(key in patch))
        .map(([, answer]) => answer);
      // A storage-ready that arrives during the wait starts a reload; the snapshot must
      // come from after it, or the write would carry the defaults it replaces.
      if (reloading.current) waits.push(reloading.current);
      if (waits.length === 0) break;
      await Promise.all(waits);
    }
    const next = { ...(settingsRef.current as UserSettings), ...patch };
    return confirmedClips
      ? window.api.settingsChanged(next, confirmedClips)
      : window.api.settingsChanged(next);
  }, []);

  const edit = useCallback(
    async (
      plan: (current: UserSettings) => SettingsEdit | null,
      options: CommitOptions = {}
    ): Promise<SettingsApplyResult | null> => {
      // Take the snapshot after a pending reload, so the control, the write, and undo
      // all start from the loaded settings rather than the startup defaults. Before the
      // first load there is nothing to patch, and the commit is refused at once.
      if (settingsRef.current && reloading.current) await reloading.current;
      const previous = settingsRef.current;
      if (!previous) return { ok: false, failed: [], message: 'settings are not loaded' };
      // The plan runs on that snapshot too. A nested object built from the stale one
      // (the hotkey map) would otherwise replace everything the reload put in it.
      const planned = plan(previous);
      if (!planned) return null;
      const { patch, keys } = planned;
      const undoOption = planned.undo ?? options.undo;

      clearTimers(keys);
      setSettings({ ...previous, ...patch });
      mark(keys, { kind: 'saving' });

      const answer = send(patch, options.confirmedClips);
      if (options.confirmedClips) {
        const settled = answer.then(
          () => {},
          () => {}
        );
        for (const key of Object.keys(patch)) inFlight.current.set(key, settled);
        void settled.then(() => {
          for (const key of Object.keys(patch)) {
            if (inFlight.current.get(key) === settled) inFlight.current.delete(key);
          }
        });
      }
      let result: SettingsApplyResult;
      try {
        result = await answer;
      } catch (error) {
        result = { ok: false, failed: [], message: errorText(error) };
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
          undoOption === false
            ? undefined
            : typeof undoOption === 'function'
              ? undoOption
              : () =>
                  edit(() => ({ patch: previousPatch(previous, patch), keys }), {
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
        send(previousPatch(previous, patch)).catch(() => {});
        mark(keys, {
          kind: 'error',
          message: result.message,
          // Retry sends the write as planned: what the user saw refused, not a new plan.
          retry: options.retry ?? (() => edit(() => ({ patch, keys }), options)),
        });
      }
      return result;
    },
    [clearTimers, mark, schedule, send, setSettings]
  );

  const commit = useCallback(
    (patch: Partial<UserSettings>, keys: string[], options: CommitOptions = {}) =>
      // The plan always returns an edit, so the answer is never null
      edit(() => ({ patch, keys }), options) as Promise<SettingsApplyResult>,
    [edit]
  );

  const store = useMemo<SettingsStore>(
    () => ({ settings, loadError, reload, statuses, commit, edit, setStatus }),
    [settings, loadError, reload, statuses, commit, edit, setStatus]
  );

  return <SettingsContext.Provider value={store}>{children}</SettingsContext.Provider>;
}
