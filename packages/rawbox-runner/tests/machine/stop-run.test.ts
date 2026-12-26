import { beforeEach, describe, expect, it, vi } from 'vitest';
import { err, ok, type Result } from 'neverthrow';
import { Type } from 'typebox';
import { setupPluginRegistry } from '@rawbox/plugin';
import { ContractRegistryCache, loadDefinition } from '@rawbox/plugin/core';

import { FakeBoxStore } from './fake-box-store.js';
import { startRun } from './start-run.js';

// Stopping a run in each of its phases. Whatever is in flight when the stop
// lands, the run concludes at once, and what that work comes to later is ignored.

vi.mock('@rawbox/plugin/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@rawbox/plugin/core')>()),
  loadDefinition: vi.fn(),
}));

const { contractRegistry, createOperationDefinition } = setupPluginRegistry({
  operationsRecord: {
    './op.definition.js': {
      type: 'operation',
      description: 'Test operation',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({}),
      errorSchema: Type.Object({}),
      version: '1.0.0',
    },
  },
});

const contractRegistryCache = new ContractRegistryCache();
const workflow = {
  name: 'wf',
  pluginPathList: [],
  stepList: [
    {
      definitionLocation: {
        contractRegistryHash: contractRegistryCache.addContractRegistry(contractRegistry),
        definitionPath: './op.definition.js',
        contractRegistryPath: '/plugins/registry.js',
      },
      storageLocation: { input: {}, output: {}, error: {} },
      label: 'only',
    },
  ],
};

type Answer = Result<Record<string, unknown>, string>;

/** A store whose transactions stay in flight until `answer` is called. */
function pendingStore() {
  const { promise, resolve: answer } = Promise.withResolvers<Answer>();
  return { boxStore: new FakeBoxStore(() => promise), answer };
}

/** Lets everything already settled run its course, and anything that follows from it. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const handler = vi.fn();

beforeEach(() => {
  handler.mockReset().mockResolvedValue(ok({}));
  vi.mocked(loadDefinition).mockResolvedValue(
    ok(createOperationDefinition('./op.definition.js', handler)),
  );
});

describe('a run stopped', () => {
  it('while selecting touches neither the store nor a handler', async () => {
    const boxStore = new FakeBoxStore();
    const run = startRun({ boxStore, contractRegistryCache, workflow });

    run.stop();

    expect(run.phaseList).toEqual(['selecting', 'stopping']);
    expect((await run.done).error).toBeUndefined();
    await settle();
    expect(run.phaseList).toEqual(['selecting', 'stopping']);
    expect(boxStore.batchList).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each<{ late: string; answer: Answer }>([
    { late: 'success', answer: ok({}) },
    { late: 'failure', answer: err('disk full') },
  ])('while syncing ignores the late $late of the transaction', async ({ answer }) => {
    const store = pendingStore();
    const run = startRun({ boxStore: store.boxStore, contractRegistryCache, workflow });
    await vi.waitFor(() => expect(run.phaseList.at(-1)).toBe('syncingDb'));

    run.stop();

    expect((await run.done).error).toBeUndefined();
    store.answer(answer);
    await settle();
    expect(run.phaseList).toEqual(['selecting', 'syncingDb', 'stopping']);
    expect(store.boxStore.batchList).toHaveLength(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it('while running aborts the handler at once and ignores its late result', async () => {
    const { promise, resolve } = Promise.withResolvers<Result<object, never>>();
    handler.mockReturnValue(promise);
    const boxStore = new FakeBoxStore();
    const run = startRun({ boxStore, contractRegistryCache, workflow });
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    const signal: AbortSignal = handler.mock.calls[0]?.[1].signal;
    expect(signal.aborted).toBe(false);

    run.stop();

    expect(signal.aborted).toBe(true);
    expect((await run.done).execution.doneStep).toBeNull();
    resolve(ok({}));
    await settle();
    expect(run.phaseList).toEqual(['selecting', 'syncingDb', 'running', 'stopping']);
    expect(boxStore.batchList).toHaveLength(1);
  });

  it('by its observer throwing aborts the handler', async () => {
    handler.mockReturnValue(new Promise(() => {}));
    const run = startRun({
      boxStore: new FakeBoxStore(),
      contractRegistryCache,
      workflow,
      onPhase: (phase) => {
        if (phase === 'running') throw new Error('observer broke');
      },
    });

    await expect(run.done).rejects.toThrow('observer broke');
    await settle();

    expect(handler.mock.calls[0]?.[1].signal.aborted).toBe(true);
  });

  it('while exiting concludes without waiting for the last transaction', async () => {
    const store = pendingStore();
    const run = startRun({
      boxStore: store.boxStore,
      contractRegistryCache,
      workflow,
      execution: { todoStep: null, doneStep: { kind: 'ok', index: 0, outputRecord: {} } },
    });
    await vi.waitFor(() => expect(run.phaseList.at(-1)).toBe('exiting'));

    run.stop();

    expect((await run.done).error).toBeUndefined();
    store.answer(err('disk full'));
    await settle();
    expect(run.phaseList).toEqual(['selecting', 'exiting', 'stopping']);
  });

  it('twice, or after it concluded, stops once', async () => {
    const run = startRun({ boxStore: new FakeBoxStore(), contractRegistryCache, workflow });
    run.stop();
    run.stop();
    await run.done;
    run.stop();

    expect(run.phaseList).toEqual(['selecting', 'stopping']);
  });
});
