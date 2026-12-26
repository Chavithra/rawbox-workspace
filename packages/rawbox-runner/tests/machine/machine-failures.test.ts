import { describe, expect, it } from 'vitest';
import { err } from 'neverthrow';
import { ContractRegistryCache } from '@rawbox/plugin/core';

import type { MachineContext } from '../../src/machine/machine-types.js';
import { FakeBoxStore } from './fake-box-store.js';
import { startRun } from './start-run.js';

// How a failing actor ends the machine. An `err` result and a rejection take
// different paths, and both must land on `context.error`.

const LOCATION = {
  contractRegistryHash: 'a'.repeat(64),
  definitionPath: './op.definition.js',
  contractRegistryPath: '/plugins/registry.js',
};

async function runMachine(
  boxStore: FakeBoxStore,
  { hasSteps = true }: { hasSteps?: boolean } = {},
): Promise<{ phaseList: string[]; error: MachineContext['error'] }> {
  const workflow = {
    name: 'wf',
    pluginPathList: [],
    stepList: hasSteps
      ? [
          {
            definitionLocation: LOCATION,
            storageLocation: { input: {}, output: {}, error: {} },
            label: 'only',
          },
        ]
      : [],
  };
  const { phaseList, done } = startRun({
    boxStore,
    contractRegistryCache: new ContractRegistryCache(),
    workflow,
  });
  const { error } = await done;
  return { phaseList, error };
}

describe('a machine whose actor fails', () => {
  it('stops at once when no first step can be selected', async () => {
    const boxStore = new FakeBoxStore();

    const { phaseList, error } = await runMachine(boxStore, { hasSteps: false });

    expect(phaseList).toEqual(['selecting', 'stopping']);
    expect(error?.message).toBe("Array stepList shouldn't be empty.");
    expect(boxStore.batchList).toEqual([]);
  });

  it('exits without a completed checkpoint when a step cannot be run', async () => {
    const boxStore = new FakeBoxStore();

    const { phaseList, error } = await runMachine(boxStore);

    expect(phaseList).toEqual(['selecting', 'syncingDb', 'running', 'exiting', 'stopping']);
    expect(error?.message).toContain(`Registry with hash "${LOCATION.contractRegistryHash}"`);
    // The one write is the pending checkpoint, before the step.
    expect(boxStore.batchList).toHaveLength(1);
    expect(boxStore.batchList[0]?.puts?.[0]?.content).toMatchObject({ nextStepIndex: 0 });
  });

  it('keeps the message of a store that answered with an error', async () => {
    const { phaseList, error } = await runMachine(new FakeBoxStore(async () => err('disk full')));

    expect(phaseList).toEqual(['selecting', 'syncingDb', 'stopping']);
    expect(error).toEqual({ message: 'disk full', stack: expect.stringContaining('disk full') });
  });

  it.each([
    {
      thrown: new Error('store exploded'),
      expected: { message: 'store exploded', stack: expect.stringContaining('store exploded') },
    },
    { thrown: 'a bare string', expected: { message: 'a bare string' } },
  ])('keeps what a store threw: $thrown', async ({ thrown, expected }) => {
    const { phaseList, error } = await runMachine(
      new FakeBoxStore(async () => {
        throw thrown;
      }),
    );

    expect(phaseList).toEqual(['selecting', 'syncingDb', 'stopping']);
    expect(error).toEqual(expected);
  });

  it('does not flush doneStep outputs when step 1 syncDbFunc fails', async () => {
    const kv = { name: 'lmdb-kv', valueSizeMax: 1024 } as const;
    const registryCache = new ContractRegistryCache();
    const contractRegistryHash = registryCache.addContractRegistry({
      contractRecord: {
        [LOCATION.definitionPath]: {
          type: 'operation',
          description: 'step 0',
          inputSchema: {},
          outputSchema: {},
          errorSchema: {},
          version: '1.0.0',
        },
      },
    } as never);
    const stepLocation = { ...LOCATION, contractRegistryHash };
    const workflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: stepLocation,
          storageLocation: {
            input: {},
            output: { out: { key: 'out', strategy: kv } },
            error: {},
          },
          label: 'step-0',
        },
        {
          definitionLocation: stepLocation,
          storageLocation: { input: {}, output: {}, error: {} },
          label: 'step-1',
        },
      ],
    };
    const boxStore = new FakeBoxStore(async () => err('queue empty'));
    const { phaseList, done } = startRun({
      boxStore,
      contractRegistryCache: registryCache,
      workflow,
      execution: {
        todoStep: { index: 1 },
        doneStep: { kind: 'ok', index: 0, outputRecord: { out: 'produced' } },
      },
    });
    const context = await done;

    expect(phaseList).toEqual(['selecting', 'syncingDb', 'stopping']);
    expect(context.error?.message).toBe('queue empty');
    // Only syncDbFunc's failed attempt ran; exitFunc never flushed `out`.
    expect(boxStore.batchList).toHaveLength(1);
    expect(boxStore.batchList[0]?.puts?.map((box) => box.location.key)).toEqual([
      'out',
      'rawbox:checkpoint:run-1',
    ]);
  });
});
