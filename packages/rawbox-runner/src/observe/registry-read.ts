/**
 * Reading `<resolved target folder>/runs/<run-id>.json` — the run registry
 * files OBSERVABILITY.md, "The run registry" specifies. `@rawbox/cli`'s
 * `runs/registry-io.ts` writes them.
 *
 * No locking, by design: each file is written by exactly one process (the one
 * running it), and every reader (`runs list/show/tail/prune`) opens it
 * read-only, best-effort. A corrupt or half-written entry is skipped rather
 * than thrown, matching the framework's existing "observation must never fail
 * on a damaged artifact" posture (`../events/ndjson-file-sink.ts`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { Compile } from 'typebox/compile';

import { isValidRunId } from '../tool/run-workflow.js';
import { getErrorCode, isNotFound } from '../utils/error.js';
import { RunRegistryEntry as RunRegistryEntrySchema, type RunRegistryEntry } from './types.js';

/** The subdirectory of a resolved target folder holding registry entries. */
const RUNS_SUBDIR = 'runs';

/** `<targetFolder>/runs`. */
export function runsDirFor(targetFolder: string): string {
  return path.join(targetFolder, RUNS_SUBDIR);
}

/** `<targetFolder>/runs/<runId>.json`. */
export function registryFilePathFor(targetFolder: string, runId: string): string {
  return path.join(runsDirFor(targetFolder), `${runId}.json`);
}

const entryValidator = Compile(RunRegistryEntrySchema);

/**
 * The entry in `raw`, or `undefined` when it is not a registry entry for
 * `filePath`. `run_id` must equal the file's own name: readers build paths from
 * it (`runs prune` deletes `runs/<run_id>.json`), so it may only ever name
 * the file it came from.
 */
export function parseRegistryEntry(filePath: string, raw: string): RunRegistryEntry | undefined {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!entryValidator.Check(document)) {
    return undefined;
  }
  if (document.run_id !== path.basename(filePath, '.json') || !isValidRunId(document.run_id)) {
    return undefined;
  }
  if (Number.isNaN(Date.parse(document.started_at))) {
    return undefined;
  }
  return document as RunRegistryEntry;
}

/** Reads one registry entry, or `undefined` if it is missing or not a valid entry. */
export async function readRegistryEntry(
  filePath: string,
): Promise<RunRegistryEntry | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return undefined;
  }
  return parseRegistryEntry(filePath, raw);
}

/**
 * Every registry entry under one target folder's `runs/` directory.
 *
 * An empty list when the directory does not exist yet — a workspace that has
 * never run a workflow — rather than an error. Anything else in its place is one.
 */
export async function listRegistryEntries(targetFolder: string): Promise<RunRegistryEntry[]> {
  const dir = runsDirFor(targetFolder);
  let fileList: string[];
  try {
    fileList = await fs.readdir(dir);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
    return [];
  }

  const entryList: RunRegistryEntry[] = [];
  for (const file of fileList) {
    if (!file.endsWith('.json')) {
      continue;
    }
    const entry = await readRegistryEntry(path.join(dir, file));
    if (entry) {
      entryList.push(entry);
    }
  }
  return entryList;
}
