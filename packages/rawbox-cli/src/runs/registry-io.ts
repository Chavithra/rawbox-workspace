/**
 * Writing `<resolved target folder>/runs/<run-id>.json` — the run registry
 * files OBSERVABILITY.md, "The run registry" specifies. Reading them is
 * `@rawbox/runner/observe`'s job.
 *
 * No locking, by design: each file is owned by exactly one process (the one
 * running it) for writes.
 */

import fsSync from 'node:fs';
import path from 'node:path';

import { writeFileAtomicSync } from '@rawbox/runner';
import { parseRegistryEntry, type RunRegistryEntry } from '@rawbox/runner/observe';

import { getErrorMessage } from '../utils/error.js';

/**
 * Writes a brand-new registry entry, creating `runs/` if needed.
 *
 * Synchronous and best-effort, like `ndjson-file-sink.ts`'s writes: called at
 * CLI entry, before the run's own event stream exists, so there is nowhere
 * to route a failure but a console warning — an unwritable registry must
 * never be what stops a run.
 */
export function writeRegistryEntrySync(filePath: string, entry: RunRegistryEntry): boolean {
  try {
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomicSync(filePath, `${JSON.stringify(entry, null, 2)}\n`);
    return true;
  } catch (error) {
    console.error(
      `[rawbox] failed to write run registry entry "${filePath}": ${getErrorMessage(error)}`,
    );
    return false;
  }
}

/**
 * Reads, transforms and rewrites one registry entry — the shape
 * `createRunRegistrySink` (`registry-sink.ts`) needs for each lifecycle
 * transition. Synchronous, matching the `RunEventSink.emit` contract
 * (`sink.ts`: "synchronous and must not throw").
 *
 * A read/parse failure (the file went missing, or a concurrent `runs prune`
 * deleted it) is reported and skipped rather than thrown — losing one status
 * transition must never fail the run it describes.
 */
export function updateRegistryEntrySync(
  filePath: string,
  update: (entry: RunRegistryEntry) => RunRegistryEntry,
): boolean {
  try {
    const entry = parseRegistryEntry(filePath, fsSync.readFileSync(filePath, 'utf-8'));
    if (entry === undefined) {
      throw new Error('not a valid run registry entry');
    }
    writeFileAtomicSync(filePath, `${JSON.stringify(update(entry), null, 2)}\n`);
    return true;
  } catch (error) {
    console.error(
      `[rawbox] failed to update run registry entry "${filePath}": ${getErrorMessage(error)}`,
    );
    return false;
  }
}
