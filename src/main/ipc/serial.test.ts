import { describe, it, expect } from 'vitest';
import { createSerialQueue } from './serial';

describe('createSerialQueue', () => {
  it('starts a task only after the one before it has settled', async () => {
    const queue = createSerialQueue();
    const order: string[] = [];
    let finishFirst!: () => void;
    const first = queue(
      () =>
        new Promise<string>((resolve) => {
          order.push('first start');
          finishFirst = () => {
            order.push('first end');
            resolve('first');
          };
        })
    );
    const second = queue(async () => {
      order.push('second start');
      return 'second';
    });
    await Promise.resolve();
    expect(order).toEqual(['first start']);

    finishFirst();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(order).toEqual(['first start', 'first end', 'second start']);
  });

  it('runs the next task after a rejected one and keeps each result apart', async () => {
    const queue = createSerialQueue();
    const failing = queue(async () => {
      throw new Error('disk');
    });
    const next = queue(async () => 'ok');
    await expect(failing).rejects.toThrow('disk');
    await expect(next).resolves.toBe('ok');
  });
});
