import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserWindow } from 'electron';
import { CLIPS_LIMIT_REPLY_DEADLINE_MS, reportClipsLimit, requestClipsLimit } from './clips-limit';

const send = vi.fn();
const window = { webContents: { send } } as unknown as BrowserWindow;
const confirmed = { clipCount: 25, lockedCount: 2 };

beforeEach(() => {
  vi.useFakeTimers();
  send.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('requestClipsLimit', () => {
  it('sends the limit with its confirmed counts and resolves to the window answer', async () => {
    const answer = requestClipsLimit(window, 20, confirmed);
    expect(send).toHaveBeenCalledWith('clips-limit-request', {
      requestId: expect.any(Number),
      maxClips: 20,
      confirmed,
    });
    const { requestId } = send.mock.calls[0][1];
    reportClipsLimit({ requestId, applied: false, counts: { clipCount: 26, lockedCount: 2 } });
    await expect(answer).resolves.toEqual({
      requestId,
      applied: false,
      counts: { clipCount: 26, lockedCount: 2 },
    });
  });

  it('resolves to null when the window does not answer before the deadline', async () => {
    const answer = requestClipsLimit(window, 20, confirmed);
    await vi.advanceTimersByTimeAsync(CLIPS_LIMIT_REPLY_DEADLINE_MS);
    await expect(answer).resolves.toBeNull();
    // A late answer is dropped
    const { requestId } = send.mock.calls[0][1];
    reportClipsLimit({ requestId, applied: true, counts: confirmed });
  });

  it('resolves to null when the window cannot be reached', async () => {
    send.mockImplementation(() => {
      throw new Error('Object has been destroyed');
    });
    await expect(requestClipsLimit(window, 20, confirmed)).resolves.toBeNull();
  });

  it('matches answers to their own request', async () => {
    const first = requestClipsLimit(window, 20, confirmed);
    const second = requestClipsLimit(window, 30, confirmed);
    const ids = send.mock.calls.map((call) => call[1].requestId as number);
    expect(ids[0]).not.toBe(ids[1]);
    reportClipsLimit({ requestId: ids[1], applied: true, counts: confirmed });
    reportClipsLimit({ requestId: 999, applied: true, counts: confirmed });
    await expect(second).resolves.toMatchObject({ requestId: ids[1], applied: true });
    reportClipsLimit({ requestId: ids[0], applied: false, counts: confirmed });
    await expect(first).resolves.toMatchObject({ requestId: ids[0], applied: false });
  });
});
