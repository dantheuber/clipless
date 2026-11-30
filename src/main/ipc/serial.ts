/**
 * Run tasks one at a time, in the order they were queued. A task starts only after the
 * one before it has settled, whether it resolved or rejected, and each caller gets its
 * own task's result.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(
      () => {},
      () => {}
    );
    return run;
  };
}
