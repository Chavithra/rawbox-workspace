/**
 * The data behind `workspace health`: is each workflow of a workspace doing its
 * job, and if not, why? This module gathers the facts from the documents, the
 * registry and the logs; `./health-rules.ts` judges them.
 */

import path from 'node:path';

import { getErrorMessage } from '../utils/error.js';
import { probeProcess, type ProbeFn } from '../utils/pid-probe.js';
import { resolveKeyTable } from '../workflow/key-table.js';
import { loadWorkflowFile } from '../workflow/load-workflow.js';
import type { Workflow } from '../workflow/workflow-types.js';
import { resolveWorkspaceWorkflowPath } from '../workspace/workflow-path.js';
import type { Workspace } from '../workspace/workspace-types.js';
import {
  HEALTH_VERDICT,
  judgeWorkflow,
  neverRunWorkflow,
  overallVerdict,
  type HealthVerdict,
  type LatestRun,
  type WorkflowHealth,
} from './health-rules.js';
import {
  needsEarlierRun,
  type FreshnessFacts,
  type MaxAgeKey,
  type ReadRun,
} from './key-freshness.js';
import { listRegistryEntries } from './registry-read.js';
import { readErrorLog, readMainLog, type ErrorLogEvidence } from './run-evidence.js';
import type { RunRegistryEntry } from './types.js';
import { listWorkflowRuns, type RecordedRun } from './workflow-runs.js';

export interface WorkspaceHealth {
  readonly workspace: string;
  readonly targetFolder: string;
  /** The instant every age is counted to. */
  readonly generatedAt: string;
  readonly verdict: HealthVerdict;
  /** One entry per `workflowPathList` item, in its order. */
  readonly workflowList: readonly WorkflowHealth[];
}

export interface WorkspaceHealthTarget {
  readonly workspace: Pick<Workspace, 'name' | 'workflowPathList'>;
  /** The workspace document's path: workflow paths are relative to its folder. */
  readonly workspacePath: string;
  /** Already resolved, see `resolveTargetFolder`. */
  readonly targetFolder: string;
}

export interface WorkspaceHealthOptions {
  /** Epoch milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Defaults to the real {@link probeProcess}. */
  readonly probe?: ProbeFn;
}

/** What every workflow of one call shares. */
interface HealthContext {
  readonly target: WorkspaceHealthTarget;
  readonly entryList: readonly RunRegistryEntry[];
  readonly nowMs: number;
  readonly now: () => number;
  readonly probe: ProbeFn;
}

function maxAgeKeyListOf(workflow: Workflow): MaxAgeKey[] {
  return resolveKeyTable(workflow.storage).entryList.flatMap(({ key, maxAgeMs }) =>
    maxAgeMs === undefined ? [] : [{ key, maxAgeMs }],
  );
}

async function readMainLogOf(run: RecordedRun): Promise<ReadRun & { readonly logError?: string }> {
  try {
    return { ...run, mainLog: await readMainLog(run.entry) };
  } catch (error) {
    return { ...run, mainLog: undefined, logError: getErrorMessage(error) };
  }
}

const NO_STEP_ERRORS: ErrorLogEvidence = { stepsFailed: 0, lastStepError: undefined };

async function readLatestRun(latest: RecordedRun): Promise<LatestRun> {
  const { logError, ...run } = await readMainLogOf(latest);
  try {
    return { run, errorLog: await readErrorLog(latest.entry), logError };
  } catch (error) {
    return { run, errorLog: NO_STEP_ERRORS, logError: logError ?? getErrorMessage(error) };
  }
}

const activeUntil = ({ lastActiveAtMs = Infinity }: RecordedRun): number => lastActiveAtMs;

/** Reads the logs of earlier runs, the last active first, only as long as one can matter. */
async function readFreshness(
  workflowName: string,
  maxAgeKeyList: readonly MaxAgeKey[],
  latest: ReadRun,
  earlierList: readonly RecordedRun[],
  { nowMs, now }: HealthContext,
): Promise<FreshnessFacts> {
  const readList = [latest];
  // The others are in order already. One that does not tell when it ended may matter always.
  const unreadList = [
    ...earlierList.filter(({ lastActiveAtMs }) => lastActiveAtMs === undefined),
    ...earlierList.filter(({ lastActiveAtMs }) => lastActiveAtMs !== undefined),
  ];
  let next: RecordedRun | undefined;
  while ((next = unreadList[0]) !== undefined) {
    const found = { workflowName, readList, nowMs, clockMs: now() };
    const untilMs = activeUntil(next);
    if (!maxAgeKeyList.some((key) => needsEarlierRun(key, found, untilMs))) {
      break;
    }
    readList.push(await readMainLogOf(next));
    unreadList.shift();
  }
  return {
    workflowName,
    readList,
    unreadUntilMs: next && activeUntil(next),
    firstStartedAtMs: Math.min(
      ...[latest, ...earlierList].map(({ entry }) => Date.parse(entry.started_at)),
    ),
    nowMs,
    clockMs: now(),
  };
}

function unloadedWorkflow(workflowPath: string, loadError: string): WorkflowHealth {
  return {
    workflowPath,
    loadError,
    verdict: HEALTH_VERDICT.UNKNOWN,
    reasonList: [`the workflow document does not load: ${loadError}`],
    warningList: [],
    keyList: [],
  };
}

/** The workflow, or why it does not load. */
export async function loadWorkflow(
  workspacePath: string,
  workflowPath: string,
): Promise<Workflow | { readonly loadError: string }> {
  const fullPath = resolveWorkspaceWorkflowPath(path.dirname(workspacePath), workflowPath);
  try {
    const loaded = await loadWorkflowFile(fullPath, workflowPath);
    return loaded.isErr() ? { loadError: loaded.error.message } : loaded.value;
  } catch (error) {
    return { loadError: getErrorMessage(error) };
  }
}

async function readWorkflowHealth(
  workflowPath: string,
  context: HealthContext,
): Promise<WorkflowHealth> {
  const workflow = await loadWorkflow(context.target.workspacePath, workflowPath);
  if ('loadError' in workflow) {
    return unloadedWorkflow(workflowPath, workflow.loadError);
  }

  const { target, entryList, probe } = context;
  const { name: workflowName } = workflow;
  const maxAgeKeyList = maxAgeKeyListOf(workflow);
  const [latestRun, ...earlierList] = await listWorkflowRuns(entryList, {
    targetFolder: target.targetFolder,
    workspace: target.workspace.name,
    workflow: workflowName,
    probe,
  });
  if (latestRun === undefined) {
    return { workflowPath, ...neverRunWorkflow(workflowName, maxAgeKeyList) };
  }
  const latest = await readLatestRun(latestRun);
  const freshness = await readFreshness(
    workflowName,
    maxAgeKeyList,
    latest.run,
    earlierList,
    context,
  );
  return { workflowPath, ...judgeWorkflow({ maxAgeKeyList, latest, freshness }) };
}

/**
 * Judges every workflow of a workspace on its latest run, and on when its runs last
 * wrote the keys that declare `maxAgeMs`. Read-only.
 *
 * A workflow document that does not load, or a log that cannot be read, is
 * reported on its own workflow. Rejects only when the run registry itself
 * cannot be read, since then nothing is known about any of them.
 */
export async function readWorkspaceHealth(
  target: WorkspaceHealthTarget,
  { now = Date.now, probe = probeProcess }: WorkspaceHealthOptions = {},
): Promise<WorkspaceHealth> {
  const { workspace, targetFolder } = target;
  // Read first: a write logged while this runs is then merely age 0.
  const nowMs = now();
  const context = { target, entryList: await listRegistryEntries(targetFolder), nowMs, now, probe };

  const workflowList: WorkflowHealth[] = [];
  for (const workflowPath of workspace.workflowPathList) {
    workflowList.push(await readWorkflowHealth(workflowPath, context));
  }

  return {
    workspace: workspace.name,
    targetFolder,
    generatedAt: new Date(nowMs).toISOString(),
    verdict: overallVerdict(workflowList.map(({ verdict }) => verdict)),
    workflowList,
  };
}
