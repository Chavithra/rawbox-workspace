/**
 * The segments of one log file, from the writing side: which one is live, which
 * are old enough to delete.
 *
 * One run's log is one or more **segments** — `<run-id>.ndjson`,
 * `<run-id>.1.ndjson`, … The scheme is fixed by `workspace/logs.ts`
 * ({@link LogRotate}) and spelled by `workspace/log-segment-path.ts`, which
 * `@rawbox/cli`'s readers import so that writer and reader cannot drift. The
 * rules that matter here: **segment 0 is the oldest**, numbering runs forward so
 * the highest-numbered segment is the live one, and a segment is **never
 * renamed, truncated or reopened** once superseded.
 */

import fsSync from 'node:fs';
import path from 'node:path';

import { getErrorMessage } from '../utils/error.js';
import { segmentIndexListOf, segmentPathFor } from '../workspace/log-segment-path.js';

/** True when the file's last byte ends a line. `size` must be above 0. */
function endsWithNewline(filePath: string, size: number): boolean {
  const fd = fsSync.openSync(filePath, 'r');
  try {
    const lastByte = Buffer.alloc(1);
    fsSync.readSync(fd, lastByte, 0, 1, size - 1);
    return lastByte[0] === 0x0a;
  } finally {
    fsSync.closeSync(fd);
  }
}

/**
 * Every segment of `logPath` on disk, ascending, or segment 0 alone when there
 * is none.
 *
 * An unreadable directory counts as "no segments known". Failing the run over a
 * directory listing would violate the sinks' whole contract.
 */
function discoverSegments(logPath: string): number[] {
  let entryList: string[];
  try {
    entryList = fsSync.readdirSync(path.dirname(logPath));
  } catch {
    return [0];
  }
  const indexList = segmentIndexListOf(entryList, logPath);
  return indexList.length > 0 ? indexList : [0];
}

export class SegmentSequence {
  /** Ascending, never empty once discovered; the last one is live. */
  private indexList: number[] | undefined;
  /** Deletion is best-effort, and one broken directory must not shout per roll. */
  private unlinkFailureReported = false;

  /**
   * @param filePath - Segment 0's path — the name the run registry's `log_path`
   *   records.
   * @param maxFiles - How many segments survive, the live one included.
   */
  constructor(
    private readonly filePath: string,
    private readonly maxFiles: number,
  ) {}

  /**
   * The segment being appended to.
   *
   * A log directory may already hold segments of this path (a crashed run), and
   * appending continues in the **highest** one. The directory is read once, on
   * first use, so a log that never receives a line costs nothing.
   */
  get live(): number {
    return this.known().at(-1) ?? 0;
  }

  /** Opens the live segment for appending. Throws what the filesystem throws. */
  openLive(): { readonly fd: number; readonly bytes: number } {
    const segmentPath = segmentPathFor(this.filePath, this.live);
    const fd = fsSync.openSync(segmentPath, 'a');
    const bytes = fsSync.fstatSync(fd).size;
    if (bytes > 0 && !endsWithNewline(segmentPath, bytes)) {
      // A crash mid-write left a torn final line; the next event must not be
      // glued onto it.
      fsSync.writeSync(fd, '\n');
      return { fd, bytes: bytes + 1 };
    }
    return { fd, bytes };
  }

  /**
   * Makes the next segment the live one. Its file is created by the next
   * {@link openLive}.
   *
   * @returns The segment just superseded.
   */
  advance(): number {
    const sealed = this.live;
    this.known().push(sealed + 1);
    return sealed;
  }

  /**
   * Deletes the oldest segments until `maxFiles` remain, never the live one —
   * so `maxFiles: 1` keeps the file being written. Must be called once the live
   * segment is on disk, so the run never has zero segments.
   *
   * A segment whose unlink failed is forgotten anyway: retrying it on every roll
   * would report the same broken directory for the rest of the run.
   *
   * @returns The segments actually unlinked, ascending — normally at most one.
   */
  retireOldest(): number[] {
    const retiredList = this.known().splice(
      0,
      Math.max(0, this.known().length - Math.max(1, this.maxFiles)),
    );
    return retiredList.filter((index) => this.unlink(index));
  }

  private known(): number[] {
    this.indexList ??= discoverSegments(this.filePath);
    return this.indexList;
  }

  private unlink(index: number): boolean {
    try {
      fsSync.unlinkSync(segmentPathFor(this.filePath, index));
      return true;
    } catch (error) {
      if (!this.unlinkFailureReported) {
        this.unlinkFailureReported = true;
        console.error(
          `[rawbox] failed to retire an old log segment of "${this.filePath}", ` +
            `keeping it: ${getErrorMessage(error)}`,
        );
      }
      return false;
    }
  }
}
