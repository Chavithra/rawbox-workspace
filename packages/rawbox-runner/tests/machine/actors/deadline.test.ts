import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TIMED_OUT, startDeadline } from '../../../src/machine/actors/deadline.js';

/** Work that is never done, as a hung import or handler is. */
const hang = (): Promise<never> => new Promise(() => {});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('startDeadline', () => {
  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'treats %s as no bound: no timer, and the work itself is awaited',
    async (timeoutMs) => {
      const onExpire = vi.fn();
      const deadline = startDeadline(timeoutMs, onExpire);
      const work = Promise.resolve('done');

      expect(vi.getTimerCount()).toBe(0);
      expect(deadline.race(work)).toBe(work);
      deadline.cancel();
      expect(deadline.expired).toBe(false);
      expect(onExpire).not.toHaveBeenCalled();
    },
  );

  it('gives the value of work that settles in time', async () => {
    const deadline = startDeadline(100);

    await expect(deadline.race(Promise.resolve('done'))).resolves.toBe('done');
    expect(deadline.expired).toBe(false);
  });

  it('passes on the rejection of work that fails in time', async () => {
    const deadline = startDeadline(100);

    await expect(deadline.race(Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });

  it('expires at the bound and not before, telling its owner once', async () => {
    const onExpire = vi.fn();
    const deadline = startDeadline(100, onExpire);
    const raced = deadline.race(hang());

    await vi.advanceTimersByTimeAsync(99);
    expect(deadline.expired).toBe(false);
    expect(onExpire).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(raced).resolves.toBe(TIMED_OUT);
    expect(deadline.expired).toBe(true);
    expect(onExpire).toHaveBeenCalledTimes(1);
  });

  it('spends one bound across everything it races', async () => {
    const deadline = startDeadline(100);
    const first = deadline.race(
      new Promise((resolve) => {
        setTimeout(() => resolve('loaded'), 60);
      }),
    );
    await vi.advanceTimersByTimeAsync(60);
    await expect(first).resolves.toBe('loaded');

    const second = deadline.race(hang());
    await vi.advanceTimersByTimeAsync(40);

    await expect(second).resolves.toBe(TIMED_OUT);
  });

  it('consumes the rejection of work abandoned at the bound', async () => {
    let rejectWork: (error: Error) => void = () => {};
    const deadline = startDeadline(100);
    const raced = deadline.race(
      new Promise((_resolve, reject) => {
        rejectWork = reject;
      }),
    );
    await vi.advanceTimersByTimeAsync(100);

    // An unhandled rejection would fail the test run.
    rejectWork(new Error('too late'));

    await expect(raced).resolves.toBe(TIMED_OUT);
  });

  it('never expires once cancelled, however often', async () => {
    const onExpire = vi.fn();
    const deadline = startDeadline(100, onExpire);

    deadline.cancel();
    deadline.cancel();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(vi.getTimerCount()).toBe(0);
    expect(deadline.expired).toBe(false);
    expect(onExpire).not.toHaveBeenCalled();
  });

  it('stays expired when cancelled afterwards', async () => {
    const deadline = startDeadline(100);
    await vi.advanceTimersByTimeAsync(100);

    deadline.cancel();

    expect(deadline.expired).toBe(true);
  });
});
