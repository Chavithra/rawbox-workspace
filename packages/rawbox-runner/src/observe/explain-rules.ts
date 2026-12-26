/**
 * The rule of `explain`: which write a step read. Pure — `./explain.ts` reads the
 * files.
 *
 * Neither the instant of a write nor that of a read is logged, only events around
 * them. An output is committed between its `step.end` and the next event that
 * proves it ({@link StepTracer}); an input is read between the event before
 * `step.start` and `step.start` itself. So each is a {@link Span}:
 *
 * 1. A write whose span is over before the read's begins was visible. It rules out
 *    every write before it.
 * 2. A write whose span overlaps the read's may or may not have been visible, and
 *    so may one that the log ends on. A write that begins after the read is out.
 * 3. Of what is left, the newest whose value equals the value read is the source,
 *    marked ambiguous when anything else left may be. If none does, a single one
 *    whose value is not in the log is the source by elimination (a seed never has it
 *    there), but only when nothing else is left. Anything else is not a source, and
 *    the reason is given instead of a guess.
 *
 * Within one run the order of the log is exact, and is used instead of the time.
 * A stretch of log that may hide a write is a {@link Gap}, and takes part as a write
 * of an unknown value that is never chosen. Where the log cannot show whether a write
 * happened, that is a gap or an unproven write, never the absence of one.
 */

import { isDeepStrictEqual } from 'node:util';

import { OUTCOME, RUN_EVENT } from '../events/event-types.js';
import { isPlainObject } from '../utils/guards.js';
import { UNKNOWN_SOURCE, type UnknownSourceReason } from './explain-types.js';
import { StepSequence } from './step-sequence.js';
import {
  ProcessWatch,
  StepTracer,
  type LogRecord,
  type SettledExecution,
  type StepExecution,
} from './step-tracer.js';

/** A moment known only to lie between two instants, both included. */
export interface Span {
  readonly runId: string;
  /** Where it is in the log of `runId`. Absent for a whole run. */
  readonly position?: number;
  readonly earliestMs: number;
  readonly latestMs: number;
}

/** A logged value. Boxed, since `undefined` means that the log does not hold it. */
export type LoggedValue = { readonly value: unknown } | undefined;

export interface StepWrite extends Span {
  readonly kind: 'step';
  /** False when the log, or the run, ends before anything proves the commit. */
  readonly isProven: boolean;
  readonly execution: StepExecution;
  readonly binding: 'output' | 'error';
  readonly field: string;
  readonly logged: LoggedValue;
}

export interface SeedWrite extends Span {
  readonly kind: 'seed';
  readonly atMs: number;
}

export interface Gap extends Span {
  readonly kind: 'gap';
  readonly reason: UnknownSourceReason;
  readonly error?: string;
}

export type Write = StepWrite | SeedWrite;
export type Candidate = Write | Gap;

export interface Choice {
  readonly write: Write;
  readonly isValueConfirmed: boolean;
  readonly isAmbiguous: boolean;
}

// -- The plan ------------------------------------------------------------------

type Bindings = Readonly<Record<string, string>>;

export interface PlanStep {
  readonly index: number;
  readonly label?: string;
  /** Field → `workflow:key`. */
  readonly input: Bindings;
  readonly output: Bindings;
  readonly error: Bindings;
}

function bindingsOf(value: unknown): Bindings {
  return Object.fromEntries(
    Object.entries(isPlainObject(value) ? value : {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** The steps of a `run.plan` event. */
export function planStepListOf({ steps }: LogRecord): PlanStep[] {
  return (Array.isArray(steps) ? steps : []).filter(isPlainObject).map((step) => ({
    index: Number(step['index']),
    ...(typeof step['label'] === 'string' ? { label: step['label'] } : {}),
    input: bindingsOf(step['input']),
    output: bindingsOf(step['output']),
    error: bindingsOf(step['error']),
  }));
}

export function isWrittenByStep(planStepList: readonly PlanStep[], key: string): boolean {
  return planStepList.some(({ output, error }) =>
    [output, error].some((bindings) => Object.values(bindings).includes(key)),
  );
}

// -- Time ----------------------------------------------------------------------

/** Event timestamps are whole milliseconds, so equal ones are in no known order. */
function isBefore(a: Span, b: Span): boolean {
  return a.runId === b.runId && a.position !== undefined && b.position !== undefined
    ? a.position < b.position
    : a.latestMs < b.earliestMs;
}

/** Whether `candidate` is a write the read surely found done. */
export function wasVisible(candidate: Candidate, read: Span): candidate is Write {
  return (
    candidate.kind !== 'gap' &&
    (candidate.kind === 'seed' || candidate.isProven) &&
    isBefore(candidate, read)
  );
}

/** The candidates that no later visible write rules out, and that do not follow the read. */
export function possibleCandidates(
  candidateList: readonly Candidate[],
  read: Span,
): Candidate[] {
  const visibleList = candidateList.filter((candidate) => wasVisible(candidate, read));
  return candidateList.filter(
    (candidate) =>
      !isBefore(read, candidate) && !visibleList.some((visible) => isBefore(candidate, visible)),
  );
}

// -- The choice ----------------------------------------------------------------

function newestFirst(a: Candidate, b: Candidate): number {
  if (isBefore(a, b)) return 1;
  if (isBefore(b, a)) return -1;
  return b.earliestMs - a.earliestMs;
}

type Match = 'equal' | 'different' | 'unknown';

function matchOf(candidate: Write, read: LoggedValue): Match {
  const logged = candidate.kind === 'step' ? candidate.logged : undefined;
  if (logged === undefined || read === undefined) {
    return 'unknown';
  }
  return isDeepStrictEqual(logged.value, read.value) ? 'equal' : 'different';
}

/**
 * The write that was read, or why it cannot be told.
 *
 * @param candidateList - What {@link possibleCandidates} left.
 */
export function chooseSource(
  candidateList: readonly Candidate[],
  readValue: LoggedValue,
): Choice | Gap | UnknownSourceReason {
  const sortedList = [...candidateList].sort(newestFirst);
  const gapList = sortedList.filter((candidate) => candidate.kind === 'gap');
  const writeList = sortedList.filter((candidate) => candidate.kind !== 'gap');
  const equalList = writeList.filter((write) => matchOf(write, readValue) === 'equal');
  const openList = writeList.filter((write) => matchOf(write, readValue) === 'unknown');

  const [write] = equalList.length > 0 ? equalList : openList;
  const hiding = gapList.find((gap) => write === undefined || !isBefore(gap, write));
  if (hiding !== undefined) {
    return hiding;
  }
  if (write === undefined) {
    return writeList.length > 0 ? UNKNOWN_SOURCE.VALUE_MISMATCH : UNKNOWN_SOURCE.NEVER_WRITTEN;
  }
  const isAmbiguous = equalList.length + openList.length + gapList.length > 1;
  if (equalList.length > 0 || !isAmbiguous) {
    return { write, isValueConfirmed: equalList.length > 0, isAmbiguous };
  }
  return gapList[0] ?? UNKNOWN_SOURCE.VALUES_NOT_RECORDED;
}

// -- Collecting the candidates of one run ----------------------------------------

/** What to look for in the log of one run. */
export interface SourceQuery {
  readonly runId: string;
  readonly workflow: string;
  readonly planStepList: readonly PlanStep[];
  /** Each as `workflow:key`. */
  readonly keyList: readonly string[];
  readonly read: Span;
}

/** One line of a log: an event and its time, or neither when the line is damaged. */
export type TraceLine = { readonly position: number } & (
  | { readonly event: LogRecord; readonly atMs: number }
  | { readonly event?: undefined; readonly atMs?: undefined }
);

/** Follows the log of one run, oldest first, and keeps the candidates for some keys. */
export class SourceCollector {
  private readonly tracer = new StepTracer();
  private readonly processWatch = new ProcessWatch();
  private readonly sequence: StepSequence;
  private readonly candidatesByKey: Map<string, Candidate[]>;
  private readonly stepKeySet: ReadonlySet<string>;
  private processStartMs = -Infinity;
  /** The last event's time and place. */
  private lastMs = -Infinity;
  private lastPosition = 0;
  private damagedAt: number | undefined;
  /** Whether the run ended, other than by a stop, with a step whose end is not logged. */
  private isEndMissing = false;
  /** Whether the run's seeding is behind: it comes before the first step. */
  private isSeedingOver = false;

  constructor(private readonly query: SourceQuery) {
    const { keyList, planStepList } = query;
    this.sequence = new StepSequence(planStepList.map(({ label }) => label));
    this.candidatesByKey = new Map(keyList.map((key) => [key, []]));
    this.stepKeySet = new Set(keyList.filter((key) => isWrittenByStep(planStepList, key)));
  }

  /** @returns Whether nothing further in the log can matter. */
  add({ event, atMs, position }: TraceLine): boolean {
    if (event === undefined) {
      this.damagedAt = position;
      return false;
    }
    this.addGaps(event, atMs, position);
    this.addWrites(event, atMs, position);
    this.lastMs = atMs;
    this.lastPosition = position;
    // Keys that no step writes only have their seed.
    return this.isPastRead(atMs, position) || (this.isSeedingOver && this.stepKeySet.size === 0);
  }

  /** @param endMs - When the log was last written to. */
  finish(endMs: number): ReadonlyMap<string, readonly Candidate[]> {
    const { unsettled } = this.tracer;
    if (unsettled?.end !== undefined) {
      this.addStepWrite(unsettled, false, Math.max(endMs, unsettled.end.atMs));
    } else if (unsettled !== undefined && this.isEndMissing) {
      this.addMissingEnd(unsettled, this.lastMs);
    }
    if (this.processWatch.end()) {
      this.addUnloggedSteps(Math.max(endMs, this.lastMs), this.lastPosition + 0.5);
    }
    return this.candidatesByKey;
  }

  private addGaps(event: LogRecord, atMs: number, position: number): void {
    const { isTrimmed } = this.processWatch;
    if (this.processWatch.add(event)) {
      this.addUnloggedSteps(atMs, position);
      this.sequence.forget();
    }
    if (event['event'] === RUN_EVENT.RUN_START) {
      this.processStartMs = atMs;
    }
    const { keyList } = this.query;
    if (this.processWatch.isTrimmed !== isTrimmed) {
      this.addGap(UNKNOWN_SOURCE.LOG_TRIMMED, [-Infinity, atMs], position, keyList);
      this.sequence.forget();
    }
    if (this.damagedAt !== undefined) {
      this.addGap(UNKNOWN_SOURCE.LOG_DAMAGED, [this.lastMs, atMs], this.damagedAt, keyList);
      this.damagedAt = undefined;
      this.sequence.forget();
    }
    if (this.sequence.add(event)) {
      this.addMissingSteps(atMs);
    }
  }

  private addWrites(event: LogRecord, atMs: number, position: number): void {
    const settled = this.tracer.add(event, atMs, position);
    if (settled?.isCommitted) {
      this.addStepWrite(settled, true, settled.settledAtMs);
    } else if (settled !== undefined && settled.end === undefined && !settled.isRepeated) {
      this.addMissingEnd(settled, settled.settledAtMs);
    }
    if (event['event'] === RUN_EVENT.STORAGE_SEED) {
      this.addSeeds(event, atMs, position);
    }
    this.noteProgress(event);
  }

  private noteProgress(event: LogRecord): void {
    if (event['event'] === RUN_EVENT.RUN_END) {
      this.isEndMissing = event['outcome'] !== OUTCOME.INTERRUPTED;
    } else if (event['event'] === RUN_EVENT.STEP_START) {
      this.isEndMissing = false;
    }
    this.isSeedingOver ||= event['event'] === RUN_EVENT.STORAGE_SEED || 'step' in event;
  }

  /** The process may have written any key its steps write, until `endMs`. */
  private addUnloggedSteps(endMs: number, position: number): void {
    const { processStartMs, stepKeySet } = this;
    this.addGap(UNKNOWN_SOURCE.NO_STEP_EVENTS, [processStartMs, endMs], position, stepKeySet);
  }

  /** Steps ran between the last event and this one. */
  private addMissingSteps(atMs: number): void {
    // A fresh run seeds first, so without that the log starts later than the run.
    const [fromMs, keyList] = this.isSeedingOver
      ? [this.lastMs, this.stepKeySet]
      : [-Infinity, this.query.keyList];
    this.addGap(UNKNOWN_SOURCE.LOG_INCOMPLETE, [fromMs, atMs], this.lastPosition + 0.5, keyList);
  }

  /** The step ended, but its end is not in the log: what it wrote, and whether, is unknown. */
  private addMissingEnd({ step, start }: StepExecution, endMs: number): void {
    const planStep = this.query.planStepList.find(({ index }) => index === step.index);
    this.addGap(
      UNKNOWN_SOURCE.LOG_INCOMPLETE,
      [start!.atMs, endMs],
      this.lastPosition + 0.5,
      new Set([planStep?.output, planStep?.error].flatMap((bindings) => Object.values(bindings ?? {}))),
    );
  }

  private addGap(
    reason: UnknownSourceReason,
    [earliestMs, latestMs]: readonly [number, number],
    position: number,
    keyList: Iterable<string>,
  ): void {
    const { runId } = this.query;
    for (const key of keyList) {
      this.keep(key, { kind: 'gap', runId, reason, position, earliestMs, latestMs });
    }
  }

  private addSeeds(
    { keys, duration_ms: durationMs }: LogRecord,
    atMs: number,
    position: number,
  ): void {
    const { runId, workflow } = this.query;
    for (const key of Array.isArray(keys) ? keys : []) {
      this.keep(`${workflow}:${key}`, {
        kind: 'seed',
        runId,
        position,
        atMs,
        earliestMs: atMs - Number(durationMs ?? 0),
        latestMs: atMs,
      });
    }
  }

  private addStepWrite(
    execution: StepExecution | SettledExecution,
    isProven: boolean,
    latestMs: number,
  ): void {
    const { step, start, end } = execution;
    const planStep = this.query.planStepList.find(({ index }) => index === step.index);
    if (planStep === undefined || end === undefined) {
      return;
    }
    const binding = end.outcome === OUTCOME.OK ? 'output' : 'error';
    const record = end[binding];
    // Fields are written in order: of two bound to one key, the last one stays.
    for (const [key, field] of new Map(
      Object.entries(planStep[binding]).map(([boundField, boundKey]) => [boundKey, boundField]),
    )) {
      this.keep(key, {
        kind: 'step',
        runId: this.query.runId,
        position: end.position,
        earliestMs: end.atMs,
        latestMs,
        isProven,
        execution: { step, end, ...(start === undefined ? {} : { start }) },
        binding,
        field,
        logged:
          record !== undefined && Object.hasOwn(record, field)
            ? { value: record[field] }
            : undefined,
      });
    }
  }

  /** Drops what can no longer matter at once, so memory does not grow with the log. */
  private keep(key: string, candidate: Candidate): void {
    const candidateList = this.candidatesByKey.get(key);
    if (candidateList !== undefined) {
      this.candidatesByKey.set(
        key,
        possibleCandidates([...candidateList, candidate], this.query.read),
      );
    }
  }

  private isPastRead(atMs: number, position: number): boolean {
    const { runId, read } = this.query;
    if (runId === read.runId && read.position !== undefined) {
      return position >= read.position;
    }
    const pendingMs = this.tracer.unsettled?.end?.atMs ?? Infinity;
    // A step that ended before the read stays of interest until it is settled.
    return atMs > read.latestMs && pendingMs > read.latestMs;
  }
}
