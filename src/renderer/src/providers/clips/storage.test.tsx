import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import type { ClipsLimitRequest, StoredClip, StoredClipsSnapshot } from '../../../../shared/types';
import { DEFAULT_MAX_CLIPS } from '../constants';
import { ClipItem, ClipsLoadError, ClipsSaveError } from './types';
import { updateClipsLength } from './utils';
import { useClipsStorage } from './storage';

const stored = (id: string, content: string, isLocked = false): StoredClip => ({
  clip: { id, type: 'text', content },
  isLocked,
  timestamp: 1,
});

const DECRYPT_ERROR =
  'Error while decrypting the ciphertext provided to safeStorage.decryptString.';

const notLoaded = (): StoredClipsSnapshot => ({
  loadState: { complete: false, error: null },
  clips: [],
});
const loaded = (clips: StoredClip[] = []): StoredClipsSnapshot => ({
  loadState: { complete: true, error: null },
  clips,
});
const failed = (): StoredClipsSnapshot => ({
  loadState: { complete: true, error: { message: DECRYPT_ERROR, recoverable: false } },
  clips: [],
});

let storageCleared: (() => void) | null = null;
let storageReady: (() => void) | null = null;
let settingsUpdated: ((settings: unknown) => void) | null = null;
let limitRequested: ((request: ClipsLimitRequest) => void) | null = null;
let observed: {
  clips: ClipItem[];
  lockedClips: Record<number, boolean>;
  maxClips: number;
  isInitiallyLoading: boolean;
  loadError: ClipsLoadError | null;
  saveError: ClipsSaveError | null;
} = {
  clips: [],
  lockedClips: {},
  maxClips: DEFAULT_MAX_CLIPS,
  isInitiallyLoading: true,
  loadError: null,
  saveError: null,
};

function Probe() {
  const [clips, setClips] = useState<ClipItem[]>(updateClipsLength([], DEFAULT_MAX_CLIPS));
  const [lockedClips, setLockedClips] = useState<Record<number, boolean>>({});
  const [maxClips, setMaxClips] = useState(DEFAULT_MAX_CLIPS);
  const [isInitiallyLoading, setIsInitiallyLoading] = useState(true);
  const { loadError, saveError } = useClipsStorage(
    clips,
    lockedClips,
    maxClips,
    isInitiallyLoading,
    setClips,
    setLockedClips,
    setMaxClips,
    setIsInitiallyLoading
  );
  observed = { clips, lockedClips, maxClips, isInitiallyLoading, loadError, saveError };
  return null;
}

const mount = () => render(<Probe />);

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

const settle = async () => {
  await flush();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
};

const api = () => window.api as unknown as Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  vi.useFakeTimers();
  storageReady = null;
  storageCleared = null;
  api().onStorageCleared = vi.fn((cb: () => void) => {
    storageCleared = cb;
    return () => {
      storageCleared = null;
    };
  });
  api().storageGetClipsSnapshot.mockReset().mockResolvedValue(loaded());
  api().storageSaveClips.mockReset().mockResolvedValue(true);
  api().storageSaveSettings.mockReset().mockResolvedValue(undefined);
  api().storageGetSettings.mockReset().mockResolvedValue({ maxClips: DEFAULT_MAX_CLIPS });
  limitRequested = null;
  api().clipsLimitResult.mockReset().mockResolvedValue(undefined);
  api()
    .onClipsLimitRequest.mockReset()
    .mockImplementation((cb: (request: ClipsLimitRequest) => void) => {
      limitRequested = cb;
      return () => {
        limitRequested = null;
      };
    });
  settingsUpdated = null;
  api()
    .onSettingsUpdated.mockReset()
    .mockImplementation((cb: (settings: unknown) => void) => {
      settingsUpdated = cb;
      return () => {
        settingsUpdated = null;
      };
    });
  api()
    .onStorageReady.mockReset()
    .mockImplementation((cb: () => void) => {
      storageReady = cb;
      return () => {
        storageReady = null;
      };
    });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useClipsStorage load guard', () => {
  it('never saves the blank list when clips read as empty before the background load completes', async () => {
    api().storageGetClipsSnapshot.mockResolvedValueOnce(notLoaded());
    mount();
    await settle();

    expect(api().storageSaveClips).not.toHaveBeenCalled();
    expect(observed.isInitiallyLoading).toBe(true);

    // The background decrypt finishes and the real history becomes available
    api().storageGetClipsSnapshot.mockResolvedValue(
      loaded([stored('a', 'first'), stored('b', 'second', true)])
    );
    await act(async () => {
      storageReady?.();
    });
    await settle();

    expect(observed.isInitiallyLoading).toBe(false);
    expect(observed.clips.slice(0, 2).map((c) => c.content)).toEqual(['first', 'second']);
    // The only save, if any, carries the loaded history rather than the blank seed
    for (const [saved] of api().storageSaveClips.mock.calls) {
      expect(saved.slice(0, 2).map((c: ClipItem) => c.content)).toEqual(['first', 'second']);
    }
    expect(observed.loadError).toBeNull();
  });

  it('enables saving once the load is reported complete', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    mount();
    await settle();

    expect(observed.isInitiallyLoading).toBe(false);
    expect(api().storageSaveClips).toHaveBeenCalledTimes(1);
    expect(api().storageSaveClips.mock.calls[0][0][0].content).toBe('kept');
  });

  it('keeps saves disabled and reports the error when the background load failed', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(failed());
    mount();
    await settle();
    await act(async () => {
      storageReady?.();
    });
    await settle();

    expect(api().storageSaveClips).not.toHaveBeenCalled();
    expect(observed.isInitiallyLoading).toBe(true);
    expect(observed.loadError).toEqual({ message: DECRYPT_ERROR, recoverable: false });
  });

  it('keeps saves disabled and reports the error when reading storage throws', async () => {
    api().storageGetClipsSnapshot.mockRejectedValue(new Error('ipc down'));
    mount();
    await settle();

    expect(api().storageSaveClips).not.toHaveBeenCalled();
    expect(observed.isInitiallyLoading).toBe(true);
    expect(observed.loadError).toEqual({ message: 'ipc down', recoverable: true });
  });

  it('clears the error once a later load succeeds', async () => {
    api().storageGetClipsSnapshot.mockResolvedValueOnce(failed());
    mount();
    await settle();
    expect(observed.loadError).toEqual({ message: DECRYPT_ERROR, recoverable: false });

    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'back')]));
    await act(async () => {
      storageReady?.();
    });
    await settle();

    expect(observed.loadError).toBeNull();
    expect(observed.isInitiallyLoading).toBe(false);
    expect(observed.clips[0].content).toBe('back');
  });

  it('applies only the newest of two overlapping loads, whichever finishes first', async () => {
    const pendingLoads: ((snapshot: StoredClipsSnapshot) => void)[] = [];
    api().storageGetClipsSnapshot.mockImplementation(
      () => new Promise<StoredClipsSnapshot>((resolve) => pendingLoads.push(resolve))
    );
    mount();
    await flush();
    await act(async () => {
      storageReady?.();
    });
    await flush();
    expect(pendingLoads).toHaveLength(2);

    // The reload finishes first and is applied; the older mount load then lands and is dropped
    await act(async () => {
      pendingLoads[1](loaded([stored('b', 'from reload')]));
    });
    await flush();
    expect(observed.clips[0].content).toBe('from reload');
    expect(observed.isInitiallyLoading).toBe(false);

    await act(async () => {
      pendingLoads[0](loaded([stored('a', 'from mount load')]));
    });
    await settle();

    expect(observed.clips[0].content).toBe('from reload');
    expect(observed.loadError).toBeNull();
  });

  it('does not reload the history once a complete load has been applied', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    mount();
    await settle();
    expect(observed.clips[0].content).toBe('kept');
    expect(api().storageGetClipsSnapshot).toHaveBeenCalledTimes(1);

    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('b', 'late')]));
    await act(async () => {
      storageReady?.();
    });
    await settle();

    expect(api().storageGetClipsSnapshot).toHaveBeenCalledTimes(1);
    expect(observed.clips[0].content).toBe('kept');
  });
});

describe('useClipsStorage clear all', () => {
  it('cancels the old history save and resets locks before default settings arrive', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(
      loaded([stored('a', 'sensitive'), stored('b', 'locked sensitive', true)])
    );
    mount();
    await flush();
    expect(observed.clips[0].content).toBe('sensitive');
    expect(observed.lockedClips).toEqual({ 1: true });
    expect(api().storageSaveClips).not.toHaveBeenCalled();

    await act(async () => {
      storageCleared?.();
      // ClearAll re-applies defaults, even if the cleared list has not rendered yet.
      settingsUpdated?.({ maxClips: DEFAULT_MAX_CLIPS });
      await vi.advanceTimersByTimeAsync(1500);
    });
    await settle();

    expect(observed.clips.every((clip) => clip.content === '')).toBe(true);
    expect(observed.lockedClips).toEqual({});
    expect(api().storageSaveClips).toHaveBeenCalled();
    for (const [saved, locks] of api().storageSaveClips.mock.calls) {
      expect(saved.every((clip: ClipItem) => clip.content === '')).toBe(true);
      expect(locks).toEqual({});
    }
  });

  it('ignores a history load that finishes after the clear', async () => {
    let finishLoad: (snapshot: StoredClipsSnapshot) => void = () => {};
    api().storageGetClipsSnapshot.mockImplementationOnce(
      () => new Promise<StoredClipsSnapshot>((resolve) => (finishLoad = resolve))
    );
    mount();
    await flush();

    await act(async () => {
      storageCleared?.();
      finishLoad(loaded([stored('a', 'sensitive'), stored('b', 'locked sensitive', true)]));
    });
    await settle();

    expect(observed.clips.every((clip) => clip.content === '')).toBe(true);
    expect(observed.lockedClips).toEqual({});
    expect(observed.isInitiallyLoading).toBe(false);
    for (const [saved] of api().storageSaveClips.mock.calls) {
      expect(saved.every((clip: ClipItem) => clip.content === '')).toBe(true);
    }
  });
});

describe('useClipsStorage without the preload api', () => {
  it('finishes loading at once and never tries to save', async () => {
    const preload = window.api;
    (window as unknown as { api: unknown }).api = undefined;
    try {
      mount();
      await settle();
      expect(observed.isInitiallyLoading).toBe(false);
      expect(observed.loadError).toBeNull();
    } finally {
      window.api = preload;
    }

    expect(preload.storageSaveClips).not.toHaveBeenCalled();
    expect(preload.storageSaveSettings).not.toHaveBeenCalled();
  });
});

describe('useClipsStorage stored data', () => {
  it('keeps the default limit when the settings carry none', async () => {
    api().storageGetSettings.mockResolvedValue({});
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'one')]));
    mount();
    await settle();

    expect(observed.maxClips).toBe(DEFAULT_MAX_CLIPS);
    expect(observed.clips).toHaveLength(DEFAULT_MAX_CLIPS);
    expect(observed.clips[0].content).toBe('one');
  });

  it('copes with settings that are missing altogether', async () => {
    api().storageGetSettings.mockResolvedValue(null);
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'one')]));
    mount();
    await settle();

    expect(observed.clips[0].content).toBe('one');
    expect(observed.isInitiallyLoading).toBe(false);
  });

  it('applies the stored limit and restores locks for every clip but the newest', async () => {
    api().storageGetSettings.mockResolvedValue({ maxClips: 5 });
    api().storageGetClipsSnapshot.mockResolvedValue(
      loaded([stored('a', 'one', true), stored('b', 'two', true), stored('c', 'three')])
    );
    mount();
    await settle();

    expect(observed.maxClips).toBe(5);
    expect(observed.clips).toHaveLength(5);
    expect(observed.clips.slice(0, 3).map((c) => c.content)).toEqual(['one', 'two', 'three']);
    expect(observed.lockedClips).toEqual({ 1: true });
  });

  it('restores clips and locks at their stored positions when a slot is blank', async () => {
    api().storageGetSettings.mockResolvedValue({ maxClips: 5 });
    api().storageGetClipsSnapshot.mockResolvedValue(
      loaded([
        stored('a', 'one'),
        stored('blank', ''),
        stored('c', 'three', true),
        stored('d', 'four'),
      ])
    );
    mount();
    await settle();

    expect(observed.clips).toHaveLength(5);
    expect(observed.clips.map((c) => c.content)).toEqual(['one', '', 'three', 'four', '']);
    expect(observed.clips[2].id).toBe('c');
    expect(observed.lockedClips).toEqual({ 2: true });
  });

  it('skips stored entries without usable content', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(
      loaded([
        stored('a', '   '),
        stored('b', ''),
        { clip: undefined, isLocked: false, timestamp: 1 } as unknown as StoredClip,
      ])
    );
    mount();
    await settle();

    expect(observed.clips.every((c) => c.content === '')).toBe(true);
    expect(observed.isInitiallyLoading).toBe(false);
    expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/Successfully loaded/));
    expect(log).not.toHaveBeenCalledWith('No stored clips found');
  });

  it('treats a snapshot without a clip list as an empty history', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue({
      loadState: { complete: true, error: null },
      clips: undefined as unknown as StoredClip[],
    });
    mount();
    await settle();

    expect(observed.isInitiallyLoading).toBe(false);
    expect(observed.loadError).toBeNull();
  });
});

describe('useClipsStorage settings updates from another window', () => {
  it('applies a lower limit by dropping the oldest unlocked clips', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(
      loaded([stored('a', 'one'), stored('b', 'two', true), stored('c', 'three')])
    );
    mount();
    await settle();
    expect(observed.lockedClips).toEqual({ 1: true });

    await act(async () => {
      settingsUpdated?.({ maxClips: 2 });
    });

    expect(observed.maxClips).toBe(2);
    expect(observed.clips.map((c) => c.content)).toEqual(['one', 'two']);
    expect(observed.lockedClips).toEqual({ 1: true });
  });

  it('ignores an update that carries no numeric limit', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'one')]));
    mount();
    await settle();

    await act(async () => {
      settingsUpdated?.({ theme: 'dark' });
      settingsUpdated?.(null);
    });

    expect(observed.maxClips).toBe(DEFAULT_MAX_CLIPS);
    expect(observed.clips).toHaveLength(DEFAULT_MAX_CLIPS);
  });
});

describe('useClipsStorage limit requests from Settings', () => {
  const history = () =>
    loaded([
      stored('a', 'one'),
      stored('b', 'two', true),
      stored('c', ''),
      stored('d', 'four'),
      stored('e', 'five'),
    ]);

  it('applies a limit whose confirmed counts match the live list and answers applied', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(history());
    mount();
    await settle();

    await act(async () => {
      limitRequested?.({
        requestId: 7,
        maxClips: 3,
        confirmed: { clipCount: 4, lockedCount: 1 },
        applyBy: Date.now() + 4000,
      });
    });

    expect(observed.maxClips).toBe(3);
    expect(observed.clips.map((c) => c.content)).toEqual(['one', 'two', 'four']);
    expect(observed.lockedClips).toEqual({ 1: true });
    expect(api().clipsLimitResult).toHaveBeenCalledWith({
      requestId: 7,
      applied: true,
      counts: { clipCount: 4, lockedCount: 1 },
    });

    // The relay of the saved setting that follows finds nothing more to remove
    await act(async () => {
      settingsUpdated?.({ maxClips: 3 });
    });
    expect(observed.clips.map((c) => c.content)).toEqual(['one', 'two', 'four']);
  });

  it('ignores a request that arrives after its apply-by time: main has stopped waiting for it', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(history());
    mount();
    await settle();
    const before = observed.clips;

    await act(async () => {
      // The window was busy past main's deadline; Settings already reported the change unsaved
      limitRequested?.({
        requestId: 11,
        maxClips: 3,
        confirmed: { clipCount: 4, lockedCount: 1 },
        applyBy: Date.now() - 1,
      });
    });

    expect(observed.maxClips).toBe(DEFAULT_MAX_CLIPS);
    expect(observed.clips).toBe(before);
    expect(observed.lockedClips).toEqual({ 1: true });
    expect(api().clipsLimitResult).toHaveBeenCalledWith({
      requestId: 11,
      applied: false,
      counts: { clipCount: 4, lockedCount: 1 },
    });
  });

  it('refuses a limit confirmed against stale counts and answers with the live ones', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(history());
    mount();
    await settle();
    const before = observed.clips;

    await act(async () => {
      // Settings counted the saved snapshot before the newest capture reached it
      limitRequested?.({
        requestId: 8,
        maxClips: 3,
        confirmed: { clipCount: 3, lockedCount: 1 },
        applyBy: Date.now() + 4000,
      });
    });

    expect(observed.maxClips).toBe(DEFAULT_MAX_CLIPS);
    expect(observed.clips).toBe(before);
    expect(observed.lockedClips).toEqual({ 1: true });
    expect(api().clipsLimitResult).toHaveBeenCalledWith({
      requestId: 8,
      applied: false,
      counts: { clipCount: 4, lockedCount: 1 },
    });
  });

  it('applies a limit without confirmed counts while it deletes nothing', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(history());
    mount();
    await settle();

    await act(async () => {
      limitRequested?.({ requestId: 9, maxClips: 4, applyBy: Date.now() + 4000 });
    });

    expect(observed.maxClips).toBe(4);
    expect(observed.clips.map((c) => c.content)).toEqual(['one', 'two', 'four', 'five']);
    expect(api().clipsLimitResult).toHaveBeenCalledWith({
      requestId: 9,
      applied: true,
      counts: { clipCount: 4, lockedCount: 1 },
    });
  });

  it('refuses a limit without confirmed counts that would delete clips', async () => {
    api().storageGetClipsSnapshot.mockResolvedValue(history());
    mount();
    await settle();
    const before = observed.clips;

    await act(async () => {
      // An undo or a stale copy of a limit that was never shown against this count
      limitRequested?.({ requestId: 10, maxClips: 3, applyBy: Date.now() + 4000 });
    });

    expect(observed.maxClips).toBe(DEFAULT_MAX_CLIPS);
    expect(observed.clips).toBe(before);
    expect(api().clipsLimitResult).toHaveBeenCalledWith({
      requestId: 10,
      applied: false,
      counts: { clipCount: 4, lockedCount: 1 },
    });
  });
});

describe('useClipsStorage save failures', () => {
  it('logs a refused clip save and a failed settings save', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageSaveClips.mockRejectedValue(new Error('Storage could not be loaded'));
    api().storageSaveSettings.mockRejectedValue(new Error('no disk'));
    mount();
    await settle();

    expect(error).toHaveBeenCalledWith('Failed to save clips to storage:', expect.any(Error));
    expect(error).toHaveBeenCalledWith('Failed to save settings to storage:', expect.any(Error));
  });

  it('reports the reason a clip save was refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    api().storageSaveClips.mockRejectedValue(new Error('Storage could not be loaded'));
    mount();
    await settle();

    expect(observed.saveError).toEqual({ source: 'clips', message: 'Storage could not be loaded' });
  });

  it('reports the reason without the wrapper a rejected IPC handler arrives in', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    // The main-process wrapper rethrows the storage error and Electron wraps it on the way
    // over; only the storage error's own words belong in the banner
    api().storageSaveClips.mockRejectedValue(
      new Error(
        "Error invoking remote method 'storage-save-clips': Error: ENOSPC: no space left on device"
      )
    );
    mount();
    await settle();

    expect(observed.saveError).toEqual({
      source: 'clips',
      message: 'ENOSPC: no space left on device',
    });
  });

  it('reports the reason a settings save failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    api().storageSaveSettings.mockRejectedValue(new Error('no disk'));
    mount();
    await settle();

    expect(observed.saveError).toEqual({ source: 'settings', message: 'no disk' });
  });

  it('keeps saving and clears the report once a save succeeds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    api().storageSaveClips.mockRejectedValue(new Error('Storage could not be loaded'));
    mount();
    await settle();
    expect(observed.saveError).toEqual({ source: 'clips', message: 'Storage could not be loaded' });
    const refused = api().storageSaveClips.mock.calls.length;

    // The in-memory list is still the truth, so the next change is saved as usual
    api().storageSaveClips.mockResolvedValue(true);
    await act(async () => {
      settingsUpdated?.({ maxClips: DEFAULT_MAX_CLIPS - 1 });
    });
    await settle();

    expect(api().storageSaveClips.mock.calls.length).toBeGreaterThan(refused);
    expect(observed.saveError).toBeNull();
  });

  it('leaves a failed clip save reported when only the settings save succeeds', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(loaded([stored('a', 'kept')]));
    api().storageSaveClips.mockRejectedValue(new Error('Storage could not be loaded'));
    mount();
    await settle();

    await act(async () => {
      settingsUpdated?.({ maxClips: DEFAULT_MAX_CLIPS - 1 });
    });
    await settle();

    expect(api().storageSaveSettings).toHaveBeenCalled();
    expect(observed.saveError).toEqual({ source: 'clips', message: 'Storage could not be loaded' });
  });

  it('never reports a save failure while the history is unreadable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    api().storageGetClipsSnapshot.mockResolvedValue(failed());
    mount();
    await settle();

    expect(observed.saveError).toBeNull();
  });
});
