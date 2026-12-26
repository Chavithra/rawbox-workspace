import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TIMEOUT_MS_MAX } from '@rawbox/plugin';
import { inputIssues } from '../support/input-issues.js';
import workflowThrottleDefinition from '../../src/time/workflow-throttle.definition.js';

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

test('workflow throttle operation should wait for specified time', async () => {
  const pending = workflowThrottleDefinition.validatedHandler({ ms: 100 });
  const state = track(pending);

  await vi.advanceTimersByTimeAsync(99);
  expect(state.settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({
    throttledMs: 100,
    timestamp: START + 100,
  });
});

test('workflow throttle operation should wait only the remainder when lastTimestamp is provided', async () => {
  const pending = workflowThrottleDefinition.validatedHandler({
    ms: 100,
    lastTimestamp: START - 40,
  });
  const state = track(pending);

  await vi.advanceTimersByTimeAsync(59);
  expect(state.settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({
    throttledMs: 60,
    timestamp: START + 60,
  });
});

test('workflow throttle operation should not wait if elapsed time is greater than or equal to ms', async () => {
  const result = await workflowThrottleDefinition.validatedHandler({
    ms: 100,
    lastTimestamp: START - 150,
  });

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({
    throttledMs: 0,
    timestamp: START,
  });
  expect(vi.getTimerCount()).toBe(0);
});

test('workflow throttle operation should not wait when elapsed time equals ms exactly', async () => {
  const result = await workflowThrottleDefinition.validatedHandler({
    ms: 100,
    lastTimestamp: START - 100,
  });

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({
    throttledMs: 0,
    timestamp: START,
  });
  expect(vi.getTimerCount()).toBe(0);
});

test('workflow throttle operation should cancel promptly when context.signal aborts', async () => {
  const controller = new AbortController();
  const pending = workflowThrottleDefinition.validatedHandler(
    { ms: 10_000 },
    { emitRunEvent: () => false, signal: controller.signal },
  );
  const state = track(pending);

  await vi.advanceTimersByTimeAsync(30);
  expect(state.settled).toBe(false);

  controller.abort(new Error('cancelled throttle'));
  const result = await pending;

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: cancelled throttle');
  expect(vi.getTimerCount()).toBe(0);
});

test('workflow throttle operation should return validation error for ms exceeding TIMEOUT_MS_MAX', async () => {
  const result = await workflowThrottleDefinition.validatedHandler({ ms: TIMEOUT_MS_MAX + 1 });

  expect(inputIssues(result)).toEqual([
    { keyword: 'maximum', instancePath: '/ms', params: { comparison: '<=', limit: TIMEOUT_MS_MAX } },
  ]);
  expect(vi.getTimerCount()).toBe(0);
});

test('workflow throttle operation should clamp throttledMs to ms when lastTimestamp is in the future', async () => {
  const pending = workflowThrottleDefinition.validatedHandler({
    ms: 100,
    lastTimestamp: START + 500,
  });
  const state = track(pending);

  await vi.advanceTimersByTimeAsync(99);
  expect(state.settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;

  expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({
    throttledMs: 100,
    timestamp: START + 100,
  });
});

test('workflow throttle operation should abort immediately when sleepMs is 0 and context.signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));

  const result = await workflowThrottleDefinition.validatedHandler(
    { ms: 100, lastTimestamp: START - 150 },
    { emitRunEvent: () => false, signal: controller.signal },
  );

  expect(result._unsafeUnwrapErr().message).toBe('Handler exception: Error: already aborted');
  expect(vi.getTimerCount()).toBe(0);
});
