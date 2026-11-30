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

/** One change of the limit, from the value it replaces, under way. */
interface Edit {
  limit: number;
  from: number;
  /** An undo of an earlier change: it is saved without an undo of its own */
  viaUndo: boolean;
  /** The request counter when this edit began; a later edit or an unmount cancels it */
  sequence: number;
}

/**
 * The change() of the control on screen. The saved status keeps its undo link for five
 * seconds and a failed one its retry link until retried, in SettingsProvider, which outlives a
 * tab change; the instance that made them is unmounted by then and a dialog it opened would
 * go nowhere. The links call whichever instance is mounted when they are clicked.
 */
const mounted: { change: ((limit: number, from: number, viaUndo: boolean) => void) | null } = {
  change: null,
};

/**
 * Clips to keep (15 to 100). Commits on Enter or blur, never on a timer; out of range shows
 * "15 to 100" and does not apply; below the current count it asks once with the numbers.
 *
 * The numbers come from the saved snapshot, which trails the clips window's list by its
 * save debounce, so the limit travels with the counts it was decided on and the clips
 * window applies it only while its live counts still equal them. When they differ the
 * answer carries the live counts, nothing has changed, and the decision is made again with
 * those: a new dialog when they call for one.
 *
 * Undo and retry are edits too: each reads the count again and asks when the limit it puts
 * back would delete clips, so no path saves a limit below a count the user never saw.
 */
export function ClipsToKeep({ onNavigationGuardChange }: ClipsToKeepProps) {
  const { value, set, status } = useSetting('maxClips');
  const [text, setText] = useState<string | null>(null);
  const [pending, setPending] = useState<{ edit: Edit; counts: ClipCounts } | null>(null);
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
  const decide = (edit: Edit, counts: ClipCounts) => {
    if (edit.limit < counts.clipCount) setPending({ edit, counts });
    else void apply(edit, counts, false);
  };

  /** Send the limit with the counts it was decided on; decide again if the live ones differ. */
  const apply = async (edit: Edit, counts: ClipCounts, confirmed: boolean) => {
    const result = await set(edit.limit, {
      // A confirmed deletion cannot be undone from here, and an undo offers none of its own.
      // Undo is a new edit: the count is read again and a limit that would now delete
      // clips (captured since the increase) is asked about first.
      undo: confirmed || edit.viaUndo ? false : () => mounted.change?.(edit.from, edit.limit, true),
      // Retry is a new edit too: the list may have moved while the clips window was silent,
      // and the dialog, not a stale confirmation, has to cover what is deleted now.
      retry: () => mounted.change?.(edit.limit, edit.from, edit.viaUndo),
      confirmedClips: { clipCount: counts.clipCount, lockedCount: counts.lockedCount },
    });
    if (edit.sequence !== request.current) return;
    if (!result.ok && result.clipCounts) decide(edit, result.clipCounts);
    else finish();
  };

  /** Read the live count for a new limit, then ask or apply. */
  const change = async (limit: number, from: number, viaUndo: boolean) => {
    if (busy.current) return;
    const edit: Edit = { limit, from, viaUndo, sequence: ++request.current };
    busy.current = true;
    setChecking(true);
    setStatsError(false);
    try {
      const stats = await window.api.storageGetStats();
      // Closing Settings while the count is loading must not apply a new limit.
      if (edit.sequence !== request.current) return;
      decide(edit, stats);
    } catch {
      if (edit.sequence !== request.current) return;
      setText(String(limit));
      setStatsError(true);
      finish();
    } finally {
      if (edit.sequence === request.current) setChecking(false);
    }
  };

  // Every render, so a retained undo or retry link reaches this instance's latest closures
  useEffect(() => {
    const current = (limit: number, from: number, viaUndo: boolean) =>
      void change(limit, from, viaUndo);
    mounted.change = current;
    return () => {
      if (mounted.change === current) mounted.change = null;
    };
  });

  const shown = text ?? String(value);
  const bad = text !== null && parseClipsToKeep(text) === null;

  const commit = () => {
    if (text === null || checking) return;
    const next = parseClipsToKeep(text);
    if (next === null) return;
    setText(null);
    if (next === value) return;
    void change(next, value, false);
  };

  const counts = pending?.counts;
  const loss =
    pending !== null
      ? clipsToKeepLoss(pending.counts.clipCount, pending.counts.lockedCount, pending.edit.limit)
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
        title={`Keep ${pending?.edit.limit} clips?`}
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
          if (pending) void apply(pending.edit, pending.counts, true);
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
