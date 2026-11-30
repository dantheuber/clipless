import type { BrowserWindow } from 'electron';
import type { ClipCounts, ClipsLimitResult, UserSettings } from '../../shared/types';

/** How long the clips window has to answer a limit request before it counts as unreachable. */
export const CLIPS_LIMIT_REPLY_DEADLINE_MS = 5000;

/**
 * How long before that deadline the clips window stops applying a request. A window that
 * reaches the request later would shrink the list after Settings has already reported the
 * change unsaved; the margin leaves room for an on-time answer to travel back.
 */
export const CLIPS_LIMIT_APPLY_MARGIN_MS = 1000;

/**
 * What Settings shows when the clips window did not answer in time. The limit is not
 * saved, but the outcome on the clips is not known: the window applies before it answers,
 * so an answer delayed past the deadline, or a request let through by a backward clock
 * step, can follow a shrink of the clips the user confirmed. Nothing beyond those is ever
 * removed.
 */
export const CLIPS_LIMIT_NO_ANSWER =
  'the clips window did not answer in time; if it was only slow, it may still have removed the clips you confirmed';

/**
 * Whether a settings write has to go through the clips window before it is saved: every
 * write that changes the saved limit, and every write that carries confirmed counts. A
 * write that carries no counts but lowers the limit (an undo, or a stale copy of a limit
 * another control picked up) would otherwise delete clips through the settings-updated
 * relay without a dialog (#231).
 */
export function limitNeedsClipsWindow(
  previous: Pick<UserSettings, 'maxClips'>,
  next: Pick<UserSettings, 'maxClips'>,
  confirmed?: ClipCounts
): boolean {
  return confirmed !== undefined || next.maxClips !== previous.maxClips;
}

let nextRequestId = 1;
const pending = new Map<
  number,
  { resolve: (result: ClipsLimitResult | null) => void; deadline: ReturnType<typeof setTimeout> }
>();

/**
 * Ask the clips window to apply a Clips to keep limit against its live list (spec 15.5). The
 * saved snapshot the settings window counted can trail the list by the save debounce, so the
 * window checks `confirmed` against its own counts and shrinks in the same step, and answers
 * through reportClipsLimit. Without `confirmed` the window applies the limit only while it
 * deletes nothing. Resolves to null when the window never answers or cannot be reached, so
 * the caller saves nothing.
 */
export function requestClipsLimit(
  window: BrowserWindow,
  maxClips: number,
  confirmed?: ClipCounts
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
      const applyBy = Date.now() + CLIPS_LIMIT_REPLY_DEADLINE_MS - CLIPS_LIMIT_APPLY_MARGIN_MS;
      window.webContents.send('clips-limit-request', { requestId, maxClips, confirmed, applyBy });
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
