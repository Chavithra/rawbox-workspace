/**
 * A short summary of a run's NDJSON log — event counts, the last event, the
 * last error — for `runs show <run-id>` (OBSERVABILITY.md, "CLI surfaces").
 *
 * Read-only and line-oriented: this never touches the registry's own status,
 * only the file the run itself wrote
 * (`../events/`'s `createNdjsonFileSink`). A malformed or half-written line — a run killed
 * mid-`appendFileSync` — is skipped, never thrown, matching the log format's
 * own "one bad line breaks only that line" posture.
 *
 * "The file" is a sequence of segments for a run that rotated, and both
 * summaries below read all of them through the one enumerator
 * (`./log-segments.js`). This is not cosmetic: `eventCounts` and
 * `stepsOk`/`stepsFailed` are whole-run totals that `runs show` and
 * `workspace status` print as such, so reading only `<run_id>.ndjson` would
 * under-report them with no indication anything was missing — and `lastEvent`
 * would be stale by a whole segment, which for `workspace status`'s "what is
 * this run doing right now" is the wrong answer rather than a partial one.
 */

import fsSync from 'node:fs';

import { isNotFound } from '../utils/error.js';
import { isPlainObject } from '../utils/guards.js';
import { listLogSegments } from './log-segments.js';
import type { RunRegistryEntry } from './types.js';

/** The last error-shaped line of a run's error log, reduced to what a summary needs. */
export interface RunLastError {
  ts?: string;
  event?: string;
  message: string;
}

export interface RunLogSummary {
  /** How many lines of the main log parsed as JSON, per `event` kind. */
  eventCounts: Record<string, number>;
  /** Total parseable lines — `sum(eventCounts)`, kept alongside it for convenience. */
  totalEvents: number;
  /** The last successfully parsed line of the main log. */
  lastEvent?: Record<string, unknown>;
  /** The last line of the error log, when one exists and is readable. */
  lastError?: RunLastError;
  /** `false` when the main log could not be opened at all (never written, or removed). */
  readable: boolean;
  /**
   * How many step executions succeeded — used by `workspace status`
   * (OBSERVABILITY.md, "CLI surfaces"). Taken from `run.end`'s
   * `steps_total - steps_failed` when a `run.end` was found; counted directly
   * from `step.end outcome: "ok"` lines otherwise. See the long comment in
   * `summarizeRunLog` for why those two are the same number and why the
   * `run.end` figure is still preferred.
   */
  stepsOk: number;
  /**
   * How many step executions failed. Taken from `run.end`'s `steps_failed`
   * when one was found; counted from `step.end outcome: "error"` lines
   * otherwise.
   */
  stepsFailed: number;
}

/** One line of a log as an event record; `undefined` for anything that is not a JSON object. */
export function parseEventLine(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function messageOf(event: Record<string, unknown>): string {
  if (typeof event['message'] === 'string') {
    return event['message'];
  }
  const errorField = event['error'];
  if (isPlainObject(errorField) && typeof errorField['message'] === 'string') {
    return errorField['message'];
  }
  try {
    return JSON.stringify(event);
  } catch {
    return String(event);
  }
}

const NEWLINE = 0x0a;

interface FileLine {
  readonly text: string;
  /** The file offset just past this line. */
  readonly endOffset: number;
  /** False for the rest of the file after its last newline. */
  readonly isTerminated: boolean;
}

/** The lines of a file, from byte `start`. The last one may still lack its newline, or be empty. */
export async function* readLinesFrom(
  filePath: string,
  start: number,
): AsyncGenerator<FileLine> {
  let pending: Buffer = Buffer.alloc(0);
  let endOffset = start;
  for await (const chunk of fsSync.createReadStream(filePath, { start }) as AsyncIterable<Buffer>) {
    pending = Buffer.concat([pending, chunk]);
    let lineStart = 0;
    let newlineAt = pending.indexOf(NEWLINE);
    while (newlineAt !== -1) {
      endOffset += newlineAt + 1 - lineStart;
      yield {
        text: pending.toString('utf-8', lineStart, newlineAt),
        endOffset,
        isTerminated: true,
      };
      lineStart = newlineAt + 1;
      newlineAt = pending.indexOf(NEWLINE, lineStart);
    }
    pending = pending.subarray(lineStart);
  }
  yield {
    text: pending.toString('utf-8'),
    endOffset: endOffset + pending.length,
    isTerminated: false,
  };
}

/**
 * Reads the events appended to one log since the last call, segment by segment.
 *
 * It streams, so a segment of any size is read in constant memory, and remembers
 * a byte offset rather than a leftover: a line cut short is read again, whole,
 * next time. A cut line that already parses is complete but for its newline, so
 * it counts at once.
 */
export class EventFollower {
  private segmentPath: string | undefined;
  private offset = 0;

  /** @param isIgnored - Which read errors end a segment quietly instead of throwing. */
  constructor(
    private readonly logPath: string,
    private readonly isIgnored: (error: unknown) => boolean,
  ) {}

  async *readNew(): AsyncGenerator<Record<string, unknown>> {
    const segmentList = await listLogSegments(this.logPath);
    // Rotation deletes from the low end, so when the segment last read is gone,
    // every surviving one is newer than it.
    const resumeAt = segmentList.findIndex((segmentPath) => segmentPath === this.segmentPath);
    for (const segmentPath of segmentList.slice(Math.max(resumeAt, 0))) {
      if (segmentPath !== this.segmentPath) {
        this.segmentPath = segmentPath;
        this.offset = 0;
      }
      try {
        yield* this.readSegment(segmentPath);
      } catch (error) {
        if (!this.isIgnored(error)) throw error;
      }
    }
  }

  private async *readSegment(segmentPath: string): AsyncGenerator<Record<string, unknown>> {
    for await (const line of readLinesFrom(segmentPath, this.offset)) {
      const event = parseEventLine(line.text);
      // The offset moves only past events, so a line still being written is read again.
      if (event !== undefined) {
        this.offset = line.endOffset;
        yield event;
      }
    }
  }
}

/** What walking a run's events accumulates, before `run.end` is allowed to override the step counts. */
interface LogTally {
  eventCounts: Record<string, number>;
  totalEvents: number;
  lastEvent: Record<string, unknown> | undefined;
  stepsOk: number;
  stepsFailed: number;
  /**
   * The last `run.end` carrying numeric `steps_total`/`steps_failed`. There
   * should only ever be one, but a hand-built or corrupted fixture could carry
   * more; taking the last-seen one matches this file's posture of degrading
   * gracefully. A `run.end` without those numbers reads as "fall back to
   * counting", not as an error.
   */
  runEndSteps: { total: number; failed: number } | undefined;
}

function addEventToTally(tally: LogTally, event: Record<string, unknown>): void {
  const kind = typeof event['event'] === 'string' ? event['event'] : 'unknown';
  tally.totalEvents += 1;
  tally.eventCounts[kind] = (tally.eventCounts[kind] ?? 0) + 1;
  tally.lastEvent = event;
  if (kind === 'step.end') {
    // This counting pass is the fallback for a run that never wrote a
    // `run.end` — still running, or dead without one (OBSERVABILITY.md: a
    // missing `run.end` means "the process died", not "the run failed", and
    // that is exactly the case a summary must still answer for). It has the
    // rotation flaw the module header warns about in miniature: a `step.end`
    // from a segment since retired by `logs.rotate.maxFiles` is gone from
    // this count. `run.end`'s own totals were computed by the producer over
    // the *whole* run before any segment could be unlinked, which is why they
    // are preferred whenever present.
    if (event['outcome'] === 'error') {
      tally.stepsFailed += 1;
    } else if (event['outcome'] === 'ok') {
      tally.stepsOk += 1;
    }
  } else if (kind === 'run.end') {
    const total = event['steps_total'];
    const failed = event['steps_failed'];
    if (typeof total === 'number' && typeof failed === 'number') {
      tally.runEndSteps = { total, failed };
    }
  }
}

/**
 * `run.end`'s `steps_total`/`steps_failed` (`event-types.ts`, `RunEndEvent`)
 * are authoritative when present: the producer accumulates them over every
 * `step.end` it ever emitted, so they survive rotation untouched.
 *
 * `stepsOk = total - failed` is only correct because a `step.end` never
 * carries `outcome: "interrupted"`: `event-types.ts` gives `step.end` the
 * two-value `Outcome` (`ok` | `error`) and reserves `interrupted` for
 * `run.end` alone — an in-flight step abandoned by an operator interrupt gets
 * no `step.end` at all. If `step.end` ever gains a third outcome this
 * subtraction becomes wrong silently; the fix is for the producer to publish
 * `steps_ok` on `run.end` rather than to keep deriving it here.
 */
function stepCountsOf(tally: LogTally): { stepsOk: number; stepsFailed: number } {
  if (tally.runEndSteps === undefined) {
    return { stepsOk: tally.stepsOk, stepsFailed: tally.stepsFailed };
  }
  return {
    stepsOk: tally.runEndSteps.total - tally.runEndSteps.failed,
    stepsFailed: tally.runEndSteps.failed,
  };
}

export function lastErrorOf(raw: Record<string, unknown>): RunLastError {
  return {
    ...(typeof raw['ts'] === 'string' ? { ts: raw['ts'] } : {}),
    ...(typeof raw['event'] === 'string' ? { event: raw['event'] } : {}),
    message: messageOf(raw),
  };
}

/**
 * A run's summary, kept up to date: each {@link refresh} reads only what the log
 * gained since the last one, so watching a run costs the same however long its
 * log is.
 *
 * Once `logs.rotate.maxFiles` deletes a segment, this still counts the events it
 * read there, where a fresh read no longer can.
 */
export class RunLogFollower {
  private readonly tally: LogTally = {
    eventCounts: {},
    totalEvents: 0,
    lastEvent: undefined,
    stepsOk: 0,
    stepsFailed: 0,
    runEndSteps: undefined,
  };
  private readonly mainLog: EventFollower;
  private readonly errorLog: EventFollower | undefined;
  private lastErrorRaw: Record<string, unknown> | undefined;

  /**
   * @param logFilePath - The run's main NDJSON log — segment 0's path, which is
   *   the registry's `log_path`; every segment of it is read, oldest-first.
   * @param errorLogFilePath - The run's filtered error log, when the registry
   *   entry names one. Its own absence (never written — a run with no
   *   failures) is not an error. Its segments are enumerated independently of
   *   the main log's.
   */
  constructor(logFilePath: string, errorLogFilePath?: string) {
    // An unreadable main log is reported as `readable: false`, not thrown.
    this.mainLog = new EventFollower(logFilePath, () => true);
    this.errorLog = errorLogFilePath ? new EventFollower(errorLogFilePath, isNotFound) : undefined;
  }

  async refresh(): Promise<RunLogSummary> {
    // Oldest segment first, so `lastEvent` ends up being the newest event of the
    // newest segment, and a `run.end` in a later segment than some of its
    // `step.end`s is still seen before the totals are read.
    for await (const event of this.mainLog.readNew()) {
      addEventToTally(this.tally, event);
    }
    for await (const event of this.errorLog?.readNew() ?? []) {
      this.lastErrorRaw = event;
    }

    const { eventCounts, totalEvents, lastEvent } = this.tally;
    return {
      eventCounts: { ...eventCounts },
      totalEvents,
      ...(lastEvent === undefined ? {} : { lastEvent }),
      ...(this.lastErrorRaw === undefined ? {} : { lastError: lastErrorOf(this.lastErrorRaw) }),
      readable: totalEvents > 0,
      ...stepCountsOf(this.tally),
    };
  }
}

/** One full read of a run's log. */
export async function summarizeRunLog(
  logFilePath: string,
  errorLogFilePath?: string,
): Promise<RunLogSummary> {
  return new RunLogFollower(logFilePath, errorLogFilePath).refresh();
}

/** Summarises one workflow's latest run. */
export type SummarizeLatestRun = (entry: RunRegistryEntry) => Promise<RunLogSummary>;

/**
 * A summariser that remembers how far it read, for a caller asking again and
 * again. It keeps one run per workflow, so a newer run replaces the older one.
 */
export function createLatestRunSummarizer(): SummarizeLatestRun {
  const latestByWorkflow = new Map<string, { runId: string; follower: RunLogFollower }>();
  return (entry) => {
    let latest = latestByWorkflow.get(entry.workflow);
    if (latest?.runId !== entry.run_id) {
      latest = {
        runId: entry.run_id,
        follower: new RunLogFollower(entry.log_path, entry.error_log_path),
      };
      latestByWorkflow.set(entry.workflow, latest);
    }
    return latest.follower.refresh();
  };
}
