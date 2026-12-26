import type { Result } from 'neverthrow';

import type { BoxStore } from '@rawbox/store';
import type { ContractRegistryCache } from '@rawbox/plugin/core';
import type { CheckpointTarget } from './checkpoint.js';

import { getErrorMessage } from '../utils/error.js';
import type { StepHandlerContextHandle } from '../events/producer.js';
import type {
  DoneStep,
  MachineContext,
  MachineExecution,
  MachineParams,
  WorkflowPhase,
  WorkflowRunSnapshot,
} from './machine-types.js';

import { exitFunc } from './actors/exit-actor.js';
import { selectFunc } from './actors/select-actor.js';
import { syncDbFunc } from './actors/sync-db-actor.js';
import { runFunc } from './actors/run-actor.js';

export interface WorkflowRunOptions {
  /**
   * Optional factory invoked right before each step's handler runs to create a
   * step-scoped, revocable `HandlerContext`.
   */
  createStepHandlerContext?:
    | ((signal?: AbortSignal) => StepHandlerContextHandle)
    | undefined;
  /**
   * Where crash-resume checkpoints go on the workflow's primary store
   * (`lmdb-kv` or `pg-kv`), and the workflow hash they record.
   */
  checkpoint: CheckpointTarget;
  /** External cancellation signal wired through to each step's handler context. */
  signal?: AbortSignal | undefined;
  /** Called synchronously on every phase change, once that phase's work has started. */
  onTransition?: ((snapshot: WorkflowRunSnapshot) => void) | undefined;
}

export interface WorkflowRunInput {
  params: MachineParams;
  /** Where to begin: a fresh run has neither step, a resumed one has its `todoStep`. */
  execution: MachineExecution;
}

type RunFailure = NonNullable<MachineContext['error']>;

type Settled<T> = { ok: true; value: T } | { ok: false; failure: RunFailure };

/**
 * Every field is copied **structurally** — by reading it, never through
 * `instanceof` — because the error may have been minted by a *different copy* of
 * this package in the dependency tree, where the same class has a different
 * identity. `timeoutMs` is what a `StepTimeoutError` carries; losing it would
 * silently downgrade a timeout to an ordinary failure in the event stream.
 */
function failureOf(error: Error & { timeoutMs?: unknown }): RunFailure {
  return {
    message: error.message || String(error),
    ...(error.stack ? { stack: error.stack } : {}),
    ...(typeof error.timeoutMs === 'number' ? { timeoutMs: error.timeoutMs } : {}),
  };
}

/** A rejection is never a timeout: `runFunc` reports an expired bound as an `err`. */
function failureOfRejection(error: unknown): RunFailure {
  const stack = error instanceof Error ? error.stack : undefined;
  return { message: getErrorMessage(error), ...(stack ? { stack } : {}) };
}

/** Brings an `err` and a rejection to one shape, readable only after checking `ok`. */
async function settle<T>(work: Promise<Result<T, Error>>): Promise<Settled<T>> {
  try {
    const result = await work;
    return result.isErr()
      ? { ok: false, failure: failureOf(result.error) }
      : { ok: true, value: result.value };
  } catch (error) {
    return { ok: false, failure: failureOfRejection(error) };
  }
}

function countIteration(
  countByStepIndex: Record<string, number> = {},
  { index }: DoneStep,
): Record<string, number> {
  const stepKey = String(index);
  return { ...countByStepIndex, [stepKey]: (countByStepIndex[stepKey] ?? 0) + 1 };
}

/**
 * One execution of a workflow.
 *
 * ```text
 * selecting ─► syncingDb ─► running ─┐
 *   ▲  │           │          │      │ next step
 *   └──┼───────────┼──────────┼──────┘
 *      │ no step   │ error    │ error
 *      ▼           ▼          ▼
 *   exiting ─► stopping    exiting ─► stopping
 * ```
 *
 * A selection error also goes straight to `stopping`, and so does {@link stop},
 * from any phase.
 */
export class WorkflowRun {
  private readonly controller = new AbortController();
  private readonly conclusion = Promise.withResolvers<MachineContext>();
  private snapshot: WorkflowRunSnapshot;
  private isStarted = false;

  constructor(
    private readonly boxStore: BoxStore,
    private readonly contractRegistryCache: ContractRegistryCache,
    private readonly options: WorkflowRunOptions,
    { params, execution }: WorkflowRunInput,
  ) {
    this.snapshot = {
      phase: 'selecting',
      context: { params, execution: { iterationByStepIndex: {}, ...execution } },
    };
  }

  /**
   * Runs the workflow, once. Resolves with the final context, whose `error` says
   * whether the run failed, at the end or as soon as {@link stop} is called.
   * Rejects only when `onTransition` throws.
   */
  start(): Promise<MachineContext> {
    if (!this.isStarted && !this.isStopped()) {
      this.isStarted = true;
      this.runSteps().catch((error: unknown) => {
        this.controller.abort();
        this.conclusion.reject(error);
      });
    }
    return this.conclusion.promise;
  }

  /** Aborts the work in flight and concludes the run, both before returning. */
  stop(): void {
    if (this.isStopped()) {
      return;
    }
    this.controller.abort();
    this.conclude();
  }

  private isStopped(): boolean {
    return this.snapshot.phase === 'stopping';
  }

  private enter(phase: WorkflowPhase, change: Partial<MachineContext>): void {
    this.snapshot = { phase, context: { ...this.snapshot.context, ...change } };
  }

  private conclude(error?: RunFailure): void {
    this.enter('stopping', error ? { error } : {});
    try {
      this.options.onTransition?.(this.snapshot);
      this.conclusion.resolve(this.snapshot.context);
    } catch (observerError) {
      this.conclusion.reject(observerError);
    }
  }

  /**
   * Enters `phase`, starts its work, then reports the phase.
   *
   * **The one place that waits for a phase, and so the one place that enforces
   * the stop.** Once the run is stopped this never settles: its caller is left
   * suspended, and nothing after the `await` can run. Awaiting a phase's work
   * anywhere else would let a stopped run carry on.
   */
  private async perform<T>(
    phase: WorkflowPhase,
    change: Partial<MachineContext>,
    startWork: () => Promise<Result<T, Error>>,
  ): Promise<Settled<T>> {
    this.enter(phase, change);
    const work = settle(startWork());
    this.options.onTransition?.(this.snapshot);
    const settled = await work;
    return this.isStopped() ? new Promise<never>(() => {}) : settled;
  }

  private async runSteps(): Promise<void> {
    const { boxStore, contractRegistryCache } = this;
    const { checkpoint, createStepHandlerContext, signal } = this.options;
    const { params, execution: initialExecution } = this.snapshot.context;
    const { workflow, workspace, runId } = params;
    let execution = initialExecution;

    for (;;) {
      const selected = await this.perform('selecting', { execution }, () =>
        selectFunc({ input: { contractRegistryCache, workflow, execution } }),
      );
      if (!selected.ok) {
        return this.conclude(selected.failure);
      }
      const { todoStep } = selected.value;
      if (!todoStep) {
        return this.exit();
      }

      execution = { ...execution, todoStep };
      const synced = await this.perform('syncingDb', { execution }, () =>
        syncDbFunc({ input: { boxStore, workflow, workspace, runId, checkpoint, execution } }),
      );
      if (!synced.ok) {
        return this.conclude(synced.failure);
      }

      execution = { ...execution, ...synced.value };
      const ran = await this.perform('running', { execution }, () =>
        runFunc({
          input: { contractRegistryCache, workflow, execution, createStepHandlerContext, signal },
          signal: this.controller.signal,
        }),
      );
      if (!ran.ok) {
        return this.exit(ran.failure);
      }

      const { doneStep } = ran.value;
      const iterationByStepIndex = countIteration(execution.iterationByStepIndex, doneStep);
      execution = { ...execution, doneStep, iterationByStepIndex };
    }
  }

  /** Writes the last step's outputs, unless the run is ending on a step's `error`. */
  private async exit(error?: RunFailure): Promise<void> {
    const { boxStore } = this;
    const { checkpoint } = this.options;
    const { params, execution } = this.snapshot.context;
    const { workflow, workspace, runId } = params;
    const hasError = error !== undefined;

    const exited = await this.perform('exiting', hasError ? { error } : {}, () =>
      exitFunc({
        input: { boxStore, workflow, workspace, runId, checkpoint, execution, hasError },
      }),
    );
    this.conclude(exited.ok ? undefined : exited.failure);
  }
}
