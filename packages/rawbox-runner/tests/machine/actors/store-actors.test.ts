import { describe, expect, it } from 'vitest';
import { err, ok } from 'neverthrow';
import type { BoxStrategy } from '@rawbox/store';

import { exitFunc } from '../../../src/machine/actors/exit-actor.js';
import { syncDbFunc } from '../../../src/machine/actors/sync-db-actor.js';
import type { MachineExecution } from '../../../src/machine/machine-types.js';
import type { ResolvedStep } from '../../../src/workflow/step-types.js';
import { FakeBoxStore } from '../fake-box-store.js';

// The two actors that write: `syncDb` between steps, `exit` after the last one.

const KV = { name: 'lmdb-kv', valueSizeMax: 1024 } as const;
const CHECKPOINT_KV = { name: 'lmdb-kv', valueSizeMax: 4096 } as const;

function step(storageLocation: Partial<ResolvedStep['storageLocation']>): ResolvedStep {
  return {
    definitionLocation: {
      contractRegistryHash: 'a'.repeat(64),
      definitionPath: './op.definition.js',
      contractRegistryPath: '/plugins/registry.js',
    },
    storageLocation: { input: {}, output: {}, error: {}, ...storageLocation },
  };
}

const STEP_LIST = [
  step({
    output: { sum: { key: 'total', strategy: KV } },
    error: { message: { key: 'failure', strategy: KV } },
  }),
  step({
    input: {
      own: { key: 'total', strategy: KV },
      shared: { key: 'rate', workflow: 'other-wf', strategy: KV },
    },
  }),
];

const DONE_OK = { kind: 'ok', index: 0, outputRecord: { sum: 3 } } as const;
const DONE_ERROR = { kind: 'error', index: 0, errorRecord: { message: 'no' } } as const;

const location = (key: string, strategy: BoxStrategy = KV, workflow = 'wf') => ({
  key,
  workflow,
  workspace: 'ws',
  strategy,
});
const SUM_BOX = { content: 3, location: location('total') };
const FAILURE_BOX = { content: 'no', location: location('failure') };

function checkpointBox(position: {
  completed?: true;
  nextStepIndex: number | null;
  pendingFifoInputs?: Readonly<Record<string, unknown>>;
}) {
  return {
    content: expect.objectContaining({
      runId: 'run-1',
      workflowHash: 'hash',
      iterationByStepIndex: { '0': 1 },
      ...position,
    }),
    location: location('rawbox:checkpoint:run-1', CHECKPOINT_KV),
  };
}

function inputOf(boxStore: FakeBoxStore, execution: Partial<MachineExecution>) {
  return {
    boxStore,
    workflow: { name: 'wf', pluginPathList: [], stepList: STEP_LIST },
    workspace: 'ws',
    execution: {
      todoStep: null,
      doneStep: null,
      iterationByStepIndex: { '0': 1 },
      ...execution,
    },
    runId: 'run-1',
    checkpoint: { strategy: CHECKPOINT_KV, workflowHash: 'hash' },
  };
}

describe('syncDbFunc', () => {
  it("writes the finished step's outputs and the checkpoint, and reads the inputs, in one batch", async () => {
    const boxStore = new FakeBoxStore(async () => ok({ own: 3, shared: 7 }));

    const result = await syncDbFunc({
      input: inputOf(boxStore, { doneStep: DONE_OK, todoStep: { index: 1 } }),
    });

    expect(boxStore.batchList).toEqual([
      {
        puts: [SUM_BOX, checkpointBox({ nextStepIndex: 1 })],
        gets: { own: location('total'), shared: location('rate', KV, 'other-wf') },
      },
    ]);
    expect(result._unsafeUnwrap()).toEqual({
      doneStep: null,
      todoStep: { index: 1, inputRecord: { own: 3, shared: 7 } },
    });
  });

  it('writes the error record of a step that declared a failure', async () => {
    const boxStore = new FakeBoxStore();

    await syncDbFunc({
      input: inputOf(boxStore, { doneStep: DONE_ERROR, todoStep: { index: 1 } }),
    });

    expect(boxStore.batchList[0]?.puts).toEqual([
      FAILURE_BOX,
      checkpointBox({ nextStepIndex: 1 }),
    ]);
  });

  it('writes only the checkpoint before the first step', async () => {
    const boxStore = new FakeBoxStore();

    await syncDbFunc({ input: inputOf(boxStore, { todoStep: { index: 0 } }) });

    expect(boxStore.batchList).toEqual([
      { puts: [checkpointBox({ nextStepIndex: 0 })], gets: {} },
    ]);
  });

  it.each([
    [{ todoStep: null }, 'Parameter `todoStep` should be defined at this stage.'],
    [{ todoStep: { index: 9 } }, "Can't find the step with index 9"],
    [
      { todoStep: { index: 1 }, doneStep: { ...DONE_OK, index: 8 } },
      "Can't find the step with index 8",
    ],
    [
      { todoStep: { index: 1 }, doneStep: { ...DONE_OK, outputRecord: {} } },
      'Field sum not found in the values record',
    ],
  ])('refuses %j before touching the store', async (execution, message) => {
    const boxStore = new FakeBoxStore();

    const result = await syncDbFunc({ input: inputOf(boxStore, execution) });

    expect(result._unsafeUnwrapErr().message).toBe(message);
    expect(boxStore.batchList).toEqual([]);
  });

  it('reports what the store reported', async () => {
    const boxStore = new FakeBoxStore(async () => err('disk full'));

    const result = await syncDbFunc({ input: inputOf(boxStore, { todoStep: { index: 1 } }) });

    expect(result._unsafeUnwrapErr()).toEqual(new Error('disk full'));
  });

  it('passes afterGets saving popped FIFO inputs in the checkpoint', async () => {
    const FIFO = { name: 'lmdb-fifo', queueSizeMax: 8, valueSizeMax: 1024 } as const;
    const boxStore = new FakeBoxStore(async () => ok({ item: 'first', cfg: 42 }));
    const result = await syncDbFunc({
      input: {
        ...inputOf(boxStore, { todoStep: { index: 0 } }),
        workflow: {
          name: 'wf',
          pluginPathList: [],
          stepList: [
            step({
              input: {
                item: { key: 'queue', strategy: FIFO },
                cfg: { key: 'cfg', strategy: KV },
              },
            }),
          ],
        },
      },
    });

    expect(boxStore.batchList[0]?.afterGets).toBeTypeOf('function');
    expect(boxStore.postPutList).toEqual([
      checkpointBox({
        nextStepIndex: 0,
        pendingFifoInputs: { item: 'first' },
      }),
    ]);
    expect(result._unsafeUnwrap()).toEqual({
      doneStep: null,
      todoStep: { index: 0, inputRecord: { item: 'first', cfg: 42 } },
    });
  });

  it('skips FIFO gets when pendingFifoInputs already holds them, while reading KV inputs fresh', async () => {
    const FIFO = { name: 'lmdb-fifo', queueSizeMax: 8, valueSizeMax: 1024 } as const;
    const boxStore = new FakeBoxStore(async () => ok({ cfg: 99 }));
    const result = await syncDbFunc({
      input: {
        ...inputOf(boxStore, {
          todoStep: { index: 0, pendingFifoInputs: { item: 'saved-first' } },
        }),
        workflow: {
          name: 'wf',
          pluginPathList: [],
          stepList: [
            step({
              input: {
                item: { key: 'queue', strategy: FIFO },
                cfg: { key: 'cfg', strategy: KV },
              },
            }),
          ],
        },
      },
    });

    expect(boxStore.batchList[0]?.gets).toEqual({ cfg: location('cfg', KV) });
    expect(boxStore.batchList[0]?.afterGets).toBeUndefined();
    expect(boxStore.batchList[0]?.puts).toEqual([
      checkpointBox({
        nextStepIndex: 0,
        pendingFifoInputs: { item: 'saved-first' },
      }),
    ]);
    expect(result._unsafeUnwrap()).toEqual({
      doneStep: null,
      todoStep: { index: 0, inputRecord: { item: 'saved-first', cfg: 99 } },
    });
  });
});

describe('exitFunc', () => {
  it('writes the last outputs and the completed checkpoint in one batch', async () => {
    const boxStore = new FakeBoxStore();

    const result = await exitFunc({ input: inputOf(boxStore, { doneStep: DONE_OK }) });

    expect(result.isOk()).toBe(true);
    expect(boxStore.batchList).toEqual([
      { puts: [SUM_BOX, checkpointBox({ completed: true, nextStepIndex: null })] },
    ]);
  });

  it('does not write doneStep outputs or a completed checkpoint when hasError is true', async () => {
    const boxStore = new FakeBoxStore();

    const result = await exitFunc({
      input: { ...inputOf(boxStore, { doneStep: DONE_ERROR }), hasError: true },
    });

    expect(result.isOk()).toBe(true);
    expect(boxStore.batchList).toEqual([]);
  });

  it('opens no transaction for a failed run with nothing to write', async () => {
    const boxStore = new FakeBoxStore();

    const result = await exitFunc({ input: { ...inputOf(boxStore, {}), hasError: true } });

    expect(result.isOk()).toBe(true);
    expect(boxStore.batchList).toEqual([]);
  });

  it.each([
    [{ ...DONE_OK, index: 8 }, "Can't find the step with index 8"],
    [{ ...DONE_ERROR, errorRecord: {} }, 'Field message not found in the values record'],
  ])('refuses %j before touching the store', async (doneStep, message) => {
    const boxStore = new FakeBoxStore();

    const result = await exitFunc({ input: inputOf(boxStore, { doneStep }) });

    expect(result._unsafeUnwrapErr().message).toBe(message);
    expect(boxStore.batchList).toEqual([]);
  });

  it('reports what the store reported', async () => {
    const result = await exitFunc({
      input: inputOf(new FakeBoxStore(async () => err('disk full')), {}),
    });

    expect(result._unsafeUnwrapErr()).toEqual(new Error('disk full'));
  });
});
