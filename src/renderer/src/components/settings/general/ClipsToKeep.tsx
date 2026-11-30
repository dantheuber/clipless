import classNames from 'classnames';
import { useEffect, useRef, useState } from 'react';
import type { StorageStats } from '../../../../../shared/types';
import { ConfirmDialog } from '../../ConfirmDialog';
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

/**
 * Clips to keep (15 to 100). Commits on Enter or blur, never on a timer; out of range shows
 * "15 to 100" and does not apply; below the current count it asks once with the numbers.
 */
export function ClipsToKeep() {
  const { value, set, status } = useSetting('maxClips');
  const [text, setText] = useState<string | null>(null);
  const [pending, setPending] = useState<{ limit: number; stats: StorageStats } | null>(null);
  const [checking, setChecking] = useState(false);
  const [statsError, setStatsError] = useState(false);
  const request = useRef(0);

  useEffect(
    () => () => {
      request.current++;
    },
    []
  );

  const shown = text ?? String(value);
  const bad = text !== null && parseClipsToKeep(text) === null;

  const commit = async () => {
    if (text === null || checking) return;
    const next = parseClipsToKeep(text);
    if (next === null) return;
    setText(null);
    if (next === value) return;
    const sequence = ++request.current;
    setChecking(true);
    setStatsError(false);
    try {
      const stats = await window.api.storageGetStats();
      // Closing Settings while the count is loading must not apply a new limit.
      if (sequence !== request.current) return;
      if (next < stats.clipCount) {
        setPending({ limit: next, stats });
      } else {
        set(next);
      }
    } catch {
      if (sequence !== request.current) return;
      setText(String(next));
      setStatsError(true);
    } finally {
      if (sequence === request.current) setChecking(false);
    }
  };

  const stats = pending?.stats;
  const loss =
    pending !== null
      ? clipsToKeepLoss(pending.stats.clipCount, pending.stats.lockedCount, pending.limit)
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
          loss && stats ? (
            <p>
              You have <b>{stats.clipCount}</b>. The <b>{loss.unlocked} oldest unlocked</b> clips
              are deleted now.{' '}
              {loss.locked > 0 ? (
                <>
                  Locked clips beyond the limit go too: <b>{loss.locked}</b> of the{' '}
                  {stats.lockedCount} locked.
                </>
              ) : (
                <>Locked clips ({stats.lockedCount}) stay.</>
              )}
            </p>
          ) : null
        }
        confirmText={`Delete ${total} clips`}
        onConfirm={() => {
          if (pending) set(pending.limit, { undo: false });
          setPending(null);
        }}
        onCancel={() => setPending(null)}
      />
    </Row>
  );
}
