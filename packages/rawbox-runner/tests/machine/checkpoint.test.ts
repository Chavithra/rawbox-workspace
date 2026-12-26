import { describe, expect, it } from 'vitest';
import type { BoxStrategy } from '@rawbox/store';

import {
  buildCheckpointBox,
  checkpointLocationFor,
  checkpointStrategyFor,
  parseRunCheckpoint,
  workflowStepsHash,
  type CheckpointPosition,
} from '../../src/machine/checkpoint.js';
import type { ResolvedStep } from '../../src/workflow/step-types.js';

const KV: BoxStrategy = { name: 'lmdb-kv', valueSizeMax: 1024 };

function checkpointBox(position: CheckpointPosition) {
  return buildCheckpointBox({
    runId: 'run-1',
    workflow: 'wf',
    workspace: 'ws',
    target: { strategy: KV, workflowHash: 'hash' },
    position,
    iterationByStepIndex: { '0': 2 },
  });
}

describe('buildCheckpointBox', () => {
  it('stores the checkpoint where checkpointLocationFor looks for it', () => {
    const { location } = checkpointBox({ status: 'pending', nextStepIndex: 3 });

    expect(location).toEqual({
      key: 'rawbox:checkpoint:run-1',
      workflow: 'wf',
      workspace: 'ws',
      strategy: KV,
    });
    expect(location).toEqual(
      checkpointLocationFor({ runId: 'run-1', workflow: 'wf', workspace: 'ws', strategy: KV }),
    );
  });

  it.each<CheckpointPosition>([
    { status: 'pending', nextStepIndex: 3 },
    { status: 'pending', nextStepIndex: 3, pendingFifoInputs: { item: 'first', count: 1 } },
    { status: 'completed' },
  ])('round-trips $status through parseRunCheckpoint', (position) => {
    const { content } = checkpointBox(position);

    expect(parseRunCheckpoint(content)._unsafeUnwrap()).toEqual({
      ...position,
      runId: 'run-1',
      workflowHash: 'hash',
      iterationByStepIndex: { '0': 2 },
      updatedAt: content.updatedAt,
    });
  });
});

describe('parseRunCheckpoint', () => {
  const valid = {
    format: 1,
    runId: 'run-1',
    workflowHash: 'hash',
    nextStepIndex: 3,
    iterationByStepIndex: { '0': 2 },
    seeded: true,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('accepts a checkpoint written before the workflow hash was recorded', () => {
    const { workflowHash: _workflowHash, ...older } = valid;

    expect(parseRunCheckpoint(older)._unsafeUnwrap()).toEqual({
      status: 'pending',
      nextStepIndex: 3,
      runId: 'run-1',
      iterationByStepIndex: { '0': 2 },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it.each([
    {
      name: 'completed: true with nextStepIndex: null',
      change: { completed: true, nextStepIndex: null },
    },
    {
      name: 'legacy nextStepIndex: null (completed omitted)',
      change: { nextStepIndex: null },
    },
  ])('reads $name as completed', ({ change }) => {
    const parsed = parseRunCheckpoint({ ...valid, ...change })._unsafeUnwrap();

    expect(parsed.status).toBe('completed');
    expect(parsed).not.toHaveProperty('nextStepIndex');
  });

  it('reads completed: false as pending', () => {
    expect(parseRunCheckpoint({ ...valid, completed: false })._unsafeUnwrap()).toMatchObject({
      status: 'pending',
      nextStepIndex: 3,
    });
  });

  it.each([undefined, null, 'text', [valid]])('refuses %j, which is not an object', (raw) => {
    expect(parseRunCheckpoint(raw)._unsafeUnwrapErr()).toBe('Checkpoint record is not an object.');
  });

  const badIndex = (got: string) =>
    `Checkpoint record has invalid "nextStepIndex": expected null or a non-negative integer, got ${got}.`;
  const badCount = (got: string) =>
    `Checkpoint record has invalid iteration count for step "0": expected a non-negative integer, got ${got}.`;
  const badRunId = 'Checkpoint record is missing a non-empty string "runId".';

  it.each([
    [{ format: 2 }, 'Unsupported checkpoint format: expected 1, got 2.'],
    [{ runId: 7 }, badRunId],
    [{ runId: ' ' }, badRunId],
    [
      { workflowHash: 7 },
      'Checkpoint record has invalid "workflowHash": expected a string when present.',
    ],
    [{ seeded: false }, 'Checkpoint record is missing "seeded: true".'],
    [{ nextStepIndex: undefined }, badIndex('undefined')],
    [{ nextStepIndex: -1 }, badIndex('-1')],
    [{ nextStepIndex: 1.5 }, badIndex('1.5')],
    [
      { iterationByStepIndex: [] },
      'Checkpoint record has invalid "iterationByStepIndex": expected an object.',
    ],
    [{ iterationByStepIndex: { '0': '2' } }, badCount('2')],
    [{ iterationByStepIndex: { '0': -2 } }, badCount('-2')],
    [
      { completed: 'yes' },
      'Checkpoint record has invalid "completed": expected boolean when present, got yes.',
    ],
    [
      { pendingFifoInputs: 'not-an-object' },
      'Checkpoint record has invalid "pendingFifoInputs": expected an object when present.',
    ],
    [
      { pendingFifoInputs: ['first'] },
      'Checkpoint record has invalid "pendingFifoInputs": expected an object when present.',
    ],
    [
      { completed: true, nextStepIndex: 3 },
      'Checkpoint record is contradictory: "completed" is true but "nextStepIndex" is not null.',
    ],
    [
      { completed: false, nextStepIndex: null },
      'Checkpoint record is contradictory: "completed" is false but "nextStepIndex" is null.',
    ],
    [
      { iterationByStepIndex: { '01': 1 } },
      'Checkpoint record has invalid step index key "01" in "iterationByStepIndex": expected a non-negative integer.',
    ],
    [
      { iterationByStepIndex: { '-1': 1 } },
      'Checkpoint record has invalid step index key "-1" in "iterationByStepIndex": expected a non-negative integer.',
    ],
    [
      { iterationByStepIndex: { foo: 1 } },
      'Checkpoint record has invalid step index key "foo" in "iterationByStepIndex": expected a non-negative integer.',
    ],
    [{ updatedAt: 0 }, 'Checkpoint record is missing string "updatedAt".'],
    [{ updatedAt: '' }, 'Checkpoint record is missing string "updatedAt".'],
    [{ updatedAt: '   ' }, 'Checkpoint record is missing string "updatedAt".'],
    // The first broken field in record order is the one reported.
    [{ updatedAt: 0, nextStepIndex: -1, runId: '' }, badRunId],
  ])('refuses %j', (change, message) => {
    expect(parseRunCheckpoint({ ...valid, ...change })._unsafeUnwrapErr()).toBe(message);
  });
});

describe('checkpointStrategyFor', () => {
  it.each<[BoxStrategy, BoxStrategy]>([
    [KV, { name: 'lmdb-kv', valueSizeMax: 131_072 }],
    [
      { name: 'lmdb-fifo', queueSizeMax: 4, valueSizeMax: 64 },
      { name: 'lmdb-kv', valueSizeMax: 131_072 },
    ],
    [
      { name: 'pg-kv', backend: 'main', valueSizeMax: 64 },
      { name: 'pg-kv', backend: 'main', valueSizeMax: 131_072 },
    ],
    [
      { name: 'pg-fifo', backend: 'main', queueSizeMax: 4, valueSizeMax: 64 },
      { name: 'pg-kv', backend: 'main', valueSizeMax: 131_072 },
    ],
  ])('keeps the checkpoint of a %j workflow on the same store', (primary, expected) => {
    expect(checkpointStrategyFor(primary)).toEqual(expected);
  });
});

describe('workflowStepsHash', () => {
  const step: ResolvedStep = {
    definitionLocation: {
      contractRegistryHash: 'a',
      definitionPath: './op.definition.js',
      contractRegistryPath: '/plugins/registry.js',
    },
    storageLocation: { input: { value: { key: 'v', strategy: KV } }, output: {}, error: {} },
  };
  const hashOf = (...stepList: ResolvedStep[]) =>
    workflowStepsHash({ name: 'wf', pluginPathList: [], stepList });

  it('does not change when a plugin is reinstalled', () => {
    const reinstalled = {
      ...step,
      definitionLocation: {
        ...step.definitionLocation,
        contractRegistryHash: 'b',
        contractRegistryPath: '/elsewhere/registry.js',
      },
    };

    expect(hashOf(reinstalled)).toBe(hashOf(step));
  });

  it('changes with a label, an operation, a storage key, or the order of the steps', () => {
    const labelled = { ...step, label: 'named' };
    const variantList = [
      hashOf(step, labelled),
      hashOf(labelled, step),
      hashOf(labelled),
      hashOf({
        ...step,
        definitionLocation: { ...step.definitionLocation, definitionPath: './other.js' },
      }),
      hashOf({ ...step, storageLocation: { ...step.storageLocation, input: {} } }),
    ];

    expect(new Set([hashOf(step), ...variantList]).size).toBe(variantList.length + 1);
  });
});
