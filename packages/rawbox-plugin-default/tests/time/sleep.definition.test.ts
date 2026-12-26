import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { TIMEOUT_MS_MAX } from '@rawbox/plugin';
import { inputIssues } from '../support/input-issues.js';
import sleepDefinition from '../../src/time/sleep.definition.js';

const START = 1_700_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Settles `promise` into a record so a test can observe "not yet" without awaiting it. */
function track<T>(promise: Promise<T>) {
  const state: { settled: boolean } = { settled: false };
  void promise.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  return state;
}

test('sleep operation should wait for the specified duration', async () => {
  const pending = sleepDefinition.validatedHandler({ ms: 100 });
  const state = track(pending);

  await vi.advanceTimersByTimeAsync(99);
  expect(state.settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({ timestamp: START + 100 });
});

test('sleep operation should not start a timer when ms is 0', async () => {
  const result = await sleepDefinition.validatedHandler({ ms: 0 });

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({ timestamp: START });
  expect(vi.getTimerCount()).toBe(0);
});

test('sleep operation should return validation error for negative ms', async () => {
  // `-5` is a perfectly valid `number`, so this is not a type error — the
  // contract's `minimum: 0` is a runtime constraint, and rejecting it is
  // exactly what `validatedHandler` exists to do.
  const result = await sleepDefinition.validatedHandler({ ms: -5 });

  expect(inputIssues(result)).toEqual([
    { keyword: 'minimum', instancePath: '/ms', params: { comparison: '>=', limit: 0 } },
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

test('sleep operation should cancel promptly when context.signal aborts', async () => {
  const controller = new AbortController();
  const pending = sleepDefinition.validatedHandler(
    { ms: 10_000 },
    { emitRunEvent: () => false, signal: controller.signal },
  );
  const state = track(pending);

  await vi.advanceTimersByTimeAsync(30);
  expect(state.settled).toBe(false);

  controller.abort(new Error('cancelled sleep'));
  const result = await pending;

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: cancelled sleep');
  expect(vi.getTimerCount()).toBe(0);
});

test('sleep operation should reject immediately when context.signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));

  const result = await sleepDefinition.validatedHandler(
    { ms: 10_000 },
    { emitRunEvent: () => false, signal: controller.signal },
  );

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: already aborted');
  expect(vi.getTimerCount()).toBe(0);
});

test('sleep operation should coerce a non-Error abort reason into an Error carrying it', async () => {
  const controller = new AbortController();
  const pending = sleepDefinition.validatedHandler(
    { ms: 10_000 },
    { emitRunEvent: () => false, signal: controller.signal },
  );

  controller.abort('stop now');
  const result = await pending;

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: stop now');
});

test('sleep operation should say it was aborted when the abort reason is null', async () => {
  const controller = new AbortController();
  controller.abort(null);

  const result = await sleepDefinition.validatedHandler(
    { ms: 10_000 },
    { emitRunEvent: () => false, signal: controller.signal },
  );

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: Sleep aborted');
});

test('sleep operation should leave no abort listener on the signal once it has finished', async () => {
  const controller = new AbortController();
  const pending = sleepDefinition.validatedHandler(
    { ms: 100 },
    { emitRunEvent: () => false, signal: controller.signal },
  );
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(100);
  await pending;

  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
});

test('sleep operation should return validation error for ms exceeding TIMEOUT_MS_MAX', async () => {
  const result = await sleepDefinition.validatedHandler({ ms: TIMEOUT_MS_MAX + 1 });

  expect(inputIssues(result)).toEqual([
    { keyword: 'maximum', instancePath: '/ms', params: { comparison: '<=', limit: TIMEOUT_MS_MAX } },
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

test('sleep operation should abort immediately when ms is 0 and context.signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));

  const result = await sleepDefinition.validatedHandler(
    { ms: 0 },
    { emitRunEvent: () => false, signal: controller.signal },
  );

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: already aborted');
  expect(vi.getTimerCount()).toBe(0);
});
