/** Tells where steps that a run executed are missing from its log. */

import { ReservedLabel } from '@rawbox/plugin/control-flow';

import { OUTCOME, RUN_EVENT } from '../events/event-types.js';
import { isPlainObject } from '../utils/guards.js';
import { isSameExecution, stepOf, type LogRecord, type StepIdentity } from './step-tracer.js';

interface LoggedStep {
  readonly step: StepIdentity;
  /** The step's `step.end`. */
  readonly end?: LogRecord;
}

/**
 * Follows a run's events, oldest first.
 *
 * Steps go missing when a buffered log dies with its process, when a resumed run logs
 * to another file, and when an event cannot be encoded. Three things give them away: a
 * step's iteration counts its executions over the whole run, a step is followed by the
 * next one unless its output names a label, and `run.end` counts the steps of its
 * process.
 *
 * A label is not always logged. Within one process a jump is then taken for one, or
 * every loop would be in doubt. A resumed run gets no such credit: it nearly always
 * repeats the step it was stopped in, which needs none.
 */
export class StepSequence {
  private last: LoggedStep | undefined;
  private readonly countByIndex = new Map<number, number>();
  /** Whether a step that is not in `countByIndex` has not run. */
  private isWhole = true;
  /** Whether this process has not started a step, and the one before it had. */
  private isResuming = false;
  /** The steps of this process that are over. `NaN` when some may be missing. */
  private overCount = 0;

  constructor(private readonly labelList: readonly (string | undefined)[]) {}

  /** Starts anew: what follows is not compared with what was logged before. */
  forget(): void {
    this.last = undefined;
    this.countByIndex.clear();
    this.isWhole = false;
    this.overCount = NaN;
  }

  /** @returns Whether steps are missing right before this event. */
  add(event: LogRecord): boolean {
    switch (event['event']) {
      case RUN_EVENT.RUN_START:
        this.isResuming = this.last !== undefined;
        this.overCount = 0;
        return false;
      case RUN_EVENT.STEP_START:
        return this.startStep(stepOf(event));
      case RUN_EVENT.STEP_END:
        return this.endStep(stepOf(event), event);
      case RUN_EVENT.RUN_END:
        return this.endRun(event);
      default:
        return false;
    }
  }

  private startStep(step: StepIdentity | undefined): boolean {
    if (step === undefined) {
      return false;
    }
    const isMissing = !this.canFollow(step);
    if (isMissing) {
      this.forget();
    } else if (this.isStepOpen()) {
      this.overCount += 1;
    }
    this.countByIndex.set(step.index, Number(step.iteration) + 1);
    this.last = { step };
    this.isResuming = false;
    return isMissing;
  }

  private endStep(step: StepIdentity | undefined, end: LogRecord): boolean {
    if (step === undefined) {
      return false;
    }
    const { last } = this;
    const isStarted =
      last !== undefined && last.end === undefined && isSameExecution(last.step, step);
    const isMissing = !isStarted && this.startStep(step);
    this.last = { step, end };
    this.overCount += 1;
    return isMissing;
  }

  private endRun({ outcome, steps_total: total }: LogRecord): boolean {
    // Only a run that was stopped leaves a step that has not ended.
    const openCount = this.isStepOpen() && outcome !== OUTCOME.INTERRUPTED ? 1 : 0;
    const isMissing = Number(total) > this.overCount + openCount;
    if (isMissing) {
      this.forget();
    }
    return isMissing;
  }

  /** Whether this process started a step whose end is not logged. */
  private isStepOpen(): boolean {
    return !this.isResuming && this.last !== undefined && this.last.end === undefined;
  }

  private canFollow(step: StepIdentity): boolean {
    const { last, isWhole } = this;
    const count = this.countByIndex.get(step.index) ?? (isWhole ? 0 : undefined);
    if (last === undefined) {
      return !isWhole || (step.index === 0 && step.iteration === 0);
    }
    return (
      isSameExecution(last.step, step) ||
      ((count === undefined || count === step.iteration) && this.leadsTo(last, step.index))
    );
  }

  private leadsTo({ step, end }: LoggedStep, index: number): boolean {
    const isNext = index === step.index + 1;
    const target = this.targetOf(end);
    if (target === undefined) {
      return isNext || !this.isResuming;
    }
    // An output called `label` may be no label, so within a process the next step will do.
    return index === target || (isNext && (target === null || !this.isResuming));
  }

  /** The step the output jumps to; `null` for none, `undefined` when the log does not say. */
  private targetOf(end: LogRecord | undefined): number | null | undefined {
    if (end?.['outcome'] === OUTCOME.ERROR) {
      return null;
    }
    const output = end?.['output'];
    if (!isPlainObject(output)) {
      return undefined;
    }
    switch (output['label']) {
      case undefined:
        return null;
      case ReservedLabel.START:
        return 0;
      case ReservedLabel.END:
        return this.labelList.length - 1;
      default: {
        const index = this.labelList.findIndex((label) => label === output['label']);
        return index === -1 ? null : index;
      }
    }
  }
}
