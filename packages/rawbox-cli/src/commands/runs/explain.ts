/**
 * `runs explain <run-id> <step>` — prints which earlier steps and storage keys led
 * to one step execution. No rule of what wrote what lives here: `explainStep`
 * answers, and this lays it out.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  EXPLAIN_DEFAULT_DEPTH,
  explainStep,
  formatDurationMs,
  type ExplainedInput,
  type ExplainedStep,
  type InputSource,
  type NotExpandedReason,
  type SeedSource,
  type StepExplanation,
  type StepSource,
  type UnknownSource,
  type UnknownSourceReason,
} from '@rawbox/runner/observe';
import { ensureEpipeGuard } from '../../render/terminal-sink.js';
import { colourStatus } from '../../runs/format.js';
import { locateRun } from '../../runs/scan.js';
import { getErrorMessage } from '../../utils/error.js';
import type { ExitCode } from '../../utils/exit.js';
import { numericOptionProblem } from '../../utils/numeric-options.js';

interface RunsExplainOptions {
  iteration?: number;
  depth?: number;
  output?: 'text' | 'json';
  cwd?: string;
}

const UNKNOWN_SOURCE_PHRASE: Record<UnknownSourceReason, string> = {
  queue: 'the key is a queue, which is not traced',
  'key-kind-unknown': 'nothing tells whether the key is a queue',
  'no-run-plan': 'a log has no run.plan, which says which step uses which key',
  'owner-run-not-found': 'the workflow that owns the key has no recorded run from before the read',
  'never-written': 'no log that remains shows a write',
  'log-trimmed': 'log rotation deleted the events that may show the write',
  'log-unreadable': 'a log could not be read',
  'log-damaged': 'a damaged line of a log may hide the write',
  'no-step-events': 'a log has no step events (logs.steps is off), so a step may have written it unseen',
  'log-incomplete': 'a log lacks events of steps that ran, and one may show the write',
  'values-not-recorded': 'several writes are possible, and the logs do not record their values',
  'value-mismatch': 'every write it could have read wrote another value',
};

const NOT_EXPANDED_PHRASE: Record<NotExpandedReason, string> = {
  'depth-limit': 'raise --depth',
  'already-on-path': 'same step as above',
};

/** Longer values are cut in text only. */
const VALUE_LENGTH_MAX = 60;

/** Where the keys line up, unless a value is longer. */
const KEY_COLUMN_MAX = 40;

const INDENT = '  ';

function valueText(value: unknown): string {
  // A string of characters, so that none is cut in half.
  const characterList = [...JSON.stringify(value)];
  return characterList.length <= VALUE_LENGTH_MAX
    ? characterList.join('')
    : `${characterList.slice(0, VALUE_LENGTH_MAX).join('')}… (${characterList.length} characters)`;
}

const stepName = ({ workflow, label, index, iteration }: ExplainedStep): string =>
  `${workflow} › ${label ?? `step-${index}`} #${iteration}`;

/** Only the time of day when it is that of the explained step. */
function timeText(iso: string, rootIso: string): string {
  const [day, time = ''] = iso.split('T');
  return rootIso.startsWith(`${day}T`) ? time.replace('Z', '') : iso;
}

function certaintyText({ valueConfirmed, ambiguous }: StepSource | SeedSource): string {
  const basis = valueConfirmed ? 'inferred' : 'inferred from time alone';
  return ambiguous ? `${basis}, another write may be the one read` : basis;
}

function unknownText({ reason, runId, error }: UnknownSource): string {
  const detail = [runId, error].filter((part) => part !== undefined).join(': ');
  return `source unknown: ${UNKNOWN_SOURCE_PHRASE[reason]}${detail === '' ? '' : ` (${detail})`}`;
}

/** What fits after the key. A step gets lines of its own instead. */
function sourceText(source: InputSource, rootIso: string): string {
  switch (source.kind) {
    case 'step':
      return '';
    case 'seed':
      return pc.dim(
        `${INDENT} seeded at ${timeText(source.seededAt, rootIso)} in ${source.runId} (${certaintyText(source)})`,
      );
    case 'unknown':
      return pc.yellow(`${INDENT} ${unknownText(source)}`);
  }
}

function writerLines(source: StepSource, rootIso: string): string[] {
  const { step, binding, writtenAt } = source;
  const failure = binding === 'error' ? ', which failed,' : '';
  const { notExpanded } = step;
  const note =
    notExpanded === undefined ? '' : ` [inputs not shown: ${NOT_EXPANDED_PHRASE[notExpanded]}]`;
  return [
    `written by ${pc.bold(stepName(step))}${failure} at ${timeText(writtenAt, rootIso)} ` +
      pc.dim(`in ${step.runId} (${certaintyText(source)})${note}`),
    ...inputLines(step, rootIso),
  ];
}

const assignmentText = (input: ExplainedInput): string =>
  `${input.field} = ${'value' in input ? valueText(input.value) : '(not recorded)'}`;

function inputLines({ inputList = [] }: ExplainedStep, rootIso: string): string[] {
  const width = Math.min(
    KEY_COLUMN_MAX,
    Math.max(0, ...inputList.map((input) => assignmentText(input).length)),
  );
  return inputList
    .flatMap((input) => {
      const { key, source } = input;
      const keyText = key === undefined ? '' : `${INDENT} ${pc.cyan(`◄ ${key}`)}`;
      return [
        // Padded before colouring, so escape codes do not count as width.
        `${assignmentText(input).padEnd(width)}${keyText}${sourceText(source, rootIso)}`,
        ...(source.kind === 'step'
          ? writerLines(source, rootIso).map((line) => INDENT + line)
          : []),
      ];
    })
    .map((line) => INDENT + line);
}

function resultLines({ output = {}, error = {} }: ExplainedStep): string[] {
  return [
    ...Object.entries(output).map(([field, value]) => `→ ${field} = ${valueText(value)}`),
    ...Object.entries(error).map(([field, value]) => pc.red(`✗ ${field} = ${valueText(value)}`)),
  ].map((line) => INDENT + line);
}

function outcomeText(outcome: ExplainedStep['outcome']): string {
  return outcome === 'unfinished' ? pc.yellow(outcome) : colourStatus(outcome);
}

function renderText({ step }: StepExplanation): string {
  const { operation, outcome, durationMs, startedAt, runId } = step;
  const headList = [
    pc.bold(stepName(step)),
    operation,
    outcomeText(outcome),
    durationMs === undefined ? undefined : formatDurationMs(durationMs),
    startedAt,
    runId,
  ];
  return [
    headList.filter((part) => part !== undefined).join(`${INDENT} `),
    ...resultLines(step),
    ...inputLines(step, startedAt),
  ].join('\n');
}

/** To stderr, so that stdout only ever holds an explanation. */
function fail(message: string): ExitCode {
  p.log.error(pc.red(message), { output: process.stderr });
  return 1;
}

export async function runsExplainCommand(
  runId: string,
  step: string,
  { iteration, depth = EXPLAIN_DEFAULT_DEPTH, output, cwd = process.cwd() }: RunsExplainOptions = {},
): Promise<ExitCode> {
  ensureEpipeGuard();

  const problem = numericOptionProblem([
    ['--iteration', iteration, { integer: true, min: 0 }],
    ['--depth', depth, { integer: true, min: 1 }],
  ]);
  if (problem !== undefined) {
    return fail(problem);
  }

  const located = await locateRun(runId, cwd);
  if (located.isErr()) {
    return fail(located.error);
  }
  const { entry: run, targetFolder } = located.value;

  try {
    const explained = await explainStep({ targetFolder, run, step, iteration }, { depth });
    if (explained.isErr()) {
      return fail(explained.error.message);
    }
    const explanation = explained.value;
    console.log(
      output === 'json' ? JSON.stringify(explanation, null, 2) : renderText(explanation),
    );
    return 0;
  } catch (error) {
    return fail(`Failed to explain the step: ${getErrorMessage(error)}`);
  }
}
