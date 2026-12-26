/**
 * `runs tail <run-id> [-f]` — prints (and optionally follows) a run's NDJSON
 * log without the caller ever needing to know its path
 * (OBSERVABILITY.md, "CLI surfaces").
 *
 * "Its path" is a sequence of segments when the run rotated
 * (`@rawbox/runner`'s `observe/log-segments.ts`), and this command walks it the same way
 * `workspace logs -f` does — through the one enumerator, so `runs tail` cannot
 * end up showing only the run's oldest file. What it does *not* do is parse:
 * bytes are written through verbatim, malformed lines included, which is the
 * difference between this command and `workspace logs`.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';

import { openCommandOutput } from '../../render/terminal-sink.js';
import { loadRunEntry } from '../../runs/scan.js';
import {
  INITIAL_SEGMENT_CURSOR,
  readNewSegmentBytes,
  type SegmentCursor,
} from '@rawbox/runner/observe';
import type { ExitCode } from '../../utils/exit.js';
import { sleep } from '../../utils/sleep.js';

interface RunsTailOptions {
  /** `-f`/`--follow`: keep printing appended lines until the process is stopped. */
  follow?: boolean;
  cwd?: string;
  /** Where output goes. Defaults to `process.stdout.write`; tests capture instead. */
  write?: (text: string) => void;
  /** How often `--follow` polls for new bytes. */
  pollIntervalMs?: number;
  /**
   * Test seam: bounds how many polls `--follow` performs before returning,
   * instead of looping until the process is killed.
   */
  maxPolls?: number;
}

export async function runsTailCommand(
  runId: string,
  options: RunsTailOptions = {},
): Promise<ExitCode> {
  const cwd = options.cwd ?? process.cwd();
  const { write, isClosed } = openCommandOutput(options.write);

  const entryResult = await loadRunEntry(runId, cwd);
  if (entryResult.isErr()) {
    p.log.error(pc.red(entryResult.error));
    return 1;
  }
  const entry = entryResult.value;

  const logFilePath = entry.log_path;
  let cursor: SegmentCursor = INITIAL_SEGMENT_CURSOR;

  const printNewContent = async (): Promise<void> => {
    const result = await readNewSegmentBytes(logFilePath, cursor);
    cursor = result.cursor;
    for (const chunk of result.chunkList) {
      if (chunk.text.length > 0) {
        write(chunk.text);
      }
    }
  };

  await printNewContent();

  if (!options.follow) {
    return 0;
  }

  const pollIntervalMs = options.pollIntervalMs ?? 250;
  let pollCount = 0;
  // No `maxPolls`: follows until the process is stopped (Ctrl+C) or stdout's
  // pipe closes, the conventional `tail -f` contract. Tests bound this with
  // `maxPolls`.
  while (!isClosed() && (options.maxPolls === undefined || pollCount < options.maxPolls)) {
    await sleep(pollIntervalMs);
    await printNewContent();
    pollCount += 1;
  }
  return 0;
}
