import classNames from 'classnames';
import { useEffect, useRef, useState } from 'react';
import type { ClipCounts } from '../../../../../shared/types';
import { ConfirmDialog } from '../../ConfirmDialog';
import type { NavigationGuard } from '../shell/navigationGuard';
import { useSetting } from './useSetting';
import { Row } from './Row';
import w from '../shell/widgets.module.css';
import styles from './General.module.css';

export const CLIPS_MIN = 15;
export const CLIPS_MAX = 100;

/** The number, or null when the text is not a whole number in range. */
export function parseClipsToKeep(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text);
  return value >= CLIPS_MIN && value <= CLIPS_MAX ? value : null;
}

/**
 * What a lower limit deletes (spec 15.5): the oldest unlocked clips first; locked clips
 * stay unless they alone exceed the new limit.
 */
export function clipsToKeepLoss(
  count: number,
  locked: number,
  limit: number
): { unlocked: number; locked: number } {
  const excess = Math.max(0, count - limit);
  const unlocked = Math.min(excess, Math.max(0, count - locked));
  return { unlocked, locked: excess - unlocked };
}

interface ClipsToKeepProps {
  /** Registers the guard that holds a tab change until a check or confirmation under way ends */
  onNavigationGuardChange?: (guard: NavigationGuard | null) => void;
}

/**
 * Clips to keep (15 to 100). Commits on Enter or blur, never on a timer; out of range shows
 * "15 to 100" and does not apply; below the current count it asks once with the numbers.
 *
 * The numbers come from the saved snapshot, which trails the clips window's list by its
 * save debounce, so the limit travels with the counts it was decided on and the clips
 * window applies it only while its live counts still equal them. When they differ the
 * answer carries the live counts, nothing has changed, and the decision is made again with
 * those: a new dialog when they call for one.
 */
export function ClipsToKeep({ onNavigationGuardChange }: ClipsToKeepProps) {
  const { value, set, status } = useSetting('maxClips');
  const [text, setText] = useState<string | null>(null);
  const [pending, setPending] = useState<{ limit: number; counts: ClipCounts } | null>(null);
  const [checking, setChecking] = useState(false);
  const [statsError, setStatsError] = useState(false);
  const request = useRef(0);
  // From the start of a commit until it applies, fails or is cancelled. A tab change asked
  // for meanwhile waits here and runs at the end, so the edit is neither lost nor applied
  // behind the user's back.
  const busy = useRef(false);
  const heldNavigation = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      request.current++;
    },
    []
  );

  useEffect(() => {
    if (!onNavigationGuardChange) return;
    onNavigationGuardChange((go) => {
      if (busy.current) heldNavigation.current = go;
      else go();
    });
    return () => onNavigationGuardChange(null);
  }, [onNavigationGuardChange]);

  const finish = () => {
    busy.current = false;
    const go = heldNavigation.current;
    heldNavigation.current = null;
    go?.();
  };

  /** Below the count the limit needs a confirmation with these counts; otherwise it applies now. */
  const decide = (limit: number, counts: ClipCounts, sequence: number) => {
    if (limit < counts.clipCount) setPending({ limit, counts });
    else void apply(limit, counts, false, sequence);
  };

  /** Send the limit with the counts it was decided on; decide again if the live ones differ. */
  const apply = async (limit: number, counts: ClipCounts, confirmed: boolean, sequence: number) => {
    const result = await set(limit, {
      // A confirmed deletion cannot be undone from here
      undo: confirmed ? false : undefined,
      confirmedClips: { clipCount: counts.clipCount, lockedCount: counts.lockedCount },
    });
    if (sequence !== request.current) return;
    if (!result.ok && result.clipCounts) decide(limit, result.clipCounts, sequence);
    else finish();
  };

  const shown = text ?? String(value);
  const bad = text !== null && parseClipsToKeep(text) === null;

  const commit = async () => {
    if (text === null || checking) return;
    const next = parseClipsToKeep(text);
    if (next === null) return;
    setText(null);
    if (next === value) return;
    const sequence = ++request.current;
    busy.current = true;
    setChecking(true);
    setStatsError(false);
    try {
      const stats = await window.api.storageGetStats();
      // Closing Settings while the count is loading must not apply a new limit.
      if (sequence !== request.current) return;
      decide(next, stats, sequence);
    } catch {
      if (sequence !== request.current) return;
      setText(String(next));
      setStatsError(true);
      finish();
    } finally {
      if (sequence === request.current) setChecking(false);
    }
  };

  const counts = pending?.counts;
  const loss =
    pending !== null
      ? clipsToKeepLoss(pending.counts.clipCount, pending.counts.lockedCount, pending.limit)
      : null;
  const total = loss ? loss.unlocked + loss.locked : 0;

  return (
    <Row
      id="maxClips"
      label="Clips to keep"
      description="15 to 100. The oldest unlocked clips go first."
      status={status}
    >
      {bad && <span className={styles.inlineErr}>15 to 100</span>}
      {statsError && (
        <span className={styles.inlineErr} role="alert">
          Could not check clip count. Try again.
        </span>
      )}
      <input
        type="number"
        min={CLIPS_MIN}
        max={CLIPS_MAX}
        value={shown}
        disabled={checking}
        aria-label="Clips to keep"
        className={classNames(w.input, w.number, { [w.bad]: bad })}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') setText(null);
        }}
        data-testid="clips-to-keep"
      />
      <ConfirmDialog
        isOpen={pending !== null}
        type="danger"
        title={`Keep ${pending?.limit} clips?`}
        message={
          loss && counts ? (
            <p>
              You have <b>{counts.clipCount}</b>. The <b>{loss.unlocked} oldest unlocked</b> clips
              are deleted now.{' '}
              {loss.locked > 0 ? (
                <>
                  Locked clips beyond the limit go too: <b>{loss.locked}</b> of the{' '}
                  {counts.lockedCount} locked.
                </>
              ) : (
                <>Locked clips ({counts.lockedCount}) stay.</>
              )}
            </p>
          ) : null
        }
        confirmText={`Delete ${total} clips`}
        onConfirm={() => {
          if (pending) void apply(pending.limit, pending.counts, true, request.current);
          setPending(null);
        }}
        onCancel={() => {
          setPending(null);
          finish();
        }}
      />
    </Row>
  );
}
