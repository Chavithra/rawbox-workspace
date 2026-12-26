/**
 * Crash-resume checkpointing for workflow runs.
 *
 * Each run stores a single reserved KV entry under
 * `rawbox:checkpoint:<runId>` inside the workflow's own primary store
 * (`lmdb-kv` or `pg-kv`). Because user-authored keys match
 * `/^[A-Za-z0-9_.-]+$/` and can never contain `:`, this namespace is
 * collision-free, and both `inspectStatic` and `BoxObserverPg.listKeys` filter
 * out `rawbox:`-prefixed keys so checkpoints never leak into `store list`.
 *
 * The checkpoint is written atomically inside the SAME `boxStore.transact()`
 * call as:
 *   - initial `seedData` writes (pending at step 0),
 *   - every `syncDbFunc` step transition (pending at `todoStep.index`),
 *   - normal completion in `exitFunc` (completed).
 */

import { createHash } from 'node:crypto';
import { ok, err, Result } from 'neverthrow';
import type { Box, BoxLocation, BoxStrategy } from '@rawbox/store';
import type { ResolvedWorkflow } from '../workflow/workflow-types.js';
import { isPlainObject } from '../utils/guards.js';

export const CHECKPOINT_FORMAT = 1;
const CHECKPOINT_VALUE_SIZE_MAX = 131_072;
const RUN_CHECKPOINT_KEY_PREFIX = 'rawbox:checkpoint:';

/** Where a run stands: still to execute `nextStepIndex`, or finished. */
export type CheckpointPosition =
  | {
      readonly status: 'pending';
      readonly nextStepIndex: number;
      readonly pendingFifoInputs?: Readonly<Record<string, unknown>>;
    }
  | { readonly status: 'completed' };

/** A checkpoint as parsed: one {@link CheckpointPosition}, never both or neither. */
export type RunCheckpoint = CheckpointPosition & {
  readonly runId: string;
  /**
   * {@link workflowStepsHash} of the workflow that wrote this checkpoint.
   * Absent only in checkpoints written before it was recorded.
   */
  readonly workflowHash?: string;
  readonly iterationByStepIndex: Readonly<Record<string, number>>;
  readonly updatedAt: string;
};

/** The record as stored; its shape is kept so existing checkpoints still parse. */
interface StoredRunCheckpoint {
  readonly format: typeof CHECKPOINT_FORMAT;
  readonly runId: string;
  readonly workflowHash?: string;
  readonly nextStepIndex: number | null;
  readonly iterationByStepIndex: Readonly<Record<string, number>>;
  readonly pendingFifoInputs?: Readonly<Record<string, unknown>>;
  readonly seeded: true;
  readonly completed?: boolean;
  readonly updatedAt: string;
}

export function checkpointKeyFor(runId: string): string {
  return `${RUN_CHECKPOINT_KEY_PREFIX}${runId}`;
}

/**
 * Derives the KV strategy used to persist checkpoints on the same physical
 * store as `primaryStrategy`. FIFO-only workflows still persist checkpoints
 * as KV records (`lmdb-kv` or `pg-kv` on the same backend).
 */
export function checkpointStrategyFor(primaryStrategy: BoxStrategy): BoxStrategy {
  if (primaryStrategy.name === 'pg-kv' || primaryStrategy.name === 'pg-fifo') {
    return {
      name: 'pg-kv',
      backend: primaryStrategy.backend,
      valueSizeMax: CHECKPOINT_VALUE_SIZE_MAX,
    };
  }
  return {
    name: 'lmdb-kv',
    valueSizeMax: CHECKPOINT_VALUE_SIZE_MAX,
  };
}

/**
 * Identifies what a checkpoint's step indices point at: each step's label,
 * operation and storage locations, in order. A resumed run whose workflow
 * hashes differently would continue at an index that now names another step.
 * The plugin's registry hash is left out so a reinstall does not block resume.
 */
export function workflowStepsHash(workflow: ResolvedWorkflow): string {
  const stepShapeList = workflow.stepList.map((step) => ({
    label: step.label ?? null,
    definitionPath: step.definitionLocation.definitionPath,
    storageLocation: step.storageLocation,
  }));
  return createHash('sha256').update(JSON.stringify(stepShapeList)).digest('hex');
}

/** Where a run's checkpoint lives and which workflow it describes. */
export interface CheckpointTarget {
  readonly strategy: BoxStrategy;
  readonly workflowHash: string;
}

export function checkpointLocationFor(params: {
  runId: string;
  workflow: string;
  workspace: string;
  strategy: BoxStrategy;
}): BoxLocation {
  return {
    key: checkpointKeyFor(params.runId),
    workflow: params.workflow,
    workspace: params.workspace,
    strategy: params.strategy,
  };
}

export function buildCheckpointBox(params: {
  runId: string;
  workflow: string;
  workspace: string;
  target: CheckpointTarget;
  position: CheckpointPosition;
  iterationByStepIndex: Readonly<Record<string, number>>;
}): Box<StoredRunCheckpoint> {
  const pendingFifoInputs =
    params.position.status === 'pending' ? params.position.pendingFifoInputs : undefined;
  const hasPendingFifoInputs =
    pendingFifoInputs !== undefined && Object.keys(pendingFifoInputs).length > 0;
  const checkpoint: StoredRunCheckpoint = {
    format: CHECKPOINT_FORMAT,
    runId: params.runId,
    workflowHash: params.target.workflowHash,
    nextStepIndex: params.position.status === 'pending' ? params.position.nextStepIndex : null,
    iterationByStepIndex: { ...params.iterationByStepIndex },
    ...(hasPendingFifoInputs ? { pendingFifoInputs: { ...pendingFifoInputs } } : {}),
    seeded: true,
    ...(params.position.status === 'completed' ? { completed: true } : {}),
    updatedAt: new Date().toISOString(),
  };

  return {
    content: checkpoint,
    location: checkpointLocationFor({
      runId: params.runId,
      workflow: params.workflow,
      workspace: params.workspace,
      strategy: params.target.strategy,
    }),
  };
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseIdentity(
  raw: Record<string, unknown>,
): Result<Pick<RunCheckpoint, 'runId' | 'workflowHash'>, string> {
  const { runId, workflowHash, seeded } = raw;
  if (typeof runId !== 'string' || runId.trim() === '') {
    return err('Checkpoint record is missing a non-empty string "runId".');
  }
  if (workflowHash !== undefined && typeof workflowHash !== 'string') {
    return err('Checkpoint record has invalid "workflowHash": expected a string when present.');
  }
  if (seeded !== true) {
    return err('Checkpoint record is missing "seeded: true".');
  }
  return ok({ runId, ...(workflowHash === undefined ? {} : { workflowHash }) });
}

function parseNextStepIndex(value: unknown): Result<number | null, string> {
  return value === null || isNonNegativeInteger(value)
    ? ok(value)
    : err(
        `Checkpoint record has invalid "nextStepIndex": expected null or a non-negative integer, got ${String(value)}.`,
      );
}

const STEP_INDEX_KEY_PATTERN = /^(0|[1-9][0-9]*)$/;

function parseIterationCounts(value: unknown): Result<Record<string, number>, string> {
  if (!isPlainObject(value)) {
    return err('Checkpoint record has invalid "iterationByStepIndex": expected an object.');
  }
  const iterationByStepIndex: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (!STEP_INDEX_KEY_PATTERN.test(key)) {
      return err(
        `Checkpoint record has invalid step index key "${key}" in "iterationByStepIndex": expected a non-negative integer.`,
      );
    }
    if (!isNonNegativeInteger(count)) {
      return err(
        `Checkpoint record has invalid iteration count for step "${key}": expected a non-negative integer, got ${String(count)}.`,
      );
    }
    iterationByStepIndex[key] = count;
  }
  return ok(iterationByStepIndex);
}

function parsePendingFifoInputs(
  value: unknown,
): Result<Readonly<Record<string, unknown>> | undefined, string> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (!isPlainObject(value)) {
    return err(
      'Checkpoint record has invalid "pendingFifoInputs": expected an object when present.',
    );
  }
  return ok(Object.keys(value).length > 0 ? { ...value } : undefined);
}

function parseCompleted(value: unknown): Result<boolean | undefined, string> {
  return value === undefined || typeof value === 'boolean'
    ? ok(value)
    : err(
        `Checkpoint record has invalid "completed": expected boolean when present, got ${String(value)}.`,
      );
}

function parseUpdatedAt(value: unknown): Result<string, string> {
  return typeof value === 'string' && value.trim() !== ''
    ? ok(value)
    : err('Checkpoint record is missing string "updatedAt".');
}

function parsePosition(
  completed: boolean | undefined,
  nextStepIndex: number | null,
  pendingFifoInputs: Readonly<Record<string, unknown>> | undefined,
): Result<CheckpointPosition, string> {
  if (completed === true && nextStepIndex !== null) {
    return err(
      'Checkpoint record is contradictory: "completed" is true but "nextStepIndex" is not null.',
    );
  }
  if (completed === false && nextStepIndex === null) {
    return err(
      'Checkpoint record is contradictory: "completed" is false but "nextStepIndex" is null.',
    );
  }
  if (completed === true || nextStepIndex === null) {
    return ok({ status: 'completed' });
  }
  return ok({
    status: 'pending',
    nextStepIndex,
    ...(pendingFifoInputs !== undefined ? { pendingFifoInputs } : {}),
  });
}

/** Reads a stored record, reporting the first broken field in record order. */
export function parseRunCheckpoint(raw: unknown): Result<RunCheckpoint, string> {
  if (!isPlainObject(raw)) {
    return err('Checkpoint record is not an object.');
  }
  if (raw['format'] !== CHECKPOINT_FORMAT) {
    return err(
      `Unsupported checkpoint format: expected ${CHECKPOINT_FORMAT}, got ${String(raw['format'])}.`,
    );
  }

  return Result.combine([
    parseIdentity(raw),
    parseNextStepIndex(raw['nextStepIndex']),
    parseIterationCounts(raw['iterationByStepIndex']),
    parsePendingFifoInputs(raw['pendingFifoInputs']),
    parseCompleted(raw['completed']),
    parseUpdatedAt(raw['updatedAt']),
  ]).andThen(
    ([identity, nextStepIndex, iterationByStepIndex, pendingFifoInputs, completed, updatedAt]) =>
      parsePosition(completed, nextStepIndex, pendingFifoInputs).map((position) => ({
        ...position,
        ...identity,
        iterationByStepIndex,
        updatedAt,
      })),
  );
}
