/**
 * `workspace health [path] [--output json]` — prints what
 * `readWorkspaceHealth` judged and exits with its verdict. No health rule lives
 * here: verdicts, reasons and warnings are shown as they come.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  HEALTH_VERDICT,
  readWorkspaceHealth,
  type HealthVerdict,
  type WorkflowHealth,
  type WorkspaceHealth,
} from '@rawbox/runner/observe';
import { probeProcess, type ProbeFn } from '@rawbox/runner';

import { ensureEpipeGuard } from '../../render/terminal-sink.js';
import type { ExitCode } from '../../utils/exit.js';
import { getErrorMessage } from '../../utils/error.js';
import { resolveWorkspaceDocumentTarget } from '../../workspace/document-target.js';

interface WorkspaceHealthCommandOptions {
  output?: 'text' | 'json';
  cwd?: string;
  probe?: ProbeFn;
}

/** How each verdict is reported. The text output lists them in this order. */
const VERDICT_REPORT: Record<
  HealthVerdict,
  { readonly exitCode: ExitCode; readonly colour: (text: string) => string }
> = {
  [HEALTH_VERDICT.UNHEALTHY]: { exitCode: 2, colour: pc.red },
  [HEALTH_VERDICT.UNKNOWN]: { exitCode: 3, colour: pc.yellow },
  [HEALTH_VERDICT.HEALTHY]: { exitCode: 0, colour: pc.green },
};

const FAILURE_EXIT_CODE: ExitCode = 1;

export const HEALTH_EXIT_CODE_HELP =
  `Exit code: ${VERDICT_REPORT.healthy.exitCode} healthy, ` +
  `${VERDICT_REPORT.unhealthy.exitCode} unhealthy, ${VERDICT_REPORT.unknown.exitCode} unknown, ` +
  `${FAILURE_EXIT_CODE} the command itself failed.`;

const VERDICT_ORDER = Object.keys(VERDICT_REPORT);
const VERDICT_WIDTH = Math.max(...VERDICT_ORDER.map((verdict) => verdict.length));

const nameOf = ({ workflowName, workflowPath }: WorkflowHealth): string =>
  workflowName ?? workflowPath;

/** The lines of one reason or warning; those after its first are indented further. */
function itemLines(mark: string, text: string): string[] {
  const [first, ...rest] = text.trimEnd().split(/\r?\n/);
  return [`${mark}${first}`, ...rest.map((line) => `  ${line}`)];
}

function workflowLines(workflow: WorkflowHealth, nameWidth: number): string[] {
  const { verdict, reasonList, warningList } = workflow;
  const lineList = [
    ...reasonList.flatMap((reason) => itemLines('', reason)),
    ...warningList.flatMap((warning) => itemLines('! ', warning).map((line) => pc.yellow(line))),
  ];
  // Padded before colouring, so escape codes do not count as width.
  const head = `  ${VERDICT_REPORT[verdict].colour(verdict.padEnd(VERDICT_WIDTH))}  ${nameOf(workflow).padEnd(nameWidth)}  `;
  const indent = ' '.repeat(2 + VERDICT_WIDTH + 2 + nameWidth + 2);
  return lineList.map((line, index) => `${index === 0 ? head : indent}${line}`);
}

function renderText({ workspace, verdict, workflowList }: WorkspaceHealth): string {
  const nameWidth = Math.max(0, ...workflowList.map((workflow) => nameOf(workflow).length));
  // A stable sort: document order stays within each verdict.
  const sortedList = [...workflowList].sort(
    (a, b) => VERDICT_ORDER.indexOf(a.verdict) - VERDICT_ORDER.indexOf(b.verdict),
  );
  const bodyList =
    sortedList.length === 0
      ? ['  the workspace lists no workflows']
      : sortedList.flatMap((workflow) => workflowLines(workflow, nameWidth));
  return [
    `${VERDICT_REPORT[verdict].colour(verdict.toUpperCase())}  ${workspace}`,
    '',
    ...bodyList,
  ].join('\n');
}

/**
 * Resolves once everything written to stdout has left the process, or the pipe
 * has closed: the CLI ends a non-zero exit with `process.exit`, which would
 * otherwise cut off what a pipe has not taken yet.
 */
function stdoutFlushed(): Promise<void> {
  return new Promise((resolve) => process.stdout.write('', () => resolve()));
}

/** To stderr, so that stdout only ever holds a health report. */
function fail(message: string): ExitCode {
  p.log.error(pc.red(message), { output: process.stderr });
  return FAILURE_EXIT_CODE;
}

export async function workspaceHealthCommand(
  pathArg: string | undefined,
  options: WorkspaceHealthCommandOptions = {},
): Promise<ExitCode> {
  ensureEpipeGuard();

  const targetResult = await resolveWorkspaceDocumentTarget(
    'workspace health',
    pathArg,
    options.cwd ?? process.cwd(),
  );
  if (targetResult.isErr()) {
    return fail(targetResult.error);
  }
  const { workspaceDoc, workspaceDocPath, targetFolder } = targetResult.value;

  let health: WorkspaceHealth;
  try {
    health = await readWorkspaceHealth(
      { workspace: workspaceDoc, workspacePath: workspaceDocPath, targetFolder },
      { probe: options.probe ?? probeProcess },
    );
  } catch (error) {
    return fail(`Failed to read workspace health: ${getErrorMessage(error)}`);
  }

  console.log(options.output === 'json' ? JSON.stringify(health, null, 2) : renderText(health));
  await stdoutFlushed();
  return VERDICT_REPORT[health.verdict].exitCode;
}
