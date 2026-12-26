/**
 * What one run's logs prove about its writes and its steps, gathered in one
 * pass over each log.
 */

import { OUTCOME, RUN_EVENT } from '../events/event-types.js';
import { isNotFound } from '../utils/error.js';
import { isPlainObject } from '../utils/guards.js';
import { EventFollower, lastErrorOf, type RunLastError } from './log-summary.js';
import { isLoggedBy, lastWrittenMs } from './run-log.js';
import {
  ProcessWatch,
  StepTracer,
  stepOf,
  type LogRecord,
  type SettledExecution,
  type StepIdentity,
} from './step-tracer.js';
import { RUN_STATUS, type RunRegistryEntry } from './types.js';

export interface InFlightStep {
  readonly step: StepIdentity;
  readonly startedAtMs: number;
  /** Set when only a heartbeat names the step: it was still in flight then. */
  readonly seenAtMs?: number;
}

/** Steps the log does not show, or not well enough: they may have written any key. */
export interface MainLogGap {
  readonly reason: 'log-missing' | 'no-run-plan' | 'no-step-events' | 'log-trimmed';
  /** Absent when it lasts until the run's last activity. */
  readonly untilMs?: number;
}

/** What the main log proves. */
export interface MainLogEvidence {
  /** `workflow:key` → the last committed write of each step that writes it. */
  readonly writeAtMsListByKey: ReadonlyMap<string, readonly number[]>;
  /** `workflow:key` → a write that may have been committed, but is not proven. */
  readonly unprovenWriteAtMsByKey: ReadonlyMap<string, number>;
  readonly gapList: readonly MainLogGap[];
  readonly inFlight: InFlightStep | undefined;
}

/** The failed steps in the error log, which keeps them whatever `logs.steps` says. */
export interface ErrorLogEvidence {
  readonly stepsFailed: number;
  readonly lastStepError: Omit<RunLastError, 'event'> | undefined;
}

/** Which `workflow:key`s each step's outputs are bound to, by step index. */
function outputKeysOf(plan: LogRecord): Map<unknown, unknown[]> | undefined {
  const { steps } = plan;
  if (!Array.isArray(steps)) {
    return undefined;
  }
  return new Map(
    steps
      .filter(isPlainObject)
      .map(({ index, output }) => [index, isPlainObject(output) ? Object.values(output) : []]),
  );
}

/** Follows a run's events, oldest first. {@link StepTracer} says which writes are proven. */
class MainLogCollector {
  private outputKeysByStep: Map<unknown, unknown[]> | undefined;
  /** Whether the process that wrote to the log last logs its steps. */
  private hasStepEvents = false;
  private hasAnyStepEvent = false;
  /** When the run logged the first of its events that are left. */
  private firstAtMs: number | undefined;
  /** When the last process that logged none of its steps was over. */
  private hiddenUntilMs: number | undefined;
  /** When the run ended ok, if it did: no process resumes it then. */
  private endedOkAtMs: number | undefined;
  /** The step a failed run ended on. Health never counts its write, even if a resumed run goes on. */
  private failedEnd: SettledExecution['end'];
  private readonly tracer = new StepTracer();
  private readonly processWatch = new ProcessWatch();
  private readonly writtenAtMsByStep = new Map<number, number>();
  private readonly unprovenAtMsByStep = new Map<number, number>();
  private inFlight: InFlightStep | undefined;

  /** @param isOwn - False for a roll by another run that logs to the same file. */
  add(event: LogRecord, isOwn: boolean): void {
    const atMs = Date.parse(String(event['ts']));
    if (Number.isNaN(atMs)) {
      return;
    }
    if (isOwn) {
      this.firstAtMs ??= atMs;
    }
    if (this.processWatch.add(event)) {
      this.hiddenUntilMs = atMs;
    }
    this.addKind(event, atMs);
  }

  private addKind(event: LogRecord, atMs: number): void {
    this.noteWrite(event, atMs);
    switch (event['event']) {
      case RUN_EVENT.RUN_START:
        // A resumed run may log its steps differently from the process before it.
        this.hasStepEvents = false;
        this.inFlight = undefined;
        return;
      case RUN_EVENT.RUN_PLAN:
        this.outputKeysByStep = outputKeysOf(event);
        return;
      case RUN_EVENT.RUN_END:
        this.endedOkAtMs = event['outcome'] === OUTCOME.OK ? atMs : undefined;
        if (event['outcome'] === OUTCOME.ERROR) {
          this.noteOpenStep();
          this.failedEnd = this.tracer.unsettled?.end;
        }
        return;
      default:
        this.addStepKind(event, atMs);
    }
  }

  private addStepKind(event: LogRecord, atMs: number): void {
    const step = stepOf(event);
    if (step === undefined) {
      return;
    }
    switch (event['event']) {
      case RUN_EVENT.STEP_START:
        this.noteStepEvent();
        this.inFlight = { step, startedAtMs: atMs };
        return;
      case RUN_EVENT.STEP_END:
        this.noteStepEvent();
        this.inFlight = undefined;
        return;
      case RUN_EVENT.RUN_HEARTBEAT:
        this.noteHeartbeat(step, event['in_flight_ms'], atMs);
        return;
    }
  }

  private noteStepEvent(): void {
    this.hasStepEvents = true;
    this.hasAnyStepEvent = true;
  }

  private noteHeartbeat(step: StepIdentity, inFlightMs: unknown, atMs: number): void {
    // Not needed beside step events: `step.start` says the same, and `step.end` when it is over.
    if (!this.hasStepEvents && typeof inFlightMs === 'number') {
      this.inFlight = { step, startedAtMs: atMs - inFlightMs, seenAtMs: atMs };
    }
  }

  private noteWrite(event: LogRecord, atMs: number): void {
    const settled = this.tracer.add(event, atMs, 0);
    if (settled === undefined || settled.end?.outcome === OUTCOME.ERROR) {
      return;
    }
    const { step, end, isCommitted, isRepeated } = settled;
    if (isCommitted && end !== this.failedEnd) {
      this.writtenAtMsByStep.set(step.index, end!.atMs);
    } else if (!isRepeated) {
      // Either the run failed at the commit, or the log lacks the step's end.
      this.unprovenAtMsByStep.set(step.index, end?.atMs ?? atMs);
    }
  }

  /** The step the log leaves open may be over: ended and not proven, or its end not logged. */
  private noteOpenStep(): void {
    const { unsettled } = this.tracer;
    if (unsettled?.end?.outcome === OUTCOME.OK) {
      this.unprovenAtMsByStep.set(unsettled.step.index, unsettled.end.atMs);
    } else if (unsettled !== undefined && this.endedOkAtMs !== undefined) {
      this.unprovenAtMsByStep.set(unsettled.step.index, this.endedOkAtMs);
    }
  }

  /** Joined with the plan last: bindings never change in a run, and it may come after a step. */
  private byKey(atMsByStep: ReadonlyMap<number, number>): Map<string, number[]> {
    const listByKey = new Map<string, number[]>();
    for (const [index, atMs] of atMsByStep) {
      for (const key of this.outputKeysByStep?.get(index) ?? []) {
        listByKey.set(String(key), [...(listByKey.get(String(key)) ?? []), atMs]);
      }
    }
    return listByKey;
  }

  /** False only when the log shows that no step ran: then the run wrote nothing, plan or not. */
  private mayHaveSteps(): boolean {
    return this.hasAnyStepEvent || this.hiddenUntilMs !== undefined;
  }

  private gapList(): MainLogGap[] {
    const { isTrimmed } = this.processWatch;
    if (this.firstAtMs === undefined) {
      return [{ reason: isTrimmed ? 'log-trimmed' : 'no-run-plan' }];
    }
    const isLastHidden = this.processWatch.end();
    if (this.outputKeysByStep === undefined) {
      return isLastHidden || this.mayHaveSteps() ? [{ reason: 'no-run-plan' }] : [];
    }
    const gapList: MainLogGap[] = [];
    if (isLastHidden) {
      gapList.push({ reason: 'no-step-events' });
    } else if (this.hiddenUntilMs !== undefined) {
      gapList.push({ reason: 'no-step-events', untilMs: this.hiddenUntilMs });
    }
    if (isTrimmed) {
      gapList.push({ reason: 'log-trimmed', untilMs: this.firstAtMs });
    }
    return gapList;
  }

  evidence(): MainLogEvidence {
    this.noteOpenStep();
    return {
      writeAtMsListByKey: this.byKey(this.writtenAtMsByStep),
      unprovenWriteAtMsByKey: new Map(
        [...this.byKey(this.unprovenAtMsByStep)].map(([key, list]) => [key, Math.max(...list)]),
      ),
      gapList: this.gapList(),
      inFlight: this.inFlight,
    };
  }
}

/** Every event of a log. A missing log has none; an unreadable one throws. */
function readEvents(logPath: string): AsyncGenerator<LogRecord> {
  return new EventFollower(logPath, isNotFound).readNew();
}

/**
 * Whether a roll at the head of a log deleted events of this run: one that started later
 * lost none, since it only ever logged to the segments that are left.
 */
function hasLostEvents({ ts }: LogRecord, { started_at: startedAt }: RunRegistryEntry): boolean {
  return Date.parse(startedAt) < Date.parse(String(ts));
}

async function isMissing(logPath: string): Promise<boolean> {
  try {
    await lastWrittenMs(logPath);
    return false;
  } catch (error) {
    return isNotFound(error);
  }
}

/** Why a log that shows no event of the run does not: `gapList` is what the log itself tells. */
async function gapListWithoutEvents(
  { status, log_path: logPath }: RunRegistryEntry,
  gapList: readonly MainLogGap[],
): Promise<readonly MainLogGap[]> {
  if (gapList.some(({ reason }) => reason === 'log-trimmed')) {
    return gapList;
  }
  if (status === RUN_STATUS.BOOTSTRAPPING) {
    // An entry says `running` from `run.start` on: this run did not get that far.
    return [];
  }
  return (await isMissing(logPath)) ? [{ reason: 'log-missing' }] : gapList;
}

/** Throws when the log exists but cannot be read. */
export async function readMainLog(entry: RunRegistryEntry): Promise<MainLogEvidence> {
  const collector = new MainLogCollector();
  let isFirst = true;
  let hasEvents = false;
  for await (const event of readEvents(entry.log_path)) {
    const isOwn = isLoggedBy(event, entry);
    // A roll matters only at the head of the file, where it says that the start is gone.
    const isRoll = event['event'] === RUN_EVENT.LOG_ROTATE;
    if (isRoll ? isFirst && hasLostEvents(event, entry) : isOwn) {
      collector.add(event, isOwn);
      hasEvents ||= isOwn;
    }
    isFirst = false;
  }
  const evidence = collector.evidence();
  return hasEvents
    ? evidence
    : { ...evidence, gapList: await gapListWithoutEvents(entry, evidence.gapList) };
}

/** Throws when the log exists but cannot be read. */
export async function readErrorLog(entry: RunRegistryEntry): Promise<ErrorLogEvidence> {
  let stepsFailed = 0;
  let lastStepError: ErrorLogEvidence['lastStepError'];
  for await (const event of readEvents(entry.error_log_path)) {
    if (event['event'] === RUN_EVENT.STEP_END && isLoggedBy(event, entry)) {
      stepsFailed += 1;
      const { event: _kind, ...stepError } = lastErrorOf(event);
      lastStepError = stepError;
    }
  }
  return { stepsFailed, lastStepError };
}
