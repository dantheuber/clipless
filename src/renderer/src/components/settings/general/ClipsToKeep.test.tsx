import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { ClipsToKeep, clipsToKeepLoss, parseClipsToKeep } from './ClipsToKeep';
import { SettingsProvider } from './SettingsProvider';
import { StatsProvider } from './stats';
import type { ClipCounts, StorageStats, UserSettings } from '../../../../../shared/types';
import type { NavigationGuard } from '../shell/navigationGuard';
import { createEmptyClip, createTextClip, shrinkClips } from '../../../providers/clips/utils';

const api = () => window.api as unknown as Record<string, ReturnType<typeof vi.fn>>;
const flush = () => act(async () => {});

const mount = async (onNavigationGuardChange?: (guard: NavigationGuard | null) => void) => {
  render(
    <SettingsProvider>
      <StatsProvider>
        <ClipsToKeep onNavigationGuardChange={onNavigationGuardChange} />
      </StatsProvider>
    </SettingsProvider>
  );
  await flush();
};

const counts = (clipCount: number, lockedCount: number): ClipCounts => ({ clipCount, lockedCount });
const refusal = (live: ClipCounts) => ({
  ok: false,
  failed: [],
  message: 'the clip count changed',
  clipCounts: live,
});

beforeEach(() => {
  vi.clearAllMocks();
  api().storageGetSettings.mockResolvedValue({
    maxClips: 100,
    startMinimized: false,
    autoStart: false,
  });
  api().storageGetStats.mockResolvedValue({ clipCount: 87, lockedCount: 4, dataSize: 2048 });
  api().settingsChanged.mockResolvedValue({ ok: true, failed: [] });
});

afterEach(cleanup);

describe('parseClipsToKeep', () => {
  it('accepts whole numbers from 15 to 100 only', () => {
    expect(parseClipsToKeep('15')).toBe(15);
    expect(parseClipsToKeep(' 100 ')).toBe(100);
    expect(parseClipsToKeep('14')).toBeNull();
    expect(parseClipsToKeep('101')).toBeNull();
    expect(parseClipsToKeep('5e1')).toBeNull();
    expect(parseClipsToKeep('')).toBeNull();
  });
});

describe('clipsToKeepLoss', () => {
  it('counts the oldest unlocked clips first and locked ones only past the limit', () => {
    expect(clipsToKeepLoss(87, 4, 50)).toEqual({ unlocked: 37, locked: 0 });
    expect(clipsToKeepLoss(87, 4, 90)).toEqual({ unlocked: 0, locked: 0 });
    expect(clipsToKeepLoss(30, 20, 15)).toEqual({ unlocked: 10, locked: 5 });
  });
});

describe('ClipsToKeep', () => {
  it.each([20, 25])(
    'uses fresh counts and removes exactly the promised clips at limit %i',
    async (limit) => {
      let slots = Array.from({ length: 30 }, (_, index) =>
        index >= 10 && index < 15 ? createEmptyClip() : createTextClip(`clip-${index}`)
      );
      const locked = { 1: true, 29: true };
      const originalClips = slots.filter((clip) => clip.content.trim() !== '');
      api().storageGetStats.mockResolvedValue({ clipCount: 15, lockedCount: 0, dataSize: 10 });
      await mount();
      api().storageGetStats.mockResolvedValue({ clipCount: 25, lockedCount: 2, dataSize: 10 });
      api().settingsChanged.mockImplementation(async ({ maxClips }: UserSettings) => {
        slots = shrinkClips(slots, locked, maxClips).clips;
        return { ok: true, failed: [] };
      });

      const input = screen.getByTestId('clips-to-keep');
      fireEvent.change(input, { target: { value: String(limit) } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await flush();

      const promisedLoss = 25 - limit;
      expect(api().storageGetStats).toHaveBeenCalledTimes(2);
      if (promisedLoss > 0) {
        expect(api().settingsChanged).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toHaveTextContent('You have 25');
        expect(screen.getByRole('dialog')).toHaveTextContent('Locked clips (2) stay');
        fireEvent.click(screen.getByRole('button', { name: `Delete ${promisedLoss} clips` }));
        await flush();
      }
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api().settingsChanged).toHaveBeenCalledOnce();
      expect(api().settingsChanged).toHaveBeenCalledWith(
        expect.objectContaining({ maxClips: limit }),
        counts(25, 2)
      );
      const removed = originalClips.filter((clip) => !slots.some((kept) => kept.id === clip.id));
      expect(removed).toHaveLength(promisedLoss);
      expect(slots).toHaveLength(limit);
      expect(slots).toContain(originalClips[1]);
      expect(slots).toContain(originalClips[24]);
    }
  );

  it('does not apply the limit when the stats request fails, and allows retry', async () => {
    await mount();
    api().storageGetStats.mockRejectedValueOnce(new Error('unavailable'));
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '90' } });
    fireEvent.blur(input);
    await flush();
    expect(api().settingsChanged).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not check clip count');
    expect(input).toHaveValue(90);

    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ maxClips: 90 }),
      counts(87, 4)
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks again with the live counts when the clips window refuses the limit', async () => {
    await mount();
    api().settingsChanged.mockResolvedValueOnce(refusal(counts(88, 4)));
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '50' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(screen.getByRole('dialog')).toHaveTextContent('You have 87');
    fireEvent.click(screen.getByText('Delete 37 clips'));
    await flush();

    // A clip was captured after the saved count was read: nothing was deleted, the dialog
    // comes back with the live numbers, and the row shows no error
    expect(api().settingsChanged).toHaveBeenCalledTimes(1);
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 50 }),
      counts(87, 4)
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('You have 88');
    expect(dialog).toHaveTextContent('38 oldest unlocked');
    expect(screen.getByTestId('status-maxClips')).toBeEmptyDOMElement();
    expect(input).toHaveValue(100);

    fireEvent.click(screen.getByText('Delete 38 clips'));
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledTimes(2);
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 50 }),
      counts(88, 4)
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');
    expect(input).toHaveValue(50);
  });

  it('asks before a limit that the saved count said was safe when the live count is higher', async () => {
    api().storageGetStats.mockResolvedValue({ clipCount: 20, lockedCount: 0, dataSize: 10 });
    await mount();
    api().settingsChanged.mockResolvedValueOnce(refusal(counts(21, 0)));
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();

    expect(api().settingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ maxClips: 20 }),
      counts(20, 0)
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('You have 21');
    expect(dialog).toHaveTextContent('1 oldest unlocked');
    fireEvent.click(screen.getByText('Cancel'));
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue(100);
  });

  it('applies without asking again when the live count no longer needs a dialog', async () => {
    await mount();
    api().settingsChanged.mockResolvedValueOnce(refusal(counts(85, 4)));
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '85' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    fireEvent.click(screen.getByText('Delete 2 clips'));
    await flush();

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api().settingsChanged).toHaveBeenCalledTimes(2);
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 85 }),
      counts(85, 4)
    );
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');
  });

  it('shows not saved with retry when the clips window does not answer', async () => {
    await mount();
    api().settingsChanged.mockResolvedValueOnce({
      ok: false,
      failed: [],
      message: 'the clips window did not answer',
    });
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '90' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('not saved');
    expect(input).toHaveValue(100);
    fireEvent.click(screen.getByText('retry'));
    await flush();
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 90 }),
      counts(87, 4)
    );
    expect(input).toHaveValue(90);
  });

  describe('navigation guard', () => {
    let guard: NavigationGuard | null = null;
    const register = (next: NavigationGuard | null) => {
      guard = next;
    };

    it('lets a tab change through when nothing is under way', async () => {
      await mount(register);
      const go = vi.fn();
      guard?.(go);
      expect(go).toHaveBeenCalledOnce();
    });

    it('holds a tab change until a pending check applies the limit', async () => {
      await mount(register);
      let finish!: (stats: StorageStats) => void;
      api().storageGetStats.mockImplementationOnce(
        () => new Promise<StorageStats>((resolve) => (finish = resolve))
      );
      const input = screen.getByTestId('clips-to-keep');
      fireEvent.change(input, { target: { value: '90' } });
      // Clicking a rail tab blurs the input first, then asks to leave
      fireEvent.blur(input);
      const go = vi.fn();
      guard?.(go);
      expect(go).not.toHaveBeenCalled();

      await act(async () => finish({ clipCount: 87, lockedCount: 4, dataSize: 10 }));
      await flush();
      expect(api().settingsChanged).toHaveBeenCalledWith(
        expect.objectContaining({ maxClips: 90 }),
        counts(87, 4)
      );
      expect(go).toHaveBeenCalledOnce();
    });

    it('holds a tab change through the confirmation and leaves after the answer', async () => {
      await mount(register);
      const input = screen.getByTestId('clips-to-keep');
      fireEvent.change(input, { target: { value: '50' } });
      fireEvent.blur(input);
      const go = vi.fn();
      guard?.(go);
      await flush();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(go).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText('Cancel'));
      await flush();
      expect(go).toHaveBeenCalledOnce();
      expect(api().settingsChanged).not.toHaveBeenCalled();
    });

    it('leaves after a failed count check', async () => {
      await mount(register);
      api().storageGetStats.mockRejectedValueOnce(new Error('unavailable'));
      const input = screen.getByTestId('clips-to-keep');
      fireEvent.change(input, { target: { value: '90' } });
      fireEvent.blur(input);
      const go = vi.fn();
      guard?.(go);
      await flush();
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(go).toHaveBeenCalledOnce();
    });
  });

  it('ignores a stats response after the control unmounts', async () => {
    await mount();
    let finish!: (stats: StorageStats) => void;
    api().storageGetStats.mockImplementationOnce(
      () => new Promise<StorageStats>((resolve) => (finish = resolve))
    );
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '90' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(api().storageGetStats).toHaveBeenCalledTimes(2);
    expect(api().settingsChanged).not.toHaveBeenCalled();
    cleanup();
    await act(async () => finish({ clipCount: 87, lockedCount: 4, dataSize: 10 }));
    expect(api().settingsChanged).not.toHaveBeenCalled();
  });

  it('commits on Enter', async () => {
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '90' } });
    expect(api().settingsChanged).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ maxClips: 90 }),
      counts(87, 4)
    );
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');
  });

  it('commits on blur', async () => {
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '95' } });
    fireEvent.blur(input);
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ maxClips: 95 }),
      counts(87, 4)
    );
  });

  it('shows 15 to 100 in red for an out of range value and does not apply it', async () => {
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '7' } });
    expect(screen.getByText('15 to 100')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    await flush();
    expect(api().settingsChanged).not.toHaveBeenCalled();
    expect(input).toHaveValue(7);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue(100);
  });

  it('asks once with the numbers when the value is below the clip count', async () => {
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '50' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Keep 50 clips?');
    expect(dialog).toHaveTextContent('You have 87');
    expect(dialog).toHaveTextContent('37 oldest unlocked');
    expect(dialog).toHaveTextContent('Locked clips (4) stay');
    expect(api().settingsChanged).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Delete 37 clips'));
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledWith(
      expect.objectContaining({ maxClips: 50 }),
      counts(87, 4)
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('undo')).toBeNull();
  });

  it('names locked clips past the limit, and cancel keeps the old value', async () => {
    api().storageGetStats.mockResolvedValue({ clipCount: 30, lockedCount: 20, dataSize: 10 });
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '15' } });
    fireEvent.blur(input);
    await flush();
    expect(screen.getByRole('dialog')).toHaveTextContent('5 of the 20 locked');
    fireEvent.click(screen.getByText('Cancel'));
    await flush();
    expect(api().settingsChanged).not.toHaveBeenCalled();
    expect(input).toHaveValue(100);
  });

  it('undo of an increase reads the count again and asks before deleting a newer clip', async () => {
    api().storageGetSettings.mockResolvedValue({
      maxClips: 20,
      startMinimized: false,
      autoStart: false,
    });
    api().storageGetStats.mockResolvedValue({ clipCount: 20, lockedCount: 0, dataSize: 10 });
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '21' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 21 }),
      counts(20, 0)
    );
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');

    // A clip was captured since; undo would delete it, so it asks first
    api().storageGetStats.mockResolvedValue({ clipCount: 21, lockedCount: 0, dataSize: 10 });
    fireEvent.click(screen.getByText('undo'));
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Keep 20 clips?');
    expect(dialog).toHaveTextContent('You have 21');
    expect(input).toHaveValue(21);

    fireEvent.click(screen.getByText('Delete 1 clips'));
    await flush();
    expect(api().settingsChanged).toHaveBeenCalledTimes(2);
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 20 }),
      counts(21, 0)
    );
    expect(input).toHaveValue(20);
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');
    expect(screen.queryByText('undo')).toBeNull();
  });

  it('undo of an increase applies at once while the count still allows it', async () => {
    api().storageGetSettings.mockResolvedValue({
      maxClips: 20,
      startMinimized: false,
      autoStart: false,
    });
    api().storageGetStats.mockResolvedValue({ clipCount: 20, lockedCount: 0, dataSize: 10 });
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '21' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    fireEvent.click(screen.getByText('undo'));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 20 }),
      counts(20, 0)
    );
    expect(input).toHaveValue(20);
    expect(screen.queryByText('undo')).toBeNull();
  });

  it('retry reads the count again and asks when the list grew past the limit meanwhile', async () => {
    await mount();
    api().settingsChanged.mockResolvedValueOnce({
      ok: false,
      failed: [],
      message: 'the clips window did not answer',
    });
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '90' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('not saved');

    api().storageGetStats.mockResolvedValue({ clipCount: 91, lockedCount: 4, dataSize: 10 });
    fireEvent.click(screen.getByText('retry'));
    await flush();
    // the first write and its rollback only; the dialog comes before any new write
    expect(api().settingsChanged).toHaveBeenCalledTimes(2);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Keep 90 clips?');
    expect(dialog).toHaveTextContent('You have 91');

    fireEvent.click(screen.getByText('Delete 1 clips'));
    await flush();
    expect(api().settingsChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxClips: 90 }),
      counts(91, 4)
    );
    expect(input).toHaveValue(90);
    expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');
  });

  describe('after a tab change', () => {
    // General unmounts on a tab change while SettingsProvider keeps the row status, so
    // the undo and retry links outlive the instance that made them
    function Host({ shown }: { shown: boolean }) {
      return (
        <SettingsProvider>
          <StatsProvider>{shown && <ClipsToKeep />}</StatsProvider>
        </SettingsProvider>
      );
    }

    it('undo opens the confirmation on the control that is mounted now', async () => {
      api().storageGetSettings.mockResolvedValue({
        maxClips: 20,
        startMinimized: false,
        autoStart: false,
      });
      api().storageGetStats.mockResolvedValue({ clipCount: 20, lockedCount: 0, dataSize: 10 });
      const { rerender } = render(<Host shown />);
      await flush();
      const input = screen.getByTestId('clips-to-keep');
      fireEvent.change(input, { target: { value: '21' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await flush();
      expect(screen.getByText('undo')).toBeInTheDocument();

      rerender(<Host shown={false} />);
      rerender(<Host shown />);
      await flush();
      api().storageGetStats.mockResolvedValue({ clipCount: 21, lockedCount: 0, dataSize: 10 });
      fireEvent.click(screen.getByText('undo'));
      await flush();
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent('Keep 20 clips?');
      expect(dialog).toHaveTextContent('You have 21');

      fireEvent.click(screen.getByText('Delete 1 clips'));
      await flush();
      expect(api().settingsChanged).toHaveBeenCalledTimes(2);
      expect(api().settingsChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxClips: 20 }),
        counts(21, 0)
      );
      expect(screen.getByTestId('clips-to-keep')).toHaveValue(20);
    });

    it('retry opens the confirmation on the control that is mounted now, and can be retried again', async () => {
      api().settingsChanged.mockResolvedValueOnce({
        ok: false,
        failed: [],
        message: 'the clips window did not answer',
      });
      const { rerender } = render(<Host shown />);
      await flush();
      const input = screen.getByTestId('clips-to-keep');
      fireEvent.change(input, { target: { value: '90' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await flush();
      expect(screen.getByTestId('status-maxClips')).toHaveTextContent('not saved');

      rerender(<Host shown={false} />);
      rerender(<Host shown />);
      await flush();
      api().storageGetStats.mockResolvedValue({ clipCount: 91, lockedCount: 4, dataSize: 10 });
      fireEvent.click(screen.getByText('retry'));
      await flush();
      const dialog = screen.getByRole('dialog');
      expect(dialog).toHaveTextContent('Keep 90 clips?');
      expect(dialog).toHaveTextContent('You have 91');

      // Cancel leaves the row free for another retry
      fireEvent.click(screen.getByText('Cancel'));
      await flush();
      fireEvent.click(screen.getByText('retry'));
      await flush();
      expect(screen.getByRole('dialog')).toHaveTextContent('Keep 90 clips?');
      fireEvent.click(screen.getByText('Delete 1 clips'));
      await flush();
      expect(api().settingsChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxClips: 90 }),
        counts(91, 4)
      );
      expect(screen.getByTestId('status-maxClips')).toHaveTextContent('saved');
    });
  });

  it('does nothing when the value did not change', async () => {
    await mount();
    const input = screen.getByTestId('clips-to-keep');
    fireEvent.change(input, { target: { value: '90' } });
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.blur(input);
    fireEvent.blur(input);
    await flush();
    expect(api().settingsChanged).not.toHaveBeenCalled();
  });
});
