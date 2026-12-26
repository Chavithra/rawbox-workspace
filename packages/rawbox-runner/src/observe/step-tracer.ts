/** Turns a run's events into step executions, and tells which of their outputs were written. */

import { isDeepStrictEqual } from 'node:util';

import { OUTCOME, RUN_EVENT, type Outcome } from '../events/event-types.js';
import { isPlainObject } from '../utils/guards.js';

export type LogRecord = Record<string, unknown>;

export interface StepIdentity {
  readonly index: number;
  readonly iteration: unknown;
  readonly label?: string;
  readonly operation?: string;
}

export interface StepStart {
  readonly atMs: number;
  /** Where the event is in the log. It grows from one event to the next. */
  readonly position: number;
  /**
   * The step's inputs were read after this instant and before `atMs`. Absent when
   * the event before the step is not in what was read of the log.
   */
  readonly readAfterMs?: number;
  readonly input?: LogRecord;
}

export interface StepEnd {
  readonly atMs: number;
  readonly position: number;
  readonly durationMs: number;
  readonly outcome: Outcome;
  readonly output?: LogRecord;
  readonly error?: LogRecord;
}

export interface StepExecution {
  readonly step: StepIdentity;
  /** Absent when `step.start` is not in what was read of the log. */
  readonly start?: StepStart;
  /** Absent when the log does not show the step's end. */
  readonly end?: StepEnd;
}

/** An execution that is over, as far as the log can tell. */
export interface SettledExecution extends StepExecution {
  /** Whether its outputs, or `errors:` bindings, are proven to be written. */
  readonly isCommitted: boolean;
  /** The run executes it again, so nothing of it was written. */
  readonly isRepeated: boolean;
  /** The outputs were written between the step's end and this instant, if they were. */
  readonly settledAtMs: number;
}

export function stepOf(event: LogRecord): StepIdentity | undefined {
  const { step } = event;
  if (!isPlainObject(step) || typeof step['index'] !== 'number') {
    return undefined;
  }
  const { index, iteration, label, operation } = step;
  return {
    index,
    iteration,
    ...(typeof label === 'string' ? { label } : {}),
    ...(typeof operation === 'string' ? { operation } : {}),
  };
}

function endOf(event: LogRecord, atMs: number, position: number): StepEnd {
  const { duration_ms: durationMs, outcome, output, error } = event;
  return {
    atMs,
    position,
    durationMs: typeof durationMs === 'number' ? durationMs : 0,
    outcome: outcome === OUTCOME.OK ? OUTCOME.OK : OUTCOME.ERROR,
    ...(isPlainObject(output) ? { output } : {}),
    ...(isPlainObject(error) ? { error } : {}),
  };
}

export function isSameExecution(a: StepIdentity, b: StepIdentity): boolean {
  return a.index === b.index && a.iteration === b.iteration;
}

/**
 * Follows a run's events, oldest first.
 *
 * `step.end` is logged **before** the step's outputs are written: they are
 * committed with the read of the next step's inputs, or when the run exits. So
 * an ended step is only a pending write until the next `step.start` or an ok
 * `run.end` proves the commit. The `errors:` bindings of a failed step are written
 * at the same point.
 *
 * A run that ends otherwise leaves the write open. When the step itself threw or timed
 * out, nothing of it was written. But when the commit failed, its outputs or `errors:`
 * bindings may be stored all the same: a batch that also reads another store commits
 * the writes first, and the answer to a PostgreSQL commit can be lost. A resumed run
 * starts the same execution again exactly when the commit never happened.
 */
export class StepTracer {
  /** The last step seen: in flight, or ended and not settled yet. */
  private last: StepExecution | undefined;
  private readAfterMs: number | undefined;
  /** When a process took the run over while `last` was not settled. */
  private resumedAtMs: number | undefined;

  /** The step that has not ended, or whose outputs may not be written yet. */
  get unsettled(): StepExecution | undefined {
    return this.last;
  }

  /** @returns The execution this event settles, if any. */
  add(event: LogRecord, atMs: number, position: number): SettledExecution | undefined {
    switch (event['event']) {
      case RUN_EVENT.RUN_START:
        this.readAfterMs = atMs;
        this.resumedAtMs ??= atMs;
        return undefined;
      case RUN_EVENT.STORAGE_SEED:
        this.readAfterMs = atMs;
        return undefined;
      case RUN_EVENT.STEP_START:
        return this.startStep(event, atMs, position);
      case RUN_EVENT.STEP_END:
        return this.endStep(event, atMs, position);
      case RUN_EVENT.RUN_END:
        return this.endRun(event, atMs);
      default:
        return undefined;
    }
  }

  private settle(isCommitted: boolean, atMs: number, isRepeated = false): SettledExecution | undefined {
    const { last, resumedAtMs } = this;
    this.last = undefined;
    this.resumedAtMs = undefined;
    return last && { ...last, isCommitted, isRepeated, settledAtMs: resumedAtMs ?? atMs };
  }

  /** Steps run one at a time, so once `next` runs the one before it is over. */
  private settleBefore(next: StepIdentity, atMs: number): SettledExecution | undefined {
    const isRepeated = this.last !== undefined && isSameExecution(this.last.step, next);
    return this.settle(this.last?.end !== undefined && !isRepeated, atMs, isRepeated);
  }

  private startStep(
    event: LogRecord,
    atMs: number,
    position: number,
  ): SettledExecution | undefined {
    const step = stepOf(event);
    if (step === undefined) {
      return undefined;
    }
    const settled = this.settleBefore(step, atMs);
    const { readAfterMs } = this;
    const { input } = event;
    this.last = {
      step,
      start: {
        atMs,
        position,
        ...(readAfterMs === undefined ? {} : { readAfterMs }),
        ...(isPlainObject(input) ? { input } : {}),
      },
    };
    return settled;
  }

  private endStep(event: LogRecord, atMs: number, position: number): SettledExecution | undefined {
    const step = stepOf(event);
    if (step === undefined) {
      return undefined;
    }
    this.readAfterMs = atMs;
    const end = endOf(event, atMs, position);
    const { last } = this;
    if (last !== undefined && last.end === undefined && isSameExecution(last.step, step)) {
      this.last = { ...last, end };
      return undefined;
    }
    // Its start is not in the log.
    const settled = this.settleBefore(step, atMs);
    this.last = { step, end };
    return settled;
  }

  private endRun({ outcome, error }: LogRecord, atMs: number): SettledExecution | undefined {
    const end = this.last?.end;
    if (end === undefined) {
      return undefined;
    }
    const isCommitted = outcome === OUTCOME.OK;
    // The runner logs the failure of a step that threw or timed out on both events.
    const isOwnFailure = end.error !== undefined && isDeepStrictEqual(end.error, error);
    return isCommitted || isOwnFailure ? this.settle(isCommitted, atMs) : undefined;
  }
}

/**
 * Tells which processes of a run logged none of their steps: with `logs.steps: off`
 * they may have run any. A process that has not started a step yet looks the same.
 */
export class ProcessWatch {
  private isRunning = false;
  private hasSteps = false;
  private isFirst = true;

  /** Whether the start of the log is gone. */
  isTrimmed = false;

  /** @returns Whether this event ends a process whose steps are not in the log. */
  add(event: LogRecord): boolean {
    const { isFirst } = this;
    this.isFirst = false;
    switch (event['event']) {
      case RUN_EVENT.LOG_ROTATE:
        // Every segment but the first opens with `log.rotate`, so a log that begins
        // with one has lost its first segment.
        if (isFirst) {
          this.isTrimmed = true;
          this.isRunning = true;
        }
        return false;
      case RUN_EVENT.RUN_START: {
        const isHidden = this.end();
        this.isRunning = true;
        return isHidden;
      }
      case RUN_EVENT.STEP_START:
      case RUN_EVENT.STEP_END:
        this.hasSteps = true;
        return false;
      case RUN_EVENT.RUN_END: {
        const isHidden = this.end();
        return isHidden && event['steps_total'] !== 0;
      }
      default:
        return false;
    }
  }

  /** The log is over. @returns Whether the steps of its last process are not in it. */
  end(): boolean {
    const isHidden = this.isRunning && !this.hasSteps;
    this.isRunning = false;
    this.hasSteps = false;
    return isHidden;
  }
}
