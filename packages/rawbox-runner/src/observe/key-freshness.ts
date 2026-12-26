/**
 * How old a key is, from what the runs of its workflow prove. Pure.
 *
 * A key is fresh only on a proven write. A run whose log does not show all of its
 * writes may have written the key at any time up to its last activity.
 */

import type { MainLogEvidence } from './run-evidence.js';
import type { RecordedRun } from './workflow-runs.js';

/** Why the age of a key cannot be told. */
export const MISSING_EVIDENCE = {
  NEVER_RUN: 'never-run',
  LOG_UNREADABLE: 'log-unreadable',
  /** There is no log: it was deleted, or the run was killed before it wrote one. */
  LOG_MISSING: 'log-missing',
  /** The log does not say which step writes which key: an older run. */
  NO_RUN_PLAN: 'no-run-plan',
  /** `logs.steps: off`, or no step has started yet: the log looks the same. */
  NO_STEP_EVENTS: 'no-step-events',
  /** Rotation deleted the part of the log that may hold the last write. */
  LOG_TRIMMED: 'log-trimmed',
  /** No recorded run wrote the key, but the first one is not older than `maxAgeMs`. */
  NOT_WRITTEN_YET: 'not-written-yet',
  /** The last write is dated ahead of this clock, by more than a little skew. */
  WRITE_IN_FUTURE: 'write-in-future',
  /** A write that may have been committed is recent enough, but the log does not prove it. */
  WRITE_NOT_PROVEN: 'write-not-proven',
} as const;

export type MissingEvidence = (typeof MISSING_EVIDENCE)[keyof typeof MISSING_EVIDENCE];

/** A key that declares `maxAgeMs`, as the workflow document states it. */
export interface MaxAgeKey {
  readonly key: string;
  readonly maxAgeMs: number;
}

/** One key that declares `maxAgeMs`. */
export interface KeyHealth extends MaxAgeKey {
  /** The last proven write, when one was found. */
  readonly lastWriteAt?: string;
  readonly writtenByRunId?: string;
  /** Since `lastWriteAt`, unless `ageIsMinimum`. */
  readonly ageMs?: number;
  /** The last write may be missing from what was read, and `ageMs` is the least it can be. */
  readonly ageIsMinimum?: true;
  /** Every recorded run was read, and none wrote the key. */
  readonly noRecordedWrite?: true;
  /** A later write that may have been committed: the log does not prove it. */
  readonly unprovenWriteAt?: string;
  /** Absent exactly when `missingEvidence` is present. */
  readonly stale?: boolean;
  readonly missingEvidence?: MissingEvidence;
  /** The run whose evidence is missing. */
  readonly missingInRunId?: string;
}

/** A run whose main log was read. `mainLog` is `undefined` when it could not be. */
export interface ReadRun extends RecordedRun {
  readonly mainLog: MainLogEvidence | undefined;
}

export interface FreshnessFacts {
  readonly workflowName: string;
  readonly readList: readonly ReadRun[];
  /** The last activity of the runs that were not read. */
  readonly unreadUntilMs: number | undefined;
  /** When the first recorded run started. */
  readonly firstStartedAtMs: number;
  /** What ages are counted to. */
  readonly nowMs: number;
  /** The clock after the logs were read: what is ahead of it is in the future. */
  readonly clockMs: number;
}

/** How far ahead of this clock a write may be dated and still count as just now. */
const CLOCK_SKEW_TOLERANCE_MS = 5_000;

interface AtRun {
  readonly atMs: number;
  readonly runId: string;
}

interface EvidenceGap extends AtRun {
  readonly reason: MissingEvidence;
}

/** The last one of `list`; the first of equals. */
function newest<T extends { readonly atMs: number }>(list: readonly T[]): T | undefined {
  return list.reduce<T | undefined>(
    (latest, item) => (latest === undefined || item.atMs > latest.atMs ? item : latest),
    undefined,
  );
}

type FoundWrites = Pick<FreshnessFacts, 'workflowName' | 'readList' | 'clockMs'>;

function writesOf(
  { key }: MaxAgeKey,
  { workflowName, readList, clockMs }: FoundWrites,
): { last: AtRun | undefined; future: AtRun | undefined } {
  const writeList = readList.flatMap(({ entry, mainLog }) =>
    (mainLog?.writeAtMsListByKey.get(`${workflowName}:${key}`) ?? []).map((atMs) => ({
      atMs,
      runId: entry.run_id,
    })),
  );
  const latestCredibleMs = clockMs + CLOCK_SKEW_TOLERANCE_MS;
  return {
    last: newest(writeList.filter(({ atMs }) => atMs <= latestCredibleMs)),
    future: newest(writeList.filter(({ atMs }) => atMs > latestCredibleMs)),
  };
}

function gapsOf({ entry, lastActiveAtMs = Infinity, mainLog }: ReadRun): EvidenceGap[] {
  const gapList: readonly { reason: MissingEvidence; untilMs?: number }[] = mainLog?.gapList ?? [
    { reason: MISSING_EVIDENCE.LOG_UNREADABLE },
  ];
  return gapList.map(({ reason, untilMs = lastActiveAtMs }) => ({
    reason,
    atMs: untilMs,
    runId: entry.run_id,
  }));
}

function iso(atMs: number): string {
  return new Date(atMs).toISOString();
}

type KeyAge = Omit<KeyHealth, 'key' | 'maxAgeMs'>;

/** The age of a key no recorded run wrote: at least as old as the first of them. */
function ageOfUnwritten(maxAgeMs: number, ageMs: number): KeyAge {
  return ageMs > maxAgeMs
    ? { ageMs, ageIsMinimum: true, noRecordedWrite: true, stale: true }
    : { missingEvidence: MISSING_EVIDENCE.NOT_WRITTEN_YET };
}

/** The age of a key with no proven write inside `maxAgeMs`. */
function ageWithoutFreshWrite(
  { maxAgeMs }: MaxAgeKey,
  { readList, unreadUntilMs = -Infinity, firstStartedAtMs, nowMs }: FreshnessFacts,
  lastWriteAtMs = -Infinity,
): KeyAge {
  const gap = newest(readList.flatMap(gapsOf));
  if (gap !== undefined && nowMs - gap.atMs <= maxAgeMs) {
    return { missingEvidence: gap.reason, missingInRunId: gap.runId };
  }
  const maybeWrittenUntilMs = Math.max(gap?.atMs ?? -Infinity, unreadUntilMs);
  if (maybeWrittenUntilMs > lastWriteAtMs) {
    return { ageMs: nowMs - maybeWrittenUntilMs, ageIsMinimum: true, stale: true };
  }
  if (lastWriteAtMs !== -Infinity) {
    return { ageMs: nowMs - lastWriteAtMs, stale: true };
  }
  return ageOfUnwritten(maxAgeMs, nowMs - firstStartedAtMs);
}

function unprovenWriteOf(
  { key }: MaxAgeKey,
  { workflowName, readList }: FreshnessFacts,
  lastWriteAtMs = -Infinity,
): AtRun | undefined {
  return newest(
    readList.flatMap(({ entry, mainLog }) => {
      const atMs = mainLog?.unprovenWriteAtMsByKey.get(`${workflowName}:${key}`);
      return atMs !== undefined && atMs > lastWriteAtMs ? [{ atMs, runId: entry.run_id }] : [];
    }),
  );
}

/** The write that keeps the age of a key from being told, when no proven one is fresh. */
function doubtfulWrite(
  { maxAgeMs }: MaxAgeKey,
  nowMs: number,
  future: AtRun | undefined,
  unproven: AtRun | undefined,
): Pick<KeyHealth, 'missingEvidence' | 'missingInRunId'> | undefined {
  if (future !== undefined) {
    return { missingEvidence: MISSING_EVIDENCE.WRITE_IN_FUTURE, missingInRunId: future.runId };
  }
  return unproven !== undefined && nowMs - unproven.atMs <= maxAgeMs
    ? { missingEvidence: MISSING_EVIDENCE.WRITE_NOT_PROVEN, missingInRunId: unproven.runId }
    : undefined;
}

export function judgeKey(key: MaxAgeKey, facts: FreshnessFacts): KeyHealth {
  const { last, future } = writesOf(key, facts);
  const lastWrite =
    last === undefined ? {} : { lastWriteAt: iso(last.atMs), writtenByRunId: last.runId };
  if (last !== undefined && facts.nowMs - last.atMs <= key.maxAgeMs) {
    return { ...key, ...lastWrite, ageMs: Math.max(0, facts.nowMs - last.atMs), stale: false };
  }
  const unproven = unprovenWriteOf(key, facts, last?.atMs);
  return {
    ...key,
    ...lastWrite,
    ...(unproven === undefined ? {} : { unprovenWriteAt: iso(unproven.atMs) }),
    ...(doubtfulWrite(key, facts.nowMs, future, unproven) ??
      ageWithoutFreshWrite(key, facts, last?.atMs)),
  };
}

/**
 * Whether the log of a run that was last active at `activeUntilMs` can still matter
 * to `key`, given the later runs read so far. The first run too old to make the key
 * fresh is worth one read, to tell when the key was last written.
 */
export function needsEarlierRun(
  key: MaxAgeKey,
  { nowMs, ...found }: FoundWrites & Pick<FreshnessFacts, 'nowMs'>,
  activeUntilMs: number,
): boolean {
  const { last } = writesOf(key, found);
  if (last !== undefined) {
    return activeUntilMs > last.atMs;
  }
  const isTooOld = (atMs: number): boolean => nowMs - atMs > key.maxAgeMs;
  const [, ...earlierList] = found.readList;
  return !isTooOld(activeUntilMs) || !earlierList.some(({ lastActiveAtMs = Infinity }) => isTooOld(lastActiveAtMs));
}
