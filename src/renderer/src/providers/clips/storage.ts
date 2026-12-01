import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClipItem, ClipsLoadError, ClipsSaveError } from './types';
import { DEFAULT_MAX_CLIPS } from '../constants';
import { countClips, createEmptyClip, shrinkClips, updateClipsLength } from './utils';
import { errorText } from '../../utils/errorText';
import { UserSettings, StoredClip } from '../../../../shared/types';

/**
 * Hook for managing storage operations for clips and settings.
 *
 * Returns `loadError`, the reason the stored history could not be read, or null. While it
 * is set the list shows a banner and saving stays off for the rest of the session.
 *
 * Returns `saveError`, which write is still being refused and why, or null. Unlike a failed
 * load a failed save changes nothing: the in-memory list is still the truth, so the debounced
 * saves keep running and the next one that succeeds clears it.
 */
export const useClipsStorage = (
  clips: ClipItem[],
  lockedClips: Record<number, boolean>,
  maxClips: number,
  isInitiallyLoading: boolean,
  setClips: React.Dispatch<React.SetStateAction<ClipItem[]>>,
  setLockedClips: React.Dispatch<React.SetStateAction<Record<number, boolean>>>,
  setMaxClips: React.Dispatch<React.SetStateAction<number>>,
  setIsInitiallyLoading: React.Dispatch<React.SetStateAction<boolean>>
): { loadError: ClipsLoadError | null; saveError: ClipsSaveError | null } => {
  const [loadError, setLoadError] = useState<ClipsLoadError | null>(null);
  // A clear invalidates work that captured the previous history, including pending loads.
  const storageGeneration = useRef(0);
  const isStale = (generation: number) => generation !== storageGeneration.current;
  // The mount load and the storage-ready reload overlap when the background load finishes
  // between the mount load's two round trips, and both then come back complete. Each load
  // replaces the whole list, so only the newest in-flight load may apply its snapshot, and
  // once a complete history has been applied no later load replaces it: clips captured
  // after the first snapshot landed would otherwise be overwritten by the second.
  const loadSequence = useRef(0);
  const historyApplied = useRef(false);

  // The two save paths fail independently, so each reports its own outcome and the list
  // shows the clip history first: a settings write that lands does not imply the clip
  // history did too, and a lost history matters more than a lost clip limit.
  const [saveFailures, setSaveFailures] = useState<{
    clips: string | null;
    settings: string | null;
  }>({ clips: null, settings: null });
  const reportSave = useCallback((source: 'clips' | 'settings', message: string | null) => {
    setSaveFailures((current) =>
      current[source] === message ? current : { ...current, [source]: message }
    );
  }, []);
  const saveError = useMemo<ClipsSaveError | null>(() => {
    if (saveFailures.clips !== null) return { source: 'clips', message: saveFailures.clips };
    if (saveFailures.settings !== null) {
      return { source: 'settings', message: saveFailures.settings };
    }
    return null;
  }, [saveFailures]);

  // Shared function to load all stored data (clips + settings).
  // Saving stays disabled (isInitiallyLoading) until this has applied a successfully loaded
  // history: the main process serves empty defaults while its background load runs, and a
  // save of those would overwrite the real history and delete the images it references.
  const loadStoredData = useCallback(async () => {
    const generation = storageGeneration.current;
    if (historyApplied.current) {
      console.log('Stored history already applied, skipping reload');
      return;
    }
    const sequence = ++loadSequence.current;
    // A clear or a newer load started while this one was in flight
    const superseded = () => isStale(generation) || sequence !== loadSequence.current;
    if (!window.api) {
      setIsInitiallyLoading(false);
      return;
    }

    try {
      // Load settings first
      const settings = await window.api.storageGetSettings();
      // Note: codeDetectionEnabled is now handled by LanguageDetectionProvider

      // The clips arrive with the load state they were read under, so the placeholder
      // served during the background load cannot be mistaken for an empty history
      const { loadState, clips: storedClips } = await window.api.storageGetClipsSnapshot();
      if (superseded()) return;

      if (settings && typeof settings.maxClips === 'number') {
        setMaxClips(settings.maxClips);
      }

      if (!loadState.complete) {
        // The storage-ready event triggers another load once the history is available
        console.log('Storage still loading, waiting for storage-ready');
        return;
      }

      if (loadState.error !== null) {
        // The history is unreadable, so the clips returned are not it: leave the window
        // as it is and leave saving disabled rather than write blank state over the file.
        console.error('Stored clip history could not be loaded:', loadState.error.message);
        setLoadError(loadState.error);
        return;
      }

      if (storedClips && storedClips.length > 0) {
        const loadedClips: ClipItem[] = [];
        const loadedLocks: Record<number, boolean> = {};

        // Each clip goes back at its stored position: a blank slot above a clip is kept as
        // an empty row so the clip, its lock and the quick-clip hotkey bound to that row
        // still line up after a restart. Files written before blank slots were stored
        // carry no gaps, so they load unchanged.
        storedClips.forEach((storedClip: StoredClip, index: number) => {
          if (storedClip.clip?.content && storedClip.clip.content.trim() !== '') {
            loadedClips[index] = storedClip.clip;
            // Only allow locking for clips at index 1 and higher
            if (storedClip.isLocked && index > 0) {
              loadedLocks[index] = true;
            }
          }
        });
        for (let index = 0; index < loadedClips.length; index++) {
          if (!loadedClips[index]) {
            loadedClips[index] = createEmptyClip();
          }
        }
        const loadedCount = loadedClips.filter((clip) => clip.content.trim() !== '').length;

        // Always update clips state, even if empty, to ensure proper initialization
        const currentMaxClips = settings?.maxClips || DEFAULT_MAX_CLIPS;
        const paddedClips = updateClipsLength(loadedClips, currentMaxClips);
        setClips(paddedClips);
        setLockedClips(loadedLocks);

        if (loadedCount > 0) {
          console.log(`Successfully loaded ${loadedCount} clips from storage`);
        }
      } else {
        console.log('No stored clips found');
      }

      // Only a load that got this far may enable saving
      historyApplied.current = true;
      setLoadError(null);
      setIsInitiallyLoading(false);
    } catch (error) {
      if (superseded()) return;
      console.error('Failed to load data from storage:', error);
      // The main process could not be reached or threw; a restart may well clear that
      setLoadError({ message: errorText(error), recoverable: true });
    }
  }, [setClips, setLockedClips, setMaxClips, setIsInitiallyLoading]);

  // Load data from storage on mount
  useEffect(() => {
    loadStoredData();
  }, [loadStoredData]);

  // Re-load data when background storage loading completes
  useEffect(() => {
    if (!window.api?.onStorageReady) return;

    return window.api.onStorageReady(() => {
      console.log('Storage ready event received, re-loading data');
      loadStoredData();
    });
  }, [loadStoredData]);

  // The latest list and locks, for the settings listener below
  const latest = useRef({ clips, lockedClips });
  latest.current = { clips, lockedClips };

  useEffect(() => {
    if (!window.api?.onStorageCleared) return;
    return window.api.onStorageCleared(() => {
      storageGeneration.current++;
      historyApplied.current = false;
      const emptyClips = updateClipsLength([], DEFAULT_MAX_CLIPS);
      // Settings may arrive before React renders this reset; shrink the empty list then.
      latest.current = { clips: emptyClips, lockedClips: {} };
      setClips(emptyClips);
      setLockedClips({});
      setMaxClips(DEFAULT_MAX_CLIPS);
      setLoadError(null);
      setSaveFailures({ clips: null, settings: null });
      setIsInitiallyLoading(false);
    });
  }, [setClips, setLockedClips, setMaxClips, setIsInitiallyLoading]);

  // Listen for settings updates from other windows (like settings window)
  useEffect(() => {
    if (!window.api?.onSettingsUpdated) return;

    const handleSettingsUpdate = (updatedSettings: UserSettings) => {
      console.log('Received settings update from other window:', updatedSettings);
      if (updatedSettings && typeof updatedSettings.maxClips === 'number') {
        const max = updatedSettings.maxClips;
        setMaxClips(max);

        // A lower limit drops the oldest unlocked clips first; locked clips stay (15.5)
        const shrunk = shrinkClips(latest.current.clips, latest.current.lockedClips, max);
        setClips(shrunk.clips);
        setLockedClips(shrunk.locked);
      }
      // Note: codeDetectionEnabled is now handled by LanguageDetectionProvider
    };

    return window.api.onSettingsUpdated(handleSettingsUpdate);
  }, [setMaxClips, setClips, setLockedClips]);

  // A Clips to keep change from Settings is confirmed against the saved snapshot's counts,
  // and that snapshot trails this list by the save debounce. So the limit is applied here,
  // against the live list, in the same step as the check: while the live counts equal the
  // confirmed ones the shrink removes exactly what the dialog promised; otherwise nothing
  // changes and Settings gets the live counts to confirm against (15.5). A request without
  // confirmed counts was never shown to the user, so it applies only while it deletes nothing.
  // A request reached after its applyBy is never applied: main has stopped waiting by then.
  useEffect(() => {
    if (!window.api?.onClipsLimitRequest) return;

    return window.api.onClipsLimitRequest(({ requestId, maxClips: max, confirmed, applyBy }) => {
      const { clips: current, lockedClips: locks } = latest.current;
      const counts = countClips(current, locks);
      const inTime = Date.now() <= applyBy;
      const applied =
        inTime &&
        (confirmed
          ? counts.clipCount === confirmed.clipCount && counts.lockedCount === confirmed.lockedCount
          : counts.clipCount <= max);
      if (applied) {
        const shrunk = shrinkClips(current, locks, max);
        // The settings-updated relay that follows must see the shrunk list, not this render's
        latest.current = { clips: shrunk.clips, lockedClips: shrunk.locked };
        setMaxClips(max);
        setClips(shrunk.clips);
        setLockedClips(shrunk.locked);
      }
      window.api.clipsLimitResult({ requestId, applied, counts }).catch((error) => {
        console.error('Failed to answer the clip limit request:', error);
      });
    });
  }, [setMaxClips, setClips, setLockedClips]);

  // Save clips to storage whenever they change
  useEffect(() => {
    // Don't save during initial loading
    if (isInitiallyLoading) return;

    const generation = storageGeneration.current;

    const saveClipsToStorage = async () => {
      if (!window.api || isStale(generation)) return;

      try {
        // Save all clips, including empty ones to preserve array structure
        // Filter will be done on the storage side if needed
        await window.api.storageSaveClips(clips, lockedClips);
        if (isStale(generation)) return;
        reportSave('clips', null);
      } catch (error) {
        if (isStale(generation)) return;
        console.error('Failed to save clips to storage:', error);
        // Nothing is dropped and the next change retries; the list says so meanwhile
        reportSave('clips', errorText(error));
      }
    };

    // Debounce saves to avoid excessive writes
    const timeoutId = setTimeout(saveClipsToStorage, 1000);
    return () => clearTimeout(timeoutId);
  }, [clips, lockedClips, isInitiallyLoading, reportSave]);

  // Save settings whenever maxClips changes
  useEffect(() => {
    // Don't save during initial loading
    if (isInitiallyLoading) return;

    const generation = storageGeneration.current;

    const saveSettingsToStorage = async () => {
      if (!window.api || isStale(generation)) return;

      try {
        await window.api.storageSaveSettings({ maxClips });
        if (isStale(generation)) return;
        reportSave('settings', null);
      } catch (error) {
        if (isStale(generation)) return;
        console.error('Failed to save settings to storage:', error);
        reportSave('settings', errorText(error));
      }
    };

    // Debounce saves
    const timeoutId = setTimeout(saveSettingsToStorage, 500);
    return () => clearTimeout(timeoutId);
  }, [maxClips, isInitiallyLoading, reportSave]);

  return { loadError, saveError };
};
