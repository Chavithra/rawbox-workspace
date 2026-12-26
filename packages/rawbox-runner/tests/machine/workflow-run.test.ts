import { describe, expect, it } from 'vitest';
import { ContractRegistryCache } from '@rawbox/plugin/core';

import { WorkflowRun, type WorkflowRunOptions } from '../../src/index.js';
import { FakeBoxStore } from './fake-box-store.js';

// What an embedder driving a `WorkflowRun` by hand can rely on.

/** A run with nothing left to do: it selects, writes its last checkpoint, and concludes. */
function finishedRun(onTransition?: WorkflowRunOptions['onTransition']) {
  const boxStore = new FakeBoxStore();
  const contractRegistryCache = new ContractRegistryCache();
  const contractRegistryHash = contractRegistryCache.addContractRegistry({
    contractRecord: {
      './op.definition.js': {
        type: 'operation',
        description: 'Test operation',
        inputSchema: {},
        outputSchema: {},
        errorSchema: {},
        version: '1.0.0',
      },
    },
  } as never);
  const run = new WorkflowRun(
    boxStore,
    contractRegistryCache,
    {
      checkpoint: { strategy: { name: 'lmdb-kv', valueSizeMax: 1024 }, workflowHash: 'hash' },
      onTransition,
    },
    {
      params: {
        runId: 'run-1',
        workspace: 'ws',
        workflow: {
          name: 'wf',
          pluginPathList: [],
          stepList: [
            {
              definitionLocation: {
                contractRegistryHash,
                definitionPath: './op.definition.js',
                contractRegistryPath: '/plugins/registry.js',
              },
              storageLocation: { input: {}, output: {}, error: {} },
              label: 'only',
            },
          ],
        },
      },
      execution: { todoStep: null, doneStep: { kind: 'ok', index: 0, outputRecord: {} } },
    },
  );
  return { run, boxStore };
}

describe('WorkflowRun', () => {
  it('runs once, however often it is started', async () => {
    const { run, boxStore } = finishedRun();

    const contextList = await Promise.all([run.start(), run.start()]);

    expect(contextList[0]).toBe(contextList[1]);
    expect(boxStore.batchList).toHaveLength(1);
  });

  it('does no work when it was stopped before it started', async () => {
    const phaseList: string[] = [];
    const { run, boxStore } = finishedRun(({ phase }) => phaseList.push(phase));

    run.stop();
    await run.start();

    expect(phaseList).toEqual(['stopping']);
    expect(boxStore.batchList).toEqual([]);
  });

  it.each(['selecting', 'exiting', 'stopping'])(
    'rejects rather than hangs when its observer throws on %s',
    async (failingPhase) => {
      const { run } = finishedRun(({ phase }) => {
        if (phase === failingPhase) throw new Error('observer broke');
      });

      await expect(run.start()).rejects.toThrow('observer broke');
    },
  );

  it('rejects rather than hangs when its observer throws on a stop', async () => {
    const { run } = finishedRun(({ phase }) => {
      if (phase === 'stopping') throw new Error('observer broke');
    });
    const done = run.start();

    run.stop();

    await expect(done).rejects.toThrow('observer broke');
  });
});
