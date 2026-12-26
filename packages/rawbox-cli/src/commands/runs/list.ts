/**
 * `runs list [workspace]` — every run this project (or, with an explicit
 * `workspace`, one workspace) has recorded, with crash detection
 * (OBSERVABILITY.md, "CLI surfaces").
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';
import { ok, err, type Result } from 'neverthrow';

import { getErrorMessage } from '../../utils/error.js';
import { resolveStoreTarget } from '../../store/target.js';
import {
  listRegistryEntries,
  classifyDisplayStatus,
  formatDurationMs,
  type DisplayStatus,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';
import { colourStatus, formatAge, renderTable, stepsCell } from '../../runs/format.js';
import type { ProbeFn } from '@rawbox/runner';
import { probeProcess } from '@rawbox/runner';
import { findTargetSubdirs } from '../../workspace/target-scan.js';
import type { ExitCode } from '../../utils/exit.js';

interface RunsListOptions {
  /**
   * The workspace whose runs to list, resolved exactly like `store list`'s
   * `<workspace>` argument (`../../store/target.js`'s `resolveStoreTarget`):
   * a workspace document, a directory holding exactly one, or a bare name
   * under a discovered data root. Omitted: scans project-wide from `cwd`.
   */
  workspace?: string;
  output?: 'text' | 'json';
  /** Test seam — overrides the real pid liveness probe. */
  probe?: ProbeFn;
  /** Test seam — overrides `process.cwd()` for the project-wide scan. */
  cwd?: string;
}

interface ListedRun extends RunRegistryEntry {
  displayStatus: DisplayStatus;
}

async function collectEntries(options: RunsListOptions): Promise<Result<RunRegistryEntry[], string>> {
  const cwd = options.cwd ?? process.cwd();
  try {
    if (options.workspace !== undefined) {
      // `resolveStoreTarget` rather than a bare "treat it as a document path":
      // it accepts a directory holding exactly one workspace document too, the
      // way `workspace status` and `store list` already do — and it *errors*
      // on a directory holding none, instead of silently listing no runs.
      const resolved = await resolveStoreTarget(options.workspace, cwd);
      if (resolved.isErr()) {
        return err(resolved.error);
      }
      return ok(await listRegistryEntries(resolved.value.targetFolder));
    }

    const hitList = await findTargetSubdirs(cwd, 'runs');
    const perTargetFolder = await Promise.all(
      hitList.map((hit) => listRegistryEntries(hit.targetFolder)),
    );
    return ok(perTargetFolder.flat());
  } catch (error) {
    return err(getErrorMessage(error));
  }
}

export async function runsListCommand(options: RunsListOptions = {}): Promise<ExitCode> {
  const probe = options.probe ?? probeProcess;

  const entryResult = await collectEntries(options);
  if (entryResult.isErr()) {
    p.log.error(pc.red(`Failed to list runs: ${entryResult.error}`));
    return 1;
  }
  const entryList = entryResult.value;

  const listedList: ListedRun[] = entryList
    .map((entry) => ({ ...entry, displayStatus: classifyDisplayStatus(entry, probe) }))
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));

  if (options.output === 'json') {
    console.log(JSON.stringify(listedList, null, 2));
    return 0;
  }

  if (listedList.length === 0) {
    p.log.info('No runs found.');
    return 0;
  }

  const rows: string[][] = [
    ['RUN ID', 'WORKFLOW', 'STATUS', 'AGE', 'DURATION', 'STEPS'],
    ...listedList.map((entry) => [
      entry.run_id,
      entry.workflow,
      colourStatus(entry.displayStatus),
      formatAge(entry.started_at),
      entry.duration_ms !== undefined ? formatDurationMs(entry.duration_ms) : '-',
      stepsCell(
        entry.steps_total !== undefined ? entry.steps_total - (entry.steps_failed ?? 0) : undefined,
        entry.steps_total,
      ),
    ]),
  ];

  console.log(renderTable(rows));
  return 0;
}
