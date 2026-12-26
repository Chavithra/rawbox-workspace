import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { err, ok } from 'neverthrow';
import { Type } from 'typebox';
import { setupPluginRegistry } from '@rawbox/plugin';
import {
  ContractRegistryCache,
  loadDefinition,
  type HandlerContext,
  type HostRunEvent,
} from '@rawbox/plugin/core';

import {
  StepTimeoutError,
  runFunc,
  summarizeLogicalError,
} from '../../../src/machine/actors/run-actor.js';

// The actor against real definitions, with only the module import replaced: the
// contract checks whose failures decide whether a step is retried are real.

vi.mock('@rawbox/plugin/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@rawbox/plugin/core')>()),
  loadDefinition: vi.fn(),
}));

const { createOperationDefinition } = setupPluginRegistry({
  operationsRecord: {
    './op.definition.js': {
      type: 'operation',
      description: 'Test operation',
      inputSchema: Type.Object({ value: Type.String() }),
      outputSchema: Type.Object({ value: Type.String() }),
      errorSchema: Type.Object({ message: Type.Optional(Type.String()), code: Type.Optional(Type.Number()) }),
      version: '1.0.0',
    },
  },
});

type Operation = Parameters<typeof createOperationDefinition<'./op.definition.js'>>[1];

/** The definition every `loadDefinition` call answers with. */
function useHandler(handler: Operation): void {
  vi.mocked(loadDefinition).mockResolvedValue(
    ok(createOperationDefinition('./op.definition.js', handler)),
  );
}

interface RunOptions {
  inputRecord?: Record<string, unknown>;
  label?: string;
  timeoutMs?: number;
  retry?: { maxAttempts: number; backoffMs: number };
  signal?: AbortSignal;
  actorSignal?: AbortSignal;
}

/** Runs step 0, recording every event a handler or the actor emitted. */
function runStep(options: RunOptions = {}): {
  result: ReturnType<typeof runFunc>;
  eventList: HostRunEvent[];
} {
  const eventList: HostRunEvent[] = [];
  const result = runFunc({
    input: {
      contractRegistryCache: new ContractRegistryCache(),
      workflow: {
        name: 'wf',
        pluginPathList: [],
        stepList: [
          {
            definitionLocation: {
              contractRegistryHash: 'a'.repeat(64),
              definitionPath: './op.definition.js',
              contractRegistryPath: '/plugins/contract-registry.js',
            },
            storageLocation: { input: {}, output: {}, error: {} },
            ...(options.label === undefined ? {} : { label: options.label }),
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options.retry === undefined ? {} : { retry: options.retry }),
          },
        ],
      },
      execution: {
        todoStep: { index: 0, inputRecord: options.inputRecord ?? { value: 'in' } },
        doneStep: null,
      },
      createStepHandlerContext: (signal) => {
        let revoked = false;
        return {
          context: {
            signal: signal ?? new AbortController().signal,
            emitRunEvent: (event) => {
              if (revoked) return false;
              eventList.push(event);
              return true;
            },
          },
          revoke: () => {
            revoked = true;
          },
        };
      },
      signal: options.signal,
    },
    signal: options.actorSignal,
  });
  return { result, eventList };
}

function retryWarning(attempt: number, maxAttempts: number, backoffMs: number, reason: string) {
  return {
    event: 'log',
    level: 'warn',
    message: `Step 0 attempt ${attempt}/${maxAttempts} failed (${reason}); retrying in ${backoffMs}ms`,
    data: { attempt, maxAttempts, backoffMs, reason },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(loadDefinition).mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('what one attempt reports', () => {
  it('returns the outputs of a step that succeeded', async () => {
    useHandler(async ({ value }) => ok({ value: `${value}!` }));

    const { result, eventList } = runStep();

    expect((await result)._unsafeUnwrap()).toEqual({
      doneStep: { kind: 'ok', index: 0, outputRecord: { value: 'in!' } },
    });
    expect(eventList).toEqual([]);
  });

  it('refuses to run without a todoStep that has inputs, or a step at its index', async () => {
    const input = {
      contractRegistryCache: new ContractRegistryCache(),
      workflow: { name: 'wf', pluginPathList: [], stepList: [] },
    };

    const withoutTodo = await runFunc({
      input: { ...input, execution: { todoStep: null, doneStep: null } },
    });
    const withoutInputs = await runFunc({
      input: { ...input, execution: { todoStep: { index: 0 }, doneStep: null } },
    });
    const withoutStep = await runFunc({
      input: { ...input, execution: { todoStep: { index: 4, inputRecord: {} }, doneStep: null } },
    });

    expect(withoutTodo._unsafeUnwrapErr().message).toBe('todoStep is required to execute runFunc');
    expect(withoutInputs._unsafeUnwrapErr().message).toBe('todoStep is required to execute runFunc');
    expect(withoutStep._unsafeUnwrapErr().message).toBe('Step at index 4 not found in stepList');
  });

  it.each([
    { label: undefined, named: 'Step 0' },
    { label: 'slow', named: 'Step 0 "slow"' },
  ])('names $named and its bound when the bound expires', async ({ label, named }) => {
    let signal: AbortSignal | undefined;
    useHandler((_input, context) => {
      signal = context.signal;
      return new Promise(() => {});
    });

    const { result } = runStep({ timeoutMs: 40, ...(label === undefined ? {} : { label }) });
    await vi.advanceTimersByTimeAsync(40);

    const error = (await result)._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(StepTimeoutError);
    expect(error).toMatchObject({
      message: `${named} timed out after 40 ms (the handler did not return).`,
      timeoutMs: 40,
    });
    expect(signal?.reason).toBeInstanceOf(StepTimeoutError);
  });

  it('stops accepting events from a handler whose bound expired', async () => {
    let context: HandlerContext | undefined;
    useHandler((_input, handlerContext) => {
      context = handlerContext;
      return new Promise(() => {});
    });

    const { result, eventList } = runStep({ timeoutMs: 40 });
    await vi.advanceTimersByTimeAsync(0);
    expect(context?.emitRunEvent({ event: 'log', message: 'in time' })).toBe(true);
    await vi.advanceTimersByTimeAsync(40);
    await result;

    expect(context?.emitRunEvent({ event: 'log', message: 'too late' })).toBe(false);
    expect(eventList).toEqual([{ event: 'log', message: 'in time' }]);
  });
});

describe('what is retried', () => {
  const retry = { maxAttempts: 2, backoffMs: 100 };

  it('warns once, waits out the backoff and runs again after a thrown error', async () => {
    const handler = vi.fn<Operation>(async () => {
      throw new Error('502');
    });
    useHandler(handler);

    const { result, eventList } = runStep({ retry });
    await vi.advanceTimersByTimeAsync(99);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(eventList).toEqual([retryWarning(1, 2, 100, 'Handler exception: Error: 502')]);
    await vi.advanceTimersByTimeAsync(1);

    expect((await result)._unsafeUnwrapErr().message).toBe('Handler exception: Error: 502');
    expect(handler).toHaveBeenCalledTimes(2);
    expect(eventList).toHaveLength(1);
  });

  it('retries at once when there is no backoff', async () => {
    const handler = vi
      .fn<Operation>()
      .mockRejectedValueOnce(new Error('502'))
      .mockResolvedValue(ok({ value: 'second' }));
    useHandler(handler);

    const { result } = runStep({ retry: { maxAttempts: 2, backoffMs: 0 } });

    expect((await result)._unsafeUnwrap()).toEqual({
      doneStep: { kind: 'ok', index: 0, outputRecord: { value: 'second' } },
    });
  });

  it.each([
    { record: { message: 'busy' }, reason: 'busy' },
    { record: { code: 7 }, reason: '{"code":7}' },
  ])('warns with $reason for the declared error $record', async ({ record, reason }) => {
    useHandler(async () => err(record));

    const { result, eventList } = runStep({ retry });
    await vi.advanceTimersByTimeAsync(100);

    expect((await result)._unsafeUnwrap()).toEqual({
      doneStep: { kind: 'error', index: 0, errorRecord: record },
    });
    expect(eventList).toEqual([retryWarning(1, 2, 100, reason)]);
  });

  it('warns about a handler that ran out of time, after its own context was revoked', async () => {
    useHandler(() => new Promise(() => {}));

    const { result, eventList } = runStep({ timeoutMs: 40, retry });
    await vi.advanceTimersByTimeAsync(40 + 100 + 40);

    expect((await result)._unsafeUnwrapErr()).toBeInstanceOf(StepTimeoutError);
    expect(eventList).toEqual([
      retryWarning(1, 2, 100, 'Step 0 timed out after 40 ms (the handler did not return).'),
    ]);
  });

  it('retries a bound that expired while the definition was loading, without a warning', async () => {
    vi.mocked(loadDefinition).mockReturnValue(new Promise(() => {}));

    const { result, eventList } = runStep({ timeoutMs: 40, retry });
    await vi.advanceTimersByTimeAsync(40 + 100 + 40);

    expect((await result)._unsafeUnwrapErr()).toBeInstanceOf(StepTimeoutError);
    expect(loadDefinition).toHaveBeenCalledTimes(2);
    expect(eventList).toEqual([]);
  });

  it('does not retry a definition that cannot be loaded', async () => {
    vi.mocked(loadDefinition).mockResolvedValue(err('no such module'));

    const { result, eventList } = runStep({ retry });

    expect((await result)._unsafeUnwrapErr().message).toBe('no such module');
    expect(loadDefinition).toHaveBeenCalledTimes(1);
    expect(eventList).toEqual([]);
  });

  // `JSON.parse` is untyped, as a plugin written in JavaScript is.
  it.each([
    {
      broken: 'input',
      inputRecord: { value: 1 },
      handler: async () => ok({ value: 'unused' }),
      message: /^Input validation error: /,
    },
    {
      broken: 'output',
      inputRecord: { value: 'in' },
      handler: async () => ok(JSON.parse('{"value":1}')),
      message: /^Output validation error: /,
    },
    {
      broken: 'error record',
      inputRecord: { value: 'in' },
      handler: async () => err(JSON.parse('{"message":1}')),
      message: /^Handler Result\.Error: /,
    },
  ])('does not retry a broken $broken contract', async ({ inputRecord, handler, message }) => {
    const spy = vi.fn<Operation>(handler);
    useHandler(spy);

    const { result, eventList } = runStep({ inputRecord, retry });

    expect((await result)._unsafeUnwrapErr().message).toMatch(message);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(eventList).toEqual([]);
  });
});

describe('handler input isolation across retries', () => {
  const nestedRegistry = setupPluginRegistry({
    operationsRecord: {
      './nested.definition.js': {
        type: 'operation',
        description: 'Operation with nested object and array input',
        inputSchema: Type.Object({
          nested: Type.Object({
            count: Type.Number(),
            tags: Type.Array(Type.String()),
          }),
        }),
        outputSchema: Type.Object({
          count: Type.Number(),
          tags: Type.Array(Type.String()),
        }),
        errorSchema: Type.Object({ message: Type.String() }),
        version: '1.0.0',
      },
    },
  });

  type NestedOp = Parameters<
    typeof nestedRegistry.createOperationDefinition<'./nested.definition.js'>
  >[1];

  function useNestedHandler(handler: NestedOp): void {
    vi.mocked(loadDefinition).mockResolvedValue(
      ok(nestedRegistry.createOperationDefinition('./nested.definition.js', handler)),
    );
  }

  it('gives each retry attempt an unmutated clone after an attempt throws', async () => {
    const inputRecord = { nested: { count: 1, tags: ['orig'] } };
    let attempts = 0;
    let secondAttemptInput: unknown;

    useNestedHandler(async (input) => {
      attempts += 1;
      if (attempts === 1) {
        input.nested.count = 999;
        input.nested.tags.push('mutated');
        throw new Error('transient failure');
      }
      secondAttemptInput = structuredClone(input);
      return ok(input.nested);
    });

    const { result } = runStep({
      inputRecord,
      retry: { maxAttempts: 2, backoffMs: 0 },
    });

    expect((await result)._unsafeUnwrap()).toEqual({
      doneStep: { kind: 'ok', index: 0, outputRecord: { count: 1, tags: ['orig'] } },
    });
    expect(attempts).toBe(2);
    expect(secondAttemptInput).toEqual({ nested: { count: 1, tags: ['orig'] } });
    expect(inputRecord).toEqual({ nested: { count: 1, tags: ['orig'] } });
  });

  it('gives each retry attempt an unmutated clone after an attempt times out', async () => {
    const inputRecord = { nested: { count: 1, tags: ['orig'] } };
    let attempts = 0;
    let secondAttemptInput: unknown;

    useNestedHandler(async (input) => {
      attempts += 1;
      if (attempts === 1) {
        input.nested.count = 999;
        input.nested.tags.push('mutated');
        return new Promise(() => {});
      }
      secondAttemptInput = structuredClone(input);
      return ok(input.nested);
    });

    const { result } = runStep({
      inputRecord,
      timeoutMs: 40,
      retry: { maxAttempts: 2, backoffMs: 0 },
    });
    await vi.advanceTimersByTimeAsync(40);

    expect((await result)._unsafeUnwrap()).toEqual({
      doneStep: { kind: 'ok', index: 0, outputRecord: { count: 1, tags: ['orig'] } },
    });
    expect(attempts).toBe(2);
    expect(secondAttemptInput).toEqual({ nested: { count: 1, tags: ['orig'] } });
    expect(inputRecord).toEqual({ nested: { count: 1, tags: ['orig'] } });
  });
});

describe('a run that is stopped', () => {
  it.each(['signal', 'actorSignal'] as const)(
    'runs nothing when its %s has already aborted',
    async (source) => {
      const { result } = runStep({ [source]: AbortSignal.abort() });

      expect((await result)._unsafeUnwrapErr().message).toBe('Step aborted');
      expect(loadDefinition).not.toHaveBeenCalled();
    },
  );

  it('aborts the handler and reports the abort, whatever the handler then returns', async () => {
    const controller = new AbortController();
    let reason: unknown;
    useHandler(
      (_input, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            reason = signal.reason;
            resolve(ok({ value: 'late' }));
          });
        }),
    );

    const { result, eventList } = runStep({
      timeoutMs: 1000,
      retry: { maxAttempts: 2, backoffMs: 0 },
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    expect((await result)._unsafeUnwrapErr().message).toBe('Step aborted');
    expect(reason).toMatchObject({ message: 'Step aborted' });
    expect(eventList).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up a backoff the moment it is stopped', async () => {
    const controller = new AbortController();
    const handler = vi.fn<Operation>().mockRejectedValue(new Error('502'));
    useHandler(handler);

    const { result } = runStep({
      retry: { maxAttempts: 5, backoffMs: 10_000 },
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();

    expect((await result)._unsafeUnwrapErr().message).toBe('Step aborted');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('summarizeLogicalError', () => {
  it('prefers a non-empty message, then JSON, then String', () => {
    expect(summarizeLogicalError({ message: 'why', code: 1 })).toBe('why');
    expect(summarizeLogicalError({ message: '', code: 1 })).toBe('{"message":"","code":1}');
    expect(summarizeLogicalError({ size: 1n })).toBe('[object Object]');
  });
});
