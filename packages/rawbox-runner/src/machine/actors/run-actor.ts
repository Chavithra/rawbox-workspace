/**
 * The step actor: load the step's definition, hand the input record and an
 * abortable `HandlerContext` to its validated handler, report what came back —
 * cancelling the attempt's `AbortSignal` on `timeoutMs` expiry or when the run is stopped, and
 * retrying transient failures according to `step.retry`.
 */

import { ok, err, type Result } from 'neverthrow';
import {
  loadDefinition,
  type ContractRegistryCache,
  type LoadedControlFlowDefinition,
  type LoadedOperationDefinition,
} from '@rawbox/plugin/core';

import type { StepHandlerContextHandle } from '../../events/producer.js';
import type { DoneStep, MachineExecution } from '../machine-types.js';
import type { ResolvedStep } from '../../workflow/step-types.js';
import type { ResolvedWorkflow } from '../../workflow/workflow-types.js';
import { quotedLabel } from '../quoted-label.js';
import { TIMED_OUT, startDeadline } from './deadline.js';

// ---------------------------------------------------------------------------
// The bound
// ---------------------------------------------------------------------------

/**
 * The failure a bounded step reports when its bound expired.
 */
export class StepTimeoutError extends Error {
  /** The bound that expired, in milliseconds — the step's effective `timeoutMs`. */
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number) {
    super(message);
    this.name = 'StepTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * The one sentence a human reads for a timeout — in the terminal, in
 * `run.end.error.message`, and in the `step.end` error record.
 */
function describeTimeout(
  stepIndex: number,
  label: string | undefined,
  timeoutMs: number,
): string {
  return (
    `Step ${stepIndex}${quotedLabel(label)} timed out after ${timeoutMs} ms ` +
    `(the handler did not return).`
  );
}

// ---------------------------------------------------------------------------
// One attempt, and what it can come to
// ---------------------------------------------------------------------------

type AttemptOutcome =
  /** The handler answered, with outputs or with an error its contract declares. */
  | { readonly kind: 'done'; readonly doneStep: DoneStep }
  | { readonly kind: 'handler-threw'; readonly error: Error }
  | {
      readonly kind: 'timed-out';
      readonly during: 'load' | 'handler';
      readonly error: StepTimeoutError;
    }
  /** The handler was given, or returned, a value its contract does not admit. */
  | { readonly kind: 'contract-violation'; readonly error: Error }
  | { readonly kind: 'load-failed'; readonly error: Error }
  | { readonly kind: 'aborted'; readonly error: Error };

/** The step being executed, and everything its attempts share. */
interface StepExecution {
  readonly step: ResolvedStep;
  readonly stepIndex: number;
  readonly handlerInput: Record<string, unknown>;
  readonly contractRegistryCache: ContractRegistryCache;
  readonly createStepHandlerContext:
    | ((signal?: AbortSignal) => StepHandlerContextHandle)
    | undefined;
  /** The machine's own signal and the run's: either one stops the step. */
  readonly parentSignals: readonly AbortSignal[];
}

/**
 * The prefixes `validatedHandler` gives a contract violation. `@rawbox/plugin`
 * returns a plain `Error` for these as for a throwing handler, so its message is
 * the only thing that tells the two apart; {@link outcomeOfHandler} is the only
 * reader.
 */
const CONTRACT_VIOLATION_PREFIX_LIST = [
  'Input validation error:',
  'Output validation error:',
  'Handler Result.Error:',
] as const;

type HandlerResult = Awaited<
  ReturnType<(LoadedOperationDefinition | LoadedControlFlowDefinition)['validatedHandler']>
>;

/** Classifies what `validatedHandler` returned. */
function outcomeOfHandler(
  stepIndex: number,
  result: HandlerResult,
): AttemptOutcome {
  if (result.isErr()) {
    const error = result.error instanceof Error ? result.error : new Error(String(result.error));
    const isContractViolation = CONTRACT_VIOLATION_PREFIX_LIST.some((prefix) =>
      error.message.startsWith(prefix),
    );
    return { kind: isContractViolation ? 'contract-violation' : 'handler-threw', error };
  }

  const logicResult = result.value;
  return {
    kind: 'done',
    doneStep: logicResult.isErr()
      ? { kind: 'error', index: stepIndex, errorRecord: logicResult.error }
      : { kind: 'ok', index: stepIndex, outputRecord: logicResult.value },
  };
}

function isAnyAborted(signals: readonly AbortSignal[]): boolean {
  return signals.some((signal) => signal.aborted);
}

function abortedOutcome(): AttemptOutcome {
  return { kind: 'aborted', error: new Error('Step aborted') };
}

/**
 * Isolates each attempt's handler input so a failing or timed-out attempt that
 * mutates nested objects or arrays cannot corrupt subsequent retry attempts.
 */
function cloneAttemptInput(input: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(input);
  } catch {
    return { ...input };
  }
}

interface AttemptScope {
  readonly controller: AbortController;
  readonly deadline: ReturnType<typeof startDeadline>;
  readonly timeoutError: () => StepTimeoutError;
  readonly setStepContext: (handle: StepHandlerContextHandle | undefined) => void;
  readonly emitRunEvent: StepHandlerContextHandle['context']['emitRunEvent'];
  readonly dispose: () => void;
}

function startAttemptScope({ step, stepIndex, parentSignals }: StepExecution): AttemptScope {
  const controller = new AbortController();
  let stepContext: StepHandlerContextHandle | undefined;
  const revokeStepContext = (): void => {
    stepContext?.revoke();
    stepContext = undefined;
  };

  const timeoutMs = step.timeoutMs ?? 0;
  const timeoutError = (): StepTimeoutError =>
    new StepTimeoutError(describeTimeout(stepIndex, step.label, timeoutMs), timeoutMs);
  const deadline = startDeadline(timeoutMs, () => {
    revokeStepContext();
    controller.abort(timeoutError());
  });

  const onParentAbort = (): void => {
    revokeStepContext();
    deadline.cancel();
    controller.abort(new Error('Step aborted'));
  };
  for (const signal of parentSignals) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  return {
    controller,
    deadline,
    timeoutError,
    setStepContext: (handle) => {
      stepContext = handle;
    },
    emitRunEvent: (event) => stepContext?.context.emitRunEvent(event) ?? false,
    dispose: () => {
      revokeStepContext();
      deadline.cancel();
      for (const signal of parentSignals) {
        signal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

async function loadStepDefinition(
  execution: StepExecution,
  scope: AttemptScope,
): Promise<Result<LoadedOperationDefinition | LoadedControlFlowDefinition, AttemptOutcome>> {
  const definitionResult = await scope.deadline.race(
    loadDefinition(execution.step.definitionLocation, execution.contractRegistryCache),
  );
  if (isAnyAborted(execution.parentSignals)) {
    return err(abortedOutcome());
  }
  if (definitionResult === TIMED_OUT || scope.deadline.expired) {
    return err({ kind: 'timed-out', during: 'load', error: scope.timeoutError() });
  }
  if (definitionResult.isErr()) {
    return err({ kind: 'load-failed', error: new Error(definitionResult.error) });
  }
  return ok(definitionResult.value);
}

async function invokeStepHandler(
  definition: LoadedOperationDefinition | LoadedControlFlowDefinition,
  execution: StepExecution,
  scope: AttemptScope,
): Promise<AttemptOutcome> {
  scope.setStepContext(execution.createStepHandlerContext?.(scope.controller.signal));
  const handlerResult = await scope.deadline.race(
    definition.validatedHandler(cloneAttemptInput(execution.handlerInput), {
      emitRunEvent: scope.emitRunEvent,
      signal: scope.controller.signal,
    }),
  );
  if (isAnyAborted(execution.parentSignals)) {
    return abortedOutcome();
  }
  if (handlerResult === TIMED_OUT || scope.deadline.expired) {
    return { kind: 'timed-out', during: 'handler', error: scope.timeoutError() };
  }
  return outcomeOfHandler(execution.stepIndex, handlerResult);
}

/**
 * Loads the definition and calls its handler once, under one deadline covering
 * both.
 *
 * The handler's context is revoked before its signal aborts, so a handler
 * reacting to the abort can no longer write to the run's stream.
 */
async function runAttempt(execution: StepExecution): Promise<AttemptOutcome> {
  if (isAnyAborted(execution.parentSignals)) {
    return abortedOutcome();
  }

  const scope = startAttemptScope(execution);
  try {
    const definition = await loadStepDefinition(execution, scope);
    if (definition.isErr()) {
      return definition.error;
    }
    return await invokeStepHandler(definition.value, execution, scope);
  } finally {
    scope.dispose();
  }
}

// ---------------------------------------------------------------------------
// Retrying
// ---------------------------------------------------------------------------

export function summarizeLogicalError(errorRecord: Record<string, unknown>): string {
  const msg = errorRecord['message'];
  if (typeof msg === 'string' && msg.length > 0) {
    return msg;
  }
  try {
    return JSON.stringify(errorRecord);
  } catch {
    return String(errorRecord);
  }
}

/**
 * Why another attempt could end differently, or `undefined` when it could not:
 * a broken contract, an unloadable definition and a stopped run stay that way.
 */
function retryReasonOf(outcome: AttemptOutcome): string | undefined {
  switch (outcome.kind) {
    case 'handler-threw':
    case 'timed-out':
      return outcome.error.message;
    case 'done':
      return outcome.doneStep.kind === 'error'
        ? summarizeLogicalError(outcome.doneStep.errorRecord)
        : undefined;
    case 'contract-violation':
    case 'load-failed':
    case 'aborted':
      return undefined;
  }
}

/** The step's result when `outcome` is the last word on it. */
function stepResultOf(outcome: AttemptOutcome): Result<{ doneStep: DoneStep }, Error> {
  return outcome.kind === 'done' ? ok({ doneStep: outcome.doneStep }) : err(outcome.error);
}

/**
 * Logs that the step is about to be retried. The attempt's own context is
 * revoked by the time it has an outcome, so this takes one of its own.
 */
function warnOfRetry(
  { stepIndex, createStepHandlerContext }: StepExecution,
  retry: { attempt: number; maxAttempts: number; backoffMs: number; reason: string },
): void {
  const { attempt, maxAttempts, backoffMs, reason } = retry;
  const handle = createStepHandlerContext?.();
  try {
    handle?.context.emitRunEvent({
      event: 'log',
      level: 'warn',
      message: `Step ${stepIndex} attempt ${attempt}/${maxAttempts} failed (${reason}); retrying in ${backoffMs}ms`,
      data: { attempt, maxAttempts, backoffMs, reason },
    });
  } finally {
    handle?.revoke();
  }
}

/**
 * Sleeps for `ms` milliseconds, resolving `false` the moment any of `signals`
 * aborts. Leaves no timer and no listener behind either way.
 */
function sleepAbortable(ms: number, signals: readonly AbortSignal[]): Promise<boolean> {
  if (isAnyAborted(signals)) {
    return Promise.resolve(false);
  }
  if (ms <= 0) {
    return Promise.resolve(true);
  }

  return new Promise<boolean>((resolve) => {
    const settle = (sleptThrough: boolean): void => {
      clearTimeout(timer);
      for (const signal of signals) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(sleptThrough);
    };
    const onAbort = (): void => settle(false);
    const timer = setTimeout(() => settle(true), ms);
    for (const signal of signals) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** Runs the step until an outcome is final, its attempts are used up, or the run is stopped. */
async function runWithRetry(
  execution: StepExecution,
): Promise<Result<{ doneStep: DoneStep }, Error>> {
  const { maxAttempts, backoffMs } = execution.step.retry ?? { maxAttempts: 1, backoffMs: 0 };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const outcome = await runAttempt(execution);
    const reason = attempt < maxAttempts ? retryReasonOf(outcome) : undefined;
    if (reason === undefined) {
      return stepResultOf(outcome);
    }
    if (isAnyAborted(execution.parentSignals)) {
      return stepResultOf(abortedOutcome());
    }
    // A definition that was slow to load is retried silently.
    if (outcome.kind !== 'timed-out' || outcome.during === 'handler') {
      warnOfRetry(execution, { attempt, maxAttempts, backoffMs, reason });
    }
    if (!(await sleepAbortable(backoffMs, execution.parentSignals))) {
      return stepResultOf(abortedOutcome());
    }
  }

  return err(new Error(`Step ${execution.stepIndex} exhausted all ${maxAttempts} retry attempts.`));
}

// ---------------------------------------------------------------------------
// The actor
// ---------------------------------------------------------------------------

export const runFunc = async ({
  input: {
    contractRegistryCache,
    workflow,
    execution,
    createStepHandlerContext,
    signal: externalSignal,
  },
  signal: actorSignal,
}: {
  input: {
    contractRegistryCache: ContractRegistryCache;
    workflow: ResolvedWorkflow;
    execution: MachineExecution;
    createStepHandlerContext?:
      | ((signal?: AbortSignal) => StepHandlerContextHandle)
      | undefined;
    signal?: AbortSignal | undefined;
  };
  signal?: AbortSignal | undefined;
}): Promise<Result<{
  doneStep: DoneStep;
}, Error>> => {
  const todoStep = execution.todoStep;
  if (!todoStep || !todoStep.inputRecord) {
    return err(new Error('todoStep is required to execute runFunc'));
  }

  const stepList = workflow.stepList;
  const stepIndex = todoStep.index;
  const step = stepList[stepIndex];

  if (!step) {
    return err(new Error(`Step at index ${stepIndex} not found in stepList`));
  }

  return runWithRetry({
    step,
    stepIndex,
    handlerInput: todoStep.inputRecord,
    contractRegistryCache,
    createStepHandlerContext,
    parentSignals: [actorSignal, externalSignal].filter((signal) => signal !== undefined),
  });
};
