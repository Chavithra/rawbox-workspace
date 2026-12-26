import { describe, expect, it } from 'vitest';
import {
  ContractRegistryCache,
  type Contract,
  type ContractRegistry,
} from '@rawbox/plugin/core';

import { loadContract, selectFunc } from '../../../src/machine/actors/select-actor.js';
import type { DoneStep } from '../../../src/machine/machine-types.js';
import type { ResolvedStep } from '../../../src/workflow/step-types.js';

const REGISTRY_HASH = 'a'.repeat(64);
const OPERATION = './op.definition.js';
const CONTROL_FLOW = './branch.definition.js';

const registry: ContractRegistry<Contract> = {
  contractRegistryPath: '/plugins/contract-registry.js',
  rawboxPluginVersion: '1.0.0',
  contractRecord: {
    [OPERATION]: { type: 'operation' },
    [CONTROL_FLOW]: { type: 'control-flow' },
  },
};
const cache = new ContractRegistryCache(new Map([[REGISTRY_HASH, registry]]));

function step(definitionPath: string, label?: string): ResolvedStep {
  return {
    definitionLocation: {
      contractRegistryHash: REGISTRY_HASH,
      definitionPath,
      contractRegistryPath: '/plugins/contract-registry.js',
    },
    storageLocation: { input: {}, output: {}, error: {} },
    ...(label === undefined ? {} : { label }),
  };
}

/** Three steps; index 1 is the control-flow one. */
const STEP_LIST = [step(OPERATION, 'first'), step(CONTROL_FLOW, 'fork'), step(OPERATION, 'last')];

/** What the actor selects after `doneStep`: an index, `null` for "exit", or the error message. */
async function select(
  doneStep: DoneStep | null,
  options: { stepList?: ResolvedStep[]; startIndex?: number } = {},
): Promise<number | null | string> {
  const result = await selectFunc({
    input: {
      contractRegistryCache: cache,
      workflow: { name: 'wf', pluginPathList: [], stepList: options.stepList ?? STEP_LIST },
      execution: {
        doneStep,
        todoStep: options.startIndex === undefined ? null : { index: options.startIndex },
      },
    },
  });
  return result.match(
    ({ todoStep }) => todoStep?.index ?? null,
    (error) => error.message,
  );
}

function forked(outputRecord: Record<string, unknown>): DoneStep {
  return { kind: 'ok', index: 1, outputRecord };
}

describe('loadContract', () => {
  it('reports a registry hash missing from the cache as not loaded', async () => {
    const result = await loadContract(
      step(OPERATION).definitionLocation,
      new ContractRegistryCache(),
    );

    expect(result._unsafeUnwrapErr()).toBe(
      `Registry with hash "${REGISTRY_HASH}" is not loaded in the cache.`,
    );
  });

  it('reports a definition path the registry does not declare', async () => {
    const result = await loadContract(step('./gone.definition.js').definitionLocation, cache);

    expect(result._unsafeUnwrapErr()).toBe(
      'Contract not found in registry: ./gone.definition.js',
    );
  });
});

describe('selectFunc with no finished step', () => {
  it('starts at step 0, or where the run was told to start', async () => {
    expect(await select(null)).toBe(0);
    expect(await select(null, { startIndex: 2 })).toBe(2);
  });

  it.each([-1, 3, 1.5])('refuses to start at index %s', async (startIndex) => {
    expect(await select(null, { startIndex })).toBe(
      `Step at index ${startIndex} not found in stepList`,
    );
  });

  it('refuses an empty workflow', async () => {
    expect(await select(null, { stepList: [] })).toBe("Array stepList shouldn't be empty.");
  });
});

describe('selectFunc after an operation', () => {
  it('goes on to the next step, whether the operation succeeded or failed', async () => {
    expect(await select({ kind: 'ok', index: 0, outputRecord: {} })).toBe(1);
    expect(await select({ kind: 'error', index: 0, errorRecord: {} })).toBe(1);
  });

  it('exits after the last one', async () => {
    expect(await select({ kind: 'ok', index: 2, outputRecord: {} })).toBeNull();
  });

  it('reports a finished step that is not in the list', async () => {
    expect(await select({ kind: 'ok', index: 9, outputRecord: {} })).toBe(
      'Step at index 9 not found in stepList',
    );
  });
});

describe('selectFunc after a control-flow step', () => {
  it.each([
    { label: '__START__', target: 0 },
    { label: '__END__', target: 2 },
    { label: '__EXIT__', target: null },
    { label: 'fork', target: 1 },
    { label: 'last', target: 2 },
  ])('follows $label to $target', async ({ label, target }) => {
    expect(await select(forked({ label }))).toBe(target);
  });

  it('reports a label no step carries', async () => {
    expect(await select(forked({ label: 'nowhere' }))).toBe(
      'No step found with label: "nowhere"',
    );
  });

  it('fails the run with the reason __FAIL__ gave', async () => {
    expect(await select(forked({ label: '__FAIL__', reason: 'out of stock' }))).toBe(
      'out of stock',
    );
  });

  it.each([{ label: '__FAIL__' }, { label: '__FAIL__', reason: '' }])(
    'names the step when __FAIL__ gave no reason: %j',
    async (outputRecord) => {
      expect(await select(forked(outputRecord))).toBe(
        'Step 1 "fork" ended the run as a failure (__FAIL__ with no reason given).',
      );
      expect(
        await select(forked(outputRecord), { stepList: [step(OPERATION), step(CONTROL_FLOW)] }),
      ).toBe('Step 1 ended the run as a failure (__FAIL__ with no reason given).');
    },
  );

  it('reports the declared error of a step that has no label to follow', async () => {
    const failed: DoneStep = { kind: 'error', index: 1, errorRecord: { message: 'bad condition' } };

    expect(await select(failed)).toBe(
      'Step 1 "fork" (control-flow) returned an error, so there is no label to follow: bad condition',
    );
    expect(await select(failed, { stepList: [step(OPERATION), step(CONTROL_FLOW)] })).toBe(
      'Step 1 (control-flow) returned an error, so there is no label to follow: bad condition',
    );
  });
});
