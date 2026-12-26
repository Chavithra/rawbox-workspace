/**
 * Finding one recorded run from its id alone (OBSERVABILITY.md, "CLI
 * surfaces") — what lets `runs show`, `runs tail` and `runs explain` work with
 * no `--workspace`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result } from 'neverthrow';

import { isValidRunId } from '@rawbox/runner';

import { getErrorMessage } from '../utils/error.js';
import { findTargetSubdirs } from '../workspace/target-scan.js';
import { readRegistryEntry, type RunRegistryEntry } from '@rawbox/runner/observe';

/**
 * Finds `<some .rawbox found under rootDir>/runs/<runId>.json`, or
 * `undefined` if no such file exists under any `.rawbox` reachable from
 * `rootDir`.
 */
export async function findRunRegistryFile(
  runId: string,
  rootDir: string,
): Promise<string | undefined> {
  if (!isValidRunId(runId)) {
    return undefined;
  }
  const hitList = await findTargetSubdirs(rootDir, 'runs');
  for (const hit of hitList) {
    const candidate = path.join(hit.subdir, `${runId}.json`);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Not under this workspace's runs/ directory — keep looking.
    }
  }
  return undefined;
}

/** A recorded run and the target folder that holds it. */
interface LocatedRun {
  readonly entry: RunRegistryEntry;
  readonly targetFolder: string;
}

/** Run `runId`, searched for under `cwd`. An `Err` is a sentence for the user. */
export async function locateRun(
  runId: string,
  cwd: string,
): Promise<Result<LocatedRun, string>> {
  let registryFilePath: string | undefined;
  try {
    registryFilePath = await findRunRegistryFile(runId, cwd);
  } catch (error) {
    return err(`Failed to search for run "${runId}": ${getErrorMessage(error)}`);
  }

  if (registryFilePath === undefined) {
    return err(`No run registry entry found for "${runId}" under ${cwd}.`);
  }

  const entry = await readRegistryEntry(registryFilePath);
  // `<targetFolder>/runs/<runId>.json`
  const targetFolder = path.dirname(path.dirname(registryFilePath));
  return entry === undefined
    ? err(`Run registry entry "${registryFilePath}" could not be read.`)
    : ok({ entry, targetFolder });
}

/** Only the registry entry of {@link locateRun}. */
export async function loadRunEntry(
  runId: string,
  cwd: string,
): Promise<Result<RunRegistryEntry, string>> {
  return (await locateRun(runId, cwd)).map(({ entry }) => entry);
}
