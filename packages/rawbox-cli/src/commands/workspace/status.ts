/**
 * `workspace status [path] [--watch [ms]] [--output json]` — one snapshot of
 * the whole system: every workflow the workspace document lists, its latest
 * run's liveness/age/log-tail, and a compact storage panel
 * (OBSERVABILITY.md, "CLI surfaces").
 *
 * `path` is resolved by `../../workspace/document-target.js`: a workspace
 * document, its directory, or omitted for the current directory.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';

import { getErrorMessage } from '../../utils/error.js';
import { createLatestRunSummarizer, formatDurationMs } from '@rawbox/runner/observe';
import { colourStatus, renderTable, stepsCell } from '../../runs/format.js';
import type { ProbeFn } from '@rawbox/runner';
import { probeProcess } from '@rawbox/runner';
import { resolveWorkspaceDocumentTarget } from '../../workspace/document-target.js';
import { openCommandOutput } from '../../render/terminal-sink.js';
import { numericOptionProblem } from '../../utils/numeric-options.js';
import {
  buildWorkspaceStatusSnapshot,
  type WorkspaceStatusSnapshot,
} from '../../workspace/status.js';
import type { ExitCode } from '../../utils/exit.js';
import { sleep } from '../../utils/sleep.js';

interface WorkspaceStatusOptions {
  output?: 'text' | 'json';
  /** `--watch`: re-render on an interval instead of printing once. */
  watch?: boolean;
  /** Poll period in milliseconds, active only alongside `watch`. Defaults to 2000. */
  watchIntervalMs?: number;
  cwd?: string;
  probe?: ProbeFn;
  /** Test seam: bounds how many renders `--watch` performs before returning. */
  maxPolls?: number;
  /** Whether `--watch` clears the screen between renders. Default `true`; tests set `false`. */
  clearScreen?: boolean;
}

const DEFAULT_WATCH_INTERVAL_MS = 2000;

type WorkflowStatus = WorkspaceStatusSnapshot['workflowList'][number];

/**
 * The `LAST EVENT` cell. When the tail's last line is a `run.heartbeat` —
 * "alive, blocked in a long step" rather than "just did something" — this
 * renders the step and how long it has been running instead of the bare
 * `run.heartbeat @<ts>` a generic render would show, which is the one piece
 * of information `workspace status` exists to surface here
 * (OBSERVABILITY.md, "`run.heartbeat`").
 */
function lastEventCell(run: WorkflowStatus['latestRun']): string {
  if (run === undefined || run.lastEvent === undefined) {
    return '-';
  }
  if (run.heartbeat !== undefined) {
    return `in ${run.heartbeat.stepLabel} for ${formatDurationMs(run.heartbeat.inFlightMs)}`;
  }
  return `${run.lastEvent.event} @${run.lastEvent.ts}`;
}

function lastErrorCell(run: WorkflowStatus['latestRun']): string {
  return run?.lastError?.message ?? '-';
}

/** One row of the workflow table: the latest run's cells, or why there is none. */
function workflowRow(workflow: WorkflowStatus): string[] {
  const run = workflow.latestRun;
  if (run === undefined) {
    return [
      workflow.workflowName,
      workflow.nameResolved ? 'never run' : pc.red('invalid document'),
      '-',
      '-',
      '-',
      workflow.loadError ?? '-',
    ];
  }
  return [
    workflow.workflowName,
    colourStatus(run.displayStatus),
    run.age,
    lastEventCell(run),
    stepsCell(run.steps.ok, run.steps.ok + run.steps.failed),
    lastErrorCell(run),
  ];
}

/** The `STORAGE` section: warnings, then either why there is no state or one table per workflow. */
function storageLines(snapshot: WorkspaceStatusSnapshot): string[] {
  const lineList: string[] = [pc.bold('STORAGE')];
  for (const warning of snapshot.storageWarningList ?? []) {
    lineList.push(pc.yellow(`  warning: ${warning}`));
  }
  if (snapshot.storageUnavailable !== undefined) {
    lineList.push(`  (no storage state yet: ${snapshot.storageUnavailable})`);
    return lineList;
  }
  if (snapshot.storage.length === 0) {
    lineList.push('  (no keys written yet)');
    return lineList;
  }
  for (const workflowStorage of snapshot.storage) {
    lineList.push(`  ${pc.cyan(workflowStorage.workflow)}:`);
    if (workflowStorage.keyList.length === 0) {
      lineList.push('    (no keys)');
      continue;
    }
    const storageRows: string[][] = [
      ['KEY', 'STRATEGY', 'SIZE (bytes)', 'DEPTH'],
      ...workflowStorage.keyList.map((key) => [
        key.key,
        key.strategy,
        String(key.valueSizeBytes),
        key.fifo !== undefined ? String(key.fifo.depth) : '-',
      ]),
    ];
    for (const line of renderTable(storageRows).split('\n')) {
      lineList.push(`    ${line}`);
    }
  }
  return lineList;
}

/** Renders `snapshot` as the plain-text panel — one call per render, watch or not. */
function renderText(snapshot: WorkspaceStatusSnapshot): string {
  const rows: string[][] = [
    ['WORKFLOW', 'STATUS', 'AGE', 'LAST EVENT', 'STEPS', 'LAST ERROR'],
    ...snapshot.workflowList.map(workflowRow),
  ];
  return [
    `Workspace ${pc.cyan(`"${snapshot.workspace}"`)} — ${snapshot.targetFolder}`,
    pc.dim(`generated ${snapshot.generatedAt}`),
    '',
    renderTable(rows),
    '',
    ...storageLines(snapshot),
  ].join('\n');
}

export async function workspaceStatusCommand(
  pathArg: string | undefined,
  options: WorkspaceStatusOptions = {},
): Promise<ExitCode> {
  // Before anything is printed, so `workspace status … | head` cannot crash.
  const { isClosed } = openCommandOutput();

  const optionProblem = numericOptionProblem([
    ['--watch', options.watchIntervalMs, { integer: true, min: 1 }],
  ]);
  if (optionProblem !== undefined) {
    p.log.error(pc.red(optionProblem));
    return 1;
  }

  const targetResult = await resolveWorkspaceDocumentTarget(
    'workspace status',
    pathArg,
    options.cwd ?? process.cwd(),
  );
  if (targetResult.isErr()) {
    p.log.error(pc.red(targetResult.error));
    return 1;
  }

  const probe = options.probe ?? probeProcess;
  const buildOptions = { probe, summarize: createLatestRunSummarizer() };
  const renderOnce = (): Promise<ExitCode> =>
    renderSnapshotOnce(targetResult.value, buildOptions, options.output);

  if (!options.watch) {
    return await renderOnce();
  }
  return await watchStatus(renderOnce, options, isClosed);
}

/** Builds one snapshot and prints it as JSON or text. */
async function renderSnapshotOnce(
  target: Parameters<typeof buildWorkspaceStatusSnapshot>[0],
  buildOptions: Parameters<typeof buildWorkspaceStatusSnapshot>[1],
  output: WorkspaceStatusOptions['output'],
): Promise<ExitCode> {
  let snapshot: WorkspaceStatusSnapshot;
  try {
    snapshot = await buildWorkspaceStatusSnapshot(target, buildOptions);
  } catch (error) {
    p.log.error(pc.red(`Failed to build workspace status: ${getErrorMessage(error)}`));
    return 1;
  }

  console.log(output === 'json' ? JSON.stringify(snapshot, null, 2) : renderText(snapshot));
  return 0;
}

/** `--watch`: renders every interval until a render fails, the pipe closes or `maxPolls` is reached. */
async function watchStatus(
  renderOnce: () => Promise<ExitCode>,
  options: WorkspaceStatusOptions,
  isClosed: () => boolean,
): Promise<ExitCode> {
  const { watchIntervalMs: intervalMs = DEFAULT_WATCH_INTERVAL_MS, maxPolls = Infinity } = options;
  let pollIndex = 0;
  // No `maxPolls`: re-renders until the process is stopped (Ctrl+C) or the
  // pipe closes, the same open-ended contract `runs tail --follow`/`store
  // watch` use. Tests bound this.
  while (!isClosed() && pollIndex < maxPolls) {
    if (pollIndex > 0 && options.clearScreen !== false) {
      // Clear + redraw, no TUI library — resets the terminal (`\x1Bc`) so
      // each render replaces the last rather than scrolling.
      process.stdout.write('\x1Bc');
    }
    const renderCode = await renderOnce();
    if (renderCode !== 0) {
      return renderCode;
    }
    pollIndex += 1;

    if (pollIndex < maxPolls) {
      await sleep(intervalMs);
    }
  }
  return 0;
}
