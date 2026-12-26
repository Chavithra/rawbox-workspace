/** Reading the log of one run segment by segment, with a position for every line. */

import fs from 'node:fs/promises';

import { RUN_EVENT } from '../events/event-types.js';
import { listLogSegments } from './log-segments.js';
import { parseEventLine, readLinesFrom } from './log-summary.js';
import type { TraceLine } from './explain-rules.js';
import type { LogRecord } from './step-tracer.js';
import type { RunRegistryEntry } from './types.js';

/** A position is the segment's place in the list, then the offset in that segment. */
const SEGMENT_SPAN = 2 ** 40;

export function segmentOf(position: number): number {
  return Math.floor(position / SEGMENT_SPAN);
}

/**
 * One run and its log, as its segments were when it was opened: a roll while it is
 * read moves no position.
 */
export interface RunLog {
  readonly entry: RunRegistryEntry;
  readonly segmentList: readonly string[];
}

export async function openRunLog(entry: RunRegistryEntry): Promise<RunLog> {
  return { entry, segmentList: await listLogSegments(entry.log_path) };
}

/** When the log was last written to: no event in it is later. Throws when it is not there. */
export async function lastWrittenMs(logPath: string): Promise<number> {
  const segmentPath = (await listLogSegments(logPath)).at(-1) ?? logPath;
  return (await fs.stat(segmentPath)).mtimeMs;
}

/** Two runs may log to one file (`--log-file`), so not every event in a run's log is its own. */
export function isLoggedBy(
  { run_id: runId }: LogRecord,
  entry: Pick<RunRegistryEntry, 'run_id'>,
): boolean {
  return runId === undefined || runId === entry.run_id;
}

/** A roll is the file's, whichever run made it. */
function isOfRun(event: LogRecord, entry: RunRegistryEntry): boolean {
  return isLoggedBy(event, entry) || event['event'] === RUN_EVENT.LOG_ROTATE;
}

const NEWLINE = 0x0a;
const BACKWARD_CHUNK_BYTES = 64 * 1024;

/** The lines of a file, the last one first. It reads no further back than it is asked to. */
async function* readLinesBackward(filePath: string): AsyncGenerator<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    let position = (await handle.stat()).size;
    /** The end of the line that the bytes before `position` begin. */
    let lineEndList: Buffer[] = [];
    while (position > 0) {
      let rest = Buffer.alloc(Math.min(position, BACKWARD_CHUNK_BYTES));
      position -= rest.length;
      await handle.read(rest, 0, rest.length, position);
      for (let at = rest.lastIndexOf(NEWLINE); at !== -1; at = rest.lastIndexOf(NEWLINE)) {
        yield Buffer.concat([rest.subarray(at + 1), ...lineEndList]).toString('utf-8');
        lineEndList = [];
        rest = rest.subarray(0, at);
      }
      lineEndList.unshift(rest);
    }
    yield Buffer.concat(lineEndList).toString('utf-8');
  } finally {
    await handle.close();
  }
}

/** How far back a run's last event is looked for: other runs may have logged far more since. */
const LAST_EVENT_SEARCH_LENGTH = 8 * 1024 * 1024;

/**
 * When a run last logged anything. This reads the log from its end, so one line will do
 * unless other runs log to the same file. `undefined` when the event is not found near
 * the end. Throws when the log cannot be read.
 */
export async function lastEventMs(entry: RunRegistryEntry): Promise<number | undefined> {
  let searchedLength = 0;
  // A run never goes back to an earlier segment.
  for (const segmentPath of (await listLogSegments(entry.log_path)).reverse()) {
    for await (const line of readLinesBackward(segmentPath)) {
      const event = parseEventLine(line);
      const atMs = Date.parse(String(event?.['ts']));
      if (event !== undefined && !Number.isNaN(atMs) && isLoggedBy(event, entry)) {
        return atMs;
      }
      searchedLength += line.length;
      if (searchedLength > LAST_EVENT_SEARCH_LENGTH) {
        return undefined;
      }
    }
  }
  return undefined;
}

/** What a line of the log says; `undefined` for one to skip. */
function traceLineOf(
  { text, isTerminated }: { readonly text: string; readonly isTerminated: boolean },
  position: number,
  entry: RunRegistryEntry,
): TraceLine | undefined {
  const event = parseEventLine(text);
  const atMs = Date.parse(String(event?.['ts']));
  if (event !== undefined && !Number.isNaN(atMs)) {
    return isOfRun(event, entry) ? { position, event, atMs } : undefined;
  }
  // A line cut short at the end was still being written: nothing followed it.
  return isTerminated && text.trim() !== '' ? { position } : undefined;
}

/** The lines of a log from the start of one segment, oldest first. Throws when it cannot be read. */
export async function* readTrace(
  { entry, segmentList }: RunLog,
  fromSegment = 0,
): AsyncGenerator<TraceLine> {
  for (let segment = fromSegment; segment < segmentList.length; segment += 1) {
    for await (const line of readLinesFrom(segmentList[segment]!, 0)) {
      const traceLine = traceLineOf(line, segment * SEGMENT_SPAN + line.endOffset, entry);
      if (traceLine !== undefined) {
        yield traceLine;
      }
    }
  }
}

async function firstEventMs(log: RunLog, segment: number): Promise<number> {
  for await (const { atMs } of readTrace(log, segment)) {
    if (atMs !== undefined) {
      return atMs;
    }
  }
  return Infinity;
}

/** The last segment that begins no later than `atMs`. */
export async function segmentAt(log: RunLog, atMs: number): Promise<number> {
  let segment = log.segmentList.length - 1;
  while (segment > 0 && (await firstEventMs(log, segment)) > atMs) {
    segment -= 1;
  }
  return segment;
}
