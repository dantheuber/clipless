import type { BrowserWindow } from 'electron';
import type { ClipCounts, ClipsLimitResult } from '../../shared/types';

/** How long the clips window has to answer a limit request before it counts as unreachable. */
export const CLIPS_LIMIT_REPLY_DEADLINE_MS = 5000;

let nextRequestId = 1;
const pending = new Map<
  number,
  { resolve: (result: ClipsLimitResult | null) => void; deadline: ReturnType<typeof setTimeout> }
>();

/**
 * Ask the clips window to apply a Clips to keep limit against its live list (spec 15.5). The
 * saved snapshot the settings window counted can trail the list by the save debounce, so the
 * window checks `confirmed` against its own counts and shrinks in the same step, and answers
 * through reportClipsLimit. Resolves to null when the window never answers or cannot be
 * reached, so the caller saves nothing.
 */
export function requestClipsLimit(
  window: BrowserWindow,
  maxClips: number,
  confirmed: ClipCounts
): Promise<ClipsLimitResult | null> {
  const requestId = nextRequestId++;
  return new Promise((resolve) => {
    const deadline = setTimeout(() => {
      pending.delete(requestId);
      console.error('Clips to keep: no answer from the clips window');
      resolve(null);
    }, CLIPS_LIMIT_REPLY_DEADLINE_MS);
    pending.set(requestId, { resolve, deadline });
    try {
      window.webContents.send('clips-limit-request', { requestId, maxClips, confirmed });
    } catch (error) {
      clearTimeout(deadline);
      pending.delete(requestId);
      console.error('Clips to keep: could not reach the clips window:', error);
      resolve(null);
    }
  });
}

/**
 * The clips window's answer. One that arrives after the deadline, twice, or for a request
 * that was never sent is dropped.
 */
export function reportClipsLimit(result: ClipsLimitResult): void {
  const entry = pending.get(result.requestId);
  if (!entry) return;
  clearTimeout(entry.deadline);
  pending.delete(result.requestId);
  entry.resolve(result);
}
