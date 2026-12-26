/**
 * The data behind `runs explain`: which earlier steps and storage keys led to the
 * result of one step execution, across workflows. This module finds and reads the
 * logs; `./explain-rules.ts` decides which write each input came from.
 *
 * Bindings come from `run.plan` and values from step events, never from a workflow
 * document, which may have changed since. The one thing asked elsewhere is whether
 * a key is a queue (`./key-kind.ts`).
 */

import { err, ok, type Result } from 'neverthrow';

import { RUN_EVENT } from '../events/event-types.js';
import { stepLabel } from '../events/step-label.js';
import { getErrorMessage } from '../utils/error.js';
import {
  SourceCollector,
  chooseSource,
  isWrittenByStep,
  planStepListOf,
  possibleCandidates,
  wasVisible,
  type Candidate,
  type LoggedValue,
  type PlanStep,
  type SourceQuery,
  type Span,
} from './explain-rules.js';
import {
  NOT_EXPANDED,
  STEP_NOT_FOUND,
  UNKNOWN_SOURCE,
  type ExplainedInput,
  type ExplainedStep,
  type InputSource,
  type StepExplanation,
  type StepNotFound,
  type StepNotFoundReason,
  type UnknownSource,
  type UnknownSourceReason,
} from './explain-types.js';
import { createKeyKindReader, type ReadKeyKind } from './key-kind.js';
import { listRegistryEntries } from './registry-read.js';
import {
  lastWrittenMs,
  openRunLog,
  readTrace,
  segmentAt,
  segmentOf,
  type RunLog,
} from './run-log.js';
import { ProcessWatch, StepTracer, type LogRecord, type StepExecution } from './step-tracer.js';
import { RUN_STATUS, type RunRegistryEntry } from './types.js';

/**
 * Enough to cross the three workflows of a chain that observes, decides and acts,
 * and to list what the first of them read. Each level can read more logs, and
 * multiplies the lines by the number of inputs.
 */
export const EXPLAIN_DEFAULT_DEPTH = 3;

/** How long a read may have taken when the event before it is not in the log. */
const UNSEEN_READ_MS = 1000;

/** A file's time may lag behind the clock its events were stamped with. */
const FILE_TIME_LAG_MS = 1000;

export interface ExplainStepTarget {
  /** Already resolved, see `resolveTargetFolder`. */
  readonly targetFolder: string;
  readonly run: RunRegistryEntry;
  /** The step's label or, if no step has that label, its index. */
  readonly step: string;
  /** Defaults to the latest execution of the step. */
  readonly iteration?: number | undefined;
}

export interface ExplainStepOptions {
  /** How many steps deep to list inputs, the explained one included. */
  readonly depth?: number;
}

// -- One execution -------------------------------------------------------------

interface FoundExecution {
  readonly run: RunRegistryEntry;
  /** Absent when the log has no `run.plan`. */
  readonly planStepList: readonly PlanStep[] | undefined;
  readonly execution: StepExecution;
}

/** When the step's inputs were read. */
function readSpanOf({ run, execution: { start, end } }: FoundExecution): Span {
  const runId = run.run_id;
  if (start !== undefined) {
    const { position, atMs: latestMs, readAfterMs = latestMs - UNSEEN_READ_MS } = start;
    return { runId, position, earliestMs: readAfterMs, latestMs };
  }
  // An execution without its start has an end, and began `durationMs` before it.
  const { position, atMs, durationMs } = end!;
  const latestMs = atMs - durationMs;
  return { runId, position, earliestMs: latestMs - UNSEEN_READ_MS, latestMs };
}

function loggedInputOf({ start }: StepExecution, field: string): LoggedValue {
  const input = start?.input;
  return input !== undefined && Object.hasOwn(input, field) ? { value: input[field] } : undefined;
}

/** Each input field and the key it is bound to, if the plan says. */
function inputKeyListOf({ planStepList, execution }: FoundExecution): [string, string | undefined][] {
  const planStep = planStepList?.find(({ index }) => index === execution.step.index);
  return planStep === undefined
    ? Object.keys(execution.start?.input ?? {}).map((field) => [field, undefined])
    : Object.entries(planStep.input);
}

const isoOf = (ms: number): string => new Date(ms).toISOString();

type StepFacts = Omit<ExplainedStep, 'inputList' | 'notExpanded'>;

function stepFactsOf(found: FoundExecution): StepFacts {
  const { step, end } = found.execution;
  return {
    workflow: found.run.workflow,
    runId: found.run.run_id,
    index: step.index,
    iteration: Number(step.iteration),
    ...(step.label === undefined ? {} : { label: step.label }),
    ...(step.operation === undefined ? {} : { operation: step.operation }),
    startedAt: isoOf(readSpanOf(found).latestMs),
    ...(end === undefined
      ? { outcome: 'unfinished' }
      : {
          endedAt: isoOf(end.atMs),
          durationMs: end.durationMs,
          outcome: end.outcome,
          ...(end.output === undefined ? {} : { output: end.output }),
          ...(end.error === undefined ? {} : { error: end.error }),
        }),
  };
}

function unknownSource(
  reason: UnknownSourceReason,
  { runId, error }: { readonly runId?: string; readonly error?: string } = {},
): UnknownSource {
  return {
    kind: 'unknown',
    reason,
    ...(runId === undefined ? {} : { runId }),
    ...(error === undefined ? {} : { error }),
  };
}

// -- The logs of a workspace ---------------------------------------------------

interface PlanSearch {
  readonly planStepList: readonly PlanStep[] | undefined;
  /** Whether the run got as far as writing. One that failed earlier has no plan either. */
  readonly mayHaveWritten: boolean;
}

/** Whether an event comes only after the workflow was resolved, and so after the plan. */
function isPastPlan(event: LogRecord): boolean {
  return (
    event['event'] === RUN_EVENT.STORAGE_SEED ||
    (event['event'] === RUN_EVENT.RUN_END && event['steps_total'] !== 0) ||
    'step' in event
  );
}

async function readPlan(log: RunLog): Promise<PlanSearch> {
  let mayHaveWritten = false;
  for await (const { event = {} } of readTrace(log)) {
    if (event['event'] === RUN_EVENT.RUN_PLAN) {
      return { planStepList: planStepListOf(event), mayHaveWritten: true };
    }
    mayHaveWritten ||= isPastPlan(event);
  }
  return { planStepList: undefined, mayHaveWritten };
}

async function collect(
  log: RunLog,
  query: SourceQuery,
  endMs: number,
  fromSegment = 0,
): Promise<ReadonlyMap<string, readonly Candidate[]>> {
  if (query.keyList.length === 0) {
    return new Map();
  }
  const collector = new SourceCollector(query);
  for await (const line of readTrace(log, fromSegment)) {
    if (collector.add(line)) {
      break;
    }
  }
  return collector.finish(endMs);
}

/** A run that may have written the wanted keys, and when it last logged anything. */
interface OwnerRun {
  readonly entry: RunRegistryEntry;
  readonly endMs: number;
}

async function ownerRunOf(entry: RunRegistryEntry): Promise<OwnerRun> {
  try {
    return { entry, endMs: await lastWrittenMs(entry.log_path) };
  } catch {
    // The log is missing or unreadable, which reading it will report.
    return { entry, endMs: Date.parse(entry.ended_at ?? '') || Infinity };
  }
}

/** Whether nothing that a run last heard of at `endMs` wrote can change the choice. */
function isSettledSince(
  candidateList: readonly Candidate[],
  read: Span,
  endMs: number,
): boolean {
  return candidateList.some((candidate) =>
    candidate.kind === 'gap'
      ? candidate.latestMs > endMs
      : wasVisible(candidate, read) && candidate.earliestMs > endMs,
  );
}

/** Finds writes in the logs of one workspace. Reads a run only when it can matter. */
class WriteFinder {
  private readonly logByRunId = new Map<string, Promise<RunLog>>();
  private readonly planByRunId = new Map<string, Promise<PlanSearch>>();

  constructor(private readonly entryList: readonly RunRegistryEntry[]) {}

  logOf(entry: RunRegistryEntry): Promise<RunLog> {
    const log = this.logByRunId.get(entry.run_id) ?? openRunLog(entry);
    this.logByRunId.set(entry.run_id, log);
    return log;
  }

  planOf(entry: RunRegistryEntry): Promise<PlanSearch> {
    const plan = this.planByRunId.get(entry.run_id) ?? this.logOf(entry).then(readPlan);
    this.planByRunId.set(entry.run_id, plan);
    return plan;
  }

  entryOf(runId: string): RunRegistryEntry | undefined {
    return this.entryList.find((entry) => entry.run_id === runId);
  }

  /**
   * The candidates for some keys of one workflow. `undefined` when none of its runs
   * had started by the time of the read.
   */
  async find(
    owner: string,
    keyList: readonly string[],
    read: Span,
  ): Promise<ReadonlyMap<string, readonly Candidate[]> | undefined> {
    const startedList = this.entryList.filter(
      ({ workflow, started_at: startedAt }) =>
        workflow === owner && Date.parse(startedAt) <= read.latestMs,
    );
    if (startedList.length === 0) {
      return undefined;
    }
    const runList = await Promise.all(startedList.map(ownerRunOf));
    runList.sort((a, b) => b.endMs - a.endMs);

    const found = new Map<string, readonly Candidate[]>(keyList.map((key) => [key, []]));
    for (const run of runList) {
      const openKeyList = keyList.filter(
        (key) => !isSettledSince(found.get(key) ?? [], read, run.endMs + FILE_TIME_LAG_MS),
      );
      if (openKeyList.length === 0) {
        break;
      }
      for (const [key, candidateList] of await this.collectFrom(run, openKeyList, read)) {
        found.set(key, possibleCandidates([...(found.get(key) ?? []), ...candidateList], read));
      }
    }
    return found;
  }

  private async collectFrom(
    { entry, endMs }: OwnerRun,
    keyList: readonly string[],
    read: Span,
  ): Promise<Iterable<readonly [string, readonly Candidate[]]>> {
    const wholeRunGap = (reason: UnknownSourceReason, error?: string) =>
      keyList.map((key): [string, Candidate[]] => [
        key,
        [
          {
            kind: 'gap',
            runId: entry.run_id,
            reason,
            ...(error === undefined ? {} : { error }),
            earliestMs: Date.parse(entry.started_at),
            latestMs: endMs,
          },
        ],
      ]);

    try {
      const { planStepList, mayHaveWritten } = await this.planOf(entry);
      if (planStepList === undefined) {
        return mayHaveWritten ? wholeRunGap(UNKNOWN_SOURCE.NO_RUN_PLAN) : [];
      }
      const query = { runId: entry.run_id, workflow: entry.workflow, planStepList, read };
      const isStepKey = (key: string) => isWrittenByStep(planStepList, key);
      const log = await this.logOf(entry);
      // Keys no step writes only have their seed, near the start of the log.
      const seedQuery = { ...query, keyList: keyList.filter((key) => !isStepKey(key)) };
      return [
        ...(await collect(log, seedQuery, endMs)),
        ...(await this.collectWrites(log, { ...query, keyList: keyList.filter(isStepKey) }, endMs)),
      ];
    } catch (error) {
      return neverLogged(entry)
        ? []
        : wholeRunGap(UNKNOWN_SOURCE.LOG_UNREADABLE, getErrorMessage(error));
    }
  }

  /**
   * The last write before the read is usually near it, so the segment of the read and
   * the one before come first. The whole log is read only when they do not settle it.
   */
  private async collectWrites(
    log: RunLog,
    query: SourceQuery,
    endMs: number,
  ): Promise<Iterable<readonly [string, readonly Candidate[]]>> {
    const { keyList, read, runId } = query;
    const readSegment =
      runId === read.runId && read.position !== undefined
        ? segmentOf(read.position)
        : await segmentAt(log, read.latestMs);
    const near = await collect(log, query, endMs, Math.max(0, readSegment - 1));
    const isEnough = keyList.every((key) =>
      near
        .get(key)
        ?.some(
          (candidate) =>
            wasVisible(candidate, read) &&
            (candidate.kind === 'seed' || candidate.execution.start !== undefined),
        ),
    );
    return isEnough || readSegment <= 1 ? near : collect(log, query, endMs);
  }
}

/** A run killed or refused before its first event has no log, and wrote nothing. */
function neverLogged({ status }: RunRegistryEntry): boolean {
  return status === RUN_STATUS.BOOTSTRAPPING || status === RUN_STATUS.BOOTSTRAP_FAILED;
}

// -- Walking back --------------------------------------------------------------

/** What is known of each key an execution read, before its value is looked at. */
type Finding = readonly Candidate[] | UnknownSource;

class StepExplainer {
  private readonly findingsByExecution = new Map<string, Promise<ReadonlyMap<string, Finding>>>();

  constructor(
    private readonly finder: WriteFinder,
    private readonly readKeyKind: ReadKeyKind,
  ) {}

  /**
   * @param depth - How many more levels of inputs to list.
   * @param path - The steps that led here, as `workflow` and index.
   */
  async explain(
    found: FoundExecution,
    depth: number,
    path: readonly string[],
  ): Promise<ExplainedStep> {
    const facts = stepFactsOf(found);
    const inputKeyList = inputKeyListOf(found);
    const stepId = JSON.stringify([facts.workflow, facts.index]);
    if (inputKeyList.length > 0) {
      if (path.includes(stepId)) {
        return { ...facts, notExpanded: NOT_EXPANDED.ALREADY_ON_PATH };
      }
      if (depth <= 0) {
        return { ...facts, notExpanded: NOT_EXPANDED.DEPTH_LIMIT };
      }
    }

    const findings = await this.findingsOf(found);
    const inputList: ExplainedInput[] = [];
    for (const [field, key] of inputKeyList) {
      const logged = loggedInputOf(found.execution, field);
      const finding =
        findings.get(key ?? '') ??
        unknownSource(UNKNOWN_SOURCE.NO_RUN_PLAN, { runId: facts.runId });
      inputList.push({
        field,
        ...(key === undefined ? {} : { key, keyKind: this.kindOf(facts.workflow, key) }),
        ...logged,
        source: await this.sourceOf(finding, logged, depth - 1, [...path, stepId]),
      });
    }
    return { ...facts, inputList };
  }

  private kindOf(reader: string, id: string) {
    // A key never holds a colon.
    const colonAt = id.lastIndexOf(':');
    return this.readKeyKind({ reader, owner: id.slice(0, colonAt), key: id.slice(colonAt + 1) });
  }

  /** The same execution may be reached by several inputs: its logs are read once. */
  private findingsOf(found: FoundExecution): Promise<ReadonlyMap<string, Finding>> {
    const { runId, position } = readSpanOf(found);
    const id = `${runId}:${position}`;
    const findings = this.findingsByExecution.get(id) ?? this.find(found);
    this.findingsByExecution.set(id, findings);
    return findings;
  }

  private async find(found: FoundExecution): Promise<ReadonlyMap<string, Finding>> {
    const findings = new Map<string, Finding>();
    const plainKeysByOwner = new Map<string, Set<string>>();
    for (const [, key] of inputKeyListOf(found)) {
      if (key === undefined) {
        continue;
      }
      const { kind } = this.kindOf(found.run.workflow, key);
      if (kind === 'plain') {
        const owner = key.slice(0, key.lastIndexOf(':'));
        plainKeysByOwner.set(owner, (plainKeysByOwner.get(owner) ?? new Set()).add(key));
      } else {
        const reason = kind === 'queue' ? UNKNOWN_SOURCE.QUEUE : UNKNOWN_SOURCE.KEY_KIND_UNKNOWN;
        findings.set(key, unknownSource(reason));
      }
    }
    for (const [owner, keySet] of plainKeysByOwner) {
      const candidates = await this.finder.find(owner, [...keySet], readSpanOf(found));
      keySet.forEach((key) => {
        const candidateList = candidates?.get(key);
        findings.set(key, candidateList ?? unknownSource(UNKNOWN_SOURCE.OWNER_RUN_NOT_FOUND));
      });
    }
    return findings;
  }

  private async sourceOf(
    finding: Finding,
    logged: LoggedValue,
    depth: number,
    path: readonly string[],
  ): Promise<InputSource> {
    if ('reason' in finding) {
      return finding;
    }
    const choice = chooseSource(finding, logged);
    if (typeof choice === 'string') {
      return unknownSource(choice);
    }
    if ('reason' in choice) {
      return unknownSource(choice.reason, choice);
    }

    const { write, isValueConfirmed, isAmbiguous } = choice;
    const link = {
      inferred: true as const,
      valueConfirmed: isValueConfirmed,
      ...(isAmbiguous ? { ambiguous: true as const } : {}),
    };
    if (write.kind === 'seed') {
      return { kind: 'seed', ...link, runId: write.runId, seededAt: isoOf(write.atMs) };
    }
    const run = this.finder.entryOf(write.runId)!;
    const { planStepList } = await this.finder.planOf(run);
    return {
      kind: 'step',
      ...link,
      writtenAt: isoOf(write.earliestMs),
      binding: write.binding,
      field: write.field,
      step: await this.explain({ run, planStepList, execution: write.execution }, depth, path),
    };
  }
}

// -- The step to explain -------------------------------------------------------

interface ExecutionSearch {
  readonly wanted: StepExecution | undefined;
  /** The latest execution of the step, whatever its iteration. */
  readonly latest: StepExecution | undefined;
  readonly isTrimmed: boolean;
  /** Whether a line that may have shown the step cannot be read. */
  readonly isDamaged: boolean;
  /** Whether a process of the run logged none of its steps. */
  readonly hasUnloggedSteps: boolean;
}

type IsStep = (step: { readonly index: number; readonly label?: string }) => boolean;

async function searchFrom(
  segment: number,
  log: RunLog,
  isStep: IsStep,
  iteration: number | undefined,
): Promise<ExecutionSearch> {
  const tracer = new StepTracer();
  const processWatch = new ProcessWatch();
  let wanted: StepExecution | undefined;
  let latest: StepExecution | undefined;
  let isDamaged = false;
  let hasUnloggedSteps = false;
  for await (const { event, atMs, position } of readTrace(log, segment)) {
    if (event === undefined) {
      isDamaged = true;
      continue;
    }
    hasUnloggedSteps = processWatch.add(event) || hasUnloggedSteps;
    tracer.add(event, atMs, position);
    const execution = tracer.unsettled;
    if (execution === undefined || !isStep(execution.step)) {
      continue;
    }
    latest = execution;
    // A resumed run may repeat an execution: the last attempt is the one that counted.
    if (iteration === undefined || execution.step.iteration === iteration) {
      wanted = execution;
    }
  }
  hasUnloggedSteps = processWatch.end() || hasUnloggedSteps;
  return { wanted, latest, isTrimmed: processWatch.isTrimmed, isDamaged, hasUnloggedSteps };
}

/** The execution is likely near the end, but its start may be in the segment before. */
async function searchExecution(
  log: RunLog,
  isStep: IsStep,
  iteration: number | undefined,
): Promise<ExecutionSearch> {
  const nearSegment = Math.max(0, log.segmentList.length - 2);
  const near = await searchFrom(nearSegment, log, isStep, iteration);
  return nearSegment === 0 || near.wanted?.start !== undefined
    ? near
    : searchFrom(0, log, isStep, iteration);
}

function notFound(reason: StepNotFoundReason, message: string): Result<never, StepNotFound> {
  return err({ reason, message });
}

function whyNotFound(
  { step, iteration }: ExplainStepTarget,
  planStepList: readonly PlanStep[] | undefined,
  { latest, isTrimmed, isDamaged, hasUnloggedSteps }: ExecutionSearch,
): Result<never, StepNotFound> {
  if (latest !== undefined && Number(iteration) > Number(latest.step.iteration)) {
    return notFound(
      STEP_NOT_FOUND.NO_SUCH_ITERATION,
      `step "${step}" ran, but not iteration ${iteration}; its latest is ${String(latest.step.iteration)}`,
    );
  }
  const name = `step "${step}"${iteration === undefined ? '' : ` #${iteration}`}`;
  if (isTrimmed) {
    return notFound(
      STEP_NOT_FOUND.LOG_TRIMMED,
      `the log no longer shows ${name}: rotation deleted its start`,
    );
  }
  if (isDamaged) {
    return notFound(
      STEP_NOT_FOUND.LOG_DAMAGED,
      `the log does not show ${name}, but has a damaged line that may have`,
    );
  }
  if (hasUnloggedSteps) {
    return notFound(
      STEP_NOT_FOUND.NO_STEP_EVENTS,
      `the log does not tell whether ${name} ran: it has no step events ` +
        '(logs.steps is off, or no step has started)',
    );
  }
  return planStepList === undefined
    ? notFound(STEP_NOT_FOUND.NO_SUCH_STEP, `no step "${step}" is in the log, which has no run.plan`)
    : notFound(STEP_NOT_FOUND.NEVER_RAN, `step "${step}" exists, but never ran in this run`);
}

function planStepNamed(planStepList: readonly PlanStep[], step: string): PlanStep | undefined {
  return (
    planStepList.find(({ label }) => label === step) ??
    planStepList.find(({ index }) => String(index) === step)
  );
}

async function findExecution(
  target: ExplainStepTarget,
  finder: WriteFinder,
): Promise<Result<FoundExecution, StepNotFound>> {
  const { run, step, iteration } = target;
  const { planStepList } = await finder.planOf(run);
  const planStep = planStepList && planStepNamed(planStepList, step);
  if (planStepList !== undefined && planStep === undefined) {
    return notFound(
      STEP_NOT_FOUND.NO_SUCH_STEP,
      `the run has no step "${step}"; its steps are ${planStepList.map(stepLabel).join(', ')}`,
    );
  }
  const isStep: IsStep = ({ index, label }) =>
    planStep === undefined ? label === step || String(index) === step : index === planStep.index;
  const result = await searchExecution(await finder.logOf(run), isStep, iteration);
  return result.wanted === undefined
    ? whyNotFound(target, planStepList, result)
    : ok({ run, planStepList, execution: result.wanted });
}

/**
 * Explains one step execution: the value of each input, the key it was read from,
 * the step or seed that wrote it, and so on back to `depth`. Read-only.
 *
 * What cannot be told is said on the input it concerns. The error is only for a step
 * execution that is not there to explain. Rejects when the run registry itself
 * cannot be read, since then no other run can be found.
 */
export async function explainStep(
  target: ExplainStepTarget,
  { depth = EXPLAIN_DEFAULT_DEPTH }: ExplainStepOptions = {},
): Promise<Result<StepExplanation, StepNotFound>> {
  const { targetFolder, run } = target;
  // Workspaces may share a target folder, but not their storage.
  const entryList = (await listRegistryEntries(targetFolder)).filter(
    ({ workspace }) => workspace === run.workspace,
  );
  const finder = new WriteFinder(entryList);

  let found: Result<FoundExecution, StepNotFound>;
  try {
    found = await findExecution(target, finder);
  } catch (error) {
    return notFound(
      STEP_NOT_FOUND.LOG_UNREADABLE,
      `the log of the run could not be read: ${getErrorMessage(error)}`,
    );
  }
  if (found.isErr()) {
    return err(found.error);
  }

  const explainer = new StepExplainer(
    finder,
    await createKeyKindReader(targetFolder, run.workspace),
  );
  return ok({
    workspace: run.workspace,
    depth,
    step: await explainer.explain(found.value, depth, []),
  });
}
