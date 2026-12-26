/** The recorded runs of one workflow, the latest first. */

import type { ProbeFn } from '../utils/pid-probe.js';
import { classifyDisplayStatus } from './classify.js';
import { readRegistryEntry, registryFilePathFor } from './registry-read.js';
import { lastEventMs } from './run-log.js';
import { DISPLAY_STATUS, type DisplayStatus, type RunRegistryEntry } from './types.js';

export interface RecordedRun {
  readonly entry: RunRegistryEntry;
  readonly status: DisplayStatus;
  /**
   * The run did nothing after this instant: `Infinity` while it is live, and
   * `undefined` when neither its entry nor the end of its log tells.
   */
  readonly lastActiveAtMs: number | undefined;
}

export interface WorkflowRunsQuery {
  readonly targetFolder: string;
  /** Workspaces may share a target folder, and name their workflows alike. */
  readonly workspace: string;
  readonly workflow: string;
  readonly probe: ProbeFn;
}

async function lastActiveAtMsOf(
  entry: RunRegistryEntry,
  status: DisplayStatus,
): Promise<number | undefined> {
  if (status === DISPLAY_STATUS.RUNNING || status === DISPLAY_STATUS.BOOTSTRAPPING) {
    return Infinity;
  }
  const endedAtMs = Date.parse(String(entry.ended_at));
  if (!Number.isNaN(endedAtMs)) {
    return endedAtMs;
  }
  // A crashed run never said when it ended.
  return lastEventMs(entry).catch(() => undefined);
}

async function recordedRunOf(
  listedEntry: RunRegistryEntry,
  { targetFolder, probe }: WorkflowRunsQuery,
): Promise<RecordedRun> {
  let entry = listedEntry;
  let status = classifyDisplayStatus(entry, probe);
  if (status === DISPLAY_STATUS.CRASHED) {
    // The run may have ended normally since its entry was read.
    entry = (await readRegistryEntry(registryFilePathFor(targetFolder, entry.run_id))) ?? entry;
    status = classifyDisplayStatus(entry, probe);
  }
  return { entry, status, lastActiveAtMs: await lastActiveAtMsOf(entry, status) };
}

/** By latest activity, not by `started_at`: a resumed run keeps the one it had. */
function compareLatestFirst(a: RecordedRun, b: RecordedRun): number {
  const [startedA, startedB] = [Date.parse(a.entry.started_at), Date.parse(b.entry.started_at)];
  const [activeA, activeB] = [a.lastActiveAtMs ?? startedA, b.lastActiveAtMs ?? startedB];
  // Two live runs are both active now, and `Infinity - Infinity` is no order.
  return activeA === activeB ? startedB - startedA : activeB - activeA;
}

/** Live runs first, then the one that was active last. */
export async function listWorkflowRuns(
  entryList: readonly RunRegistryEntry[],
  query: WorkflowRunsQuery,
): Promise<RecordedRun[]> {
  const runList: RecordedRun[] = [];
  for (const entry of entryList) {
    if (entry.workspace === query.workspace && entry.workflow === query.workflow) {
      runList.push(await recordedRunOf(entry, query));
    }
  }
  return runList.sort(compareLatestFirst);
}
