/**
 * The rules of `workspace health`: what is known about one workflow in, a
 * verdict out. Pure — `./health.ts` reads the files.
 */

import { stepLabel } from '../events/step-label.js';
import { formatDurationMs } from './format.js';
import {
  MISSING_EVIDENCE,
  judgeKey,
  type FreshnessFacts,
  type KeyHealth,
  type MaxAgeKey,
  type MissingEvidence,
  type ReadRun,
} from './key-freshness.js';
import type { ErrorLogEvidence, InFlightStep } from './run-evidence.js';
import { DISPLAY_STATUS, type DisplayStatus } from './types.js';

export const HEALTH_VERDICT = {
  HEALTHY: 'healthy',
  UNHEALTHY: 'unhealthy',
  UNKNOWN: 'unknown',
} as const;

export type HealthVerdict = (typeof HEALTH_VERDICT)[keyof typeof HEALTH_VERDICT];

/** The step a live run is in. */
export interface CurrentStep {
  readonly index: number;
  readonly label?: string;
  readonly inFlightMs: number;
  /** When it was known to be in flight: now, or the last heartbeat if the log has no step events. */
  readonly asOf: string;
}

/** The latest run, as far as its health is concerned. */
export interface RunHealth {
  readonly runId: string;
  readonly status: DisplayStatus;
  readonly startedAt: string;
  readonly endedAt?: string;
  /** Why the run itself failed. */
  readonly error?: string;
  readonly stepsFailed: number;
  readonly lastStepError?: { readonly message: string; readonly ts?: string };
  readonly currentStep?: CurrentStep;
  /** Set when a log of this run exists but could not be read. */
  readonly logError?: string;
}

export interface WorkflowHealth {
  /** The `workflowPathList` entry, as written. */
  readonly workflowPath: string;
  /** Absent when the document did not load. */
  readonly workflowName?: string;
  readonly loadError?: string;
  readonly verdict: HealthVerdict;
  /** What the verdict rests on, for a human. Every fact in it is also a field. */
  readonly reasonList: readonly string[];
  readonly warningList: readonly string[];
  /** Absent when the workflow has never run, or its document did not load. */
  readonly latestRun?: RunHealth;
  /** Every key that declares `maxAgeMs`, in document order. */
  readonly keyList: readonly KeyHealth[];
}

/** The latest run, and what its logs prove. */
export interface LatestRun {
  readonly run: ReadRun;
  readonly errorLog: ErrorLogEvidence;
  readonly logError: string | undefined;
}

export interface WorkflowFacts {
  readonly maxAgeKeyList: readonly MaxAgeKey[];
  readonly latest: LatestRun;
  readonly freshness: FreshnessFacts;
}

type Judgement = Omit<WorkflowHealth, 'workflowPath' | 'loadError'>;

const FAILED_STATUS_SET: ReadonlySet<DisplayStatus> = new Set([
  DISPLAY_STATUS.ERROR,
  DISPLAY_STATUS.BOOTSTRAP_FAILED,
  DISPLAY_STATUS.CRASHED,
]);

const STATUS_PHRASE: Record<DisplayStatus, string> = {
  [DISPLAY_STATUS.BOOTSTRAPPING]: 'the run is starting',
  [DISPLAY_STATUS.RUNNING]: 'the run is running',
  [DISPLAY_STATUS.OK]: 'the run finished',
  [DISPLAY_STATUS.ERROR]: 'the run failed',
  [DISPLAY_STATUS.INTERRUPTED]: 'the run was stopped',
  [DISPLAY_STATUS.BOOTSTRAP_FAILED]: 'the run failed to start',
  [DISPLAY_STATUS.CRASHED]: 'the run crashed',
};

const NEVER_RUN_PHRASE = 'the workflow has never run';

/**
 * Why a key cannot be checked. `run` names the run whose evidence is missing, and
 * `unprovenAge` is the age of the write that is not proven, if there is one.
 */
const MISSING_EVIDENCE_PHRASE: Record<
  MissingEvidence,
  (run: string, unprovenAge: string) => string
> = {
  [MISSING_EVIDENCE.NEVER_RUN]: () => NEVER_RUN_PHRASE,
  [MISSING_EVIDENCE.LOG_UNREADABLE]: (run) => `the log of ${run} could not be read`,
  [MISSING_EVIDENCE.LOG_MISSING]: (run) => `the log of ${run} is missing`,
  [MISSING_EVIDENCE.NO_RUN_PLAN]: (run) => `the log of ${run} has no run.plan`,
  [MISSING_EVIDENCE.NO_STEP_EVENTS]: (run) =>
    `the log of ${run} has no step events (logs.steps is off, or no step has started)`,
  [MISSING_EVIDENCE.LOG_TRIMMED]: (run) =>
    `log rotation deleted the part of the log of ${run} that may show its last write`,
  [MISSING_EVIDENCE.NOT_WRITTEN_YET]: () => 'no recorded run has written it yet',
  [MISSING_EVIDENCE.WRITE_IN_FUTURE]: (run) =>
    `its last write in the log of ${run} is dated in the future`,
  [MISSING_EVIDENCE.WRITE_NOT_PROVEN]: (run, unprovenAge) =>
    `the log of ${run} does not prove its write ${unprovenAge} ago`,
};

/** Unhealthy if any is, else unknown if any is or there is none, else healthy. */
export function overallVerdict(verdictList: readonly HealthVerdict[]): HealthVerdict {
  if (verdictList.includes(HEALTH_VERDICT.UNHEALTHY)) {
    return HEALTH_VERDICT.UNHEALTHY;
  }
  return verdictList.length === 0 || verdictList.includes(HEALTH_VERDICT.UNKNOWN)
    ? HEALTH_VERDICT.UNKNOWN
    : HEALTH_VERDICT.HEALTHY;
}

/** Never negative: an instant ahead of this clock is only skew. */
function elapsedMs(sinceMs: number, nowMs: number): number {
  return Math.max(0, nowMs - sinceMs);
}

function currentStepOf(
  { step, startedAtMs, seenAtMs }: InFlightStep,
  nowMs: number,
): CurrentStep {
  const asOfMs = seenAtMs ?? nowMs;
  return {
    index: step.index,
    ...(step.label === undefined ? {} : { label: step.label }),
    inFlightMs: elapsedMs(startedAtMs, asOfMs),
    asOf: new Date(asOfMs).toISOString(),
  };
}

function runHealthOf({ run, errorLog, logError }: LatestRun, nowMs: number): RunHealth {
  const { entry, status, mainLog } = run;
  const { lastStepError } = errorLog;
  const inFlight = status === DISPLAY_STATUS.RUNNING ? mainLog?.inFlight : undefined;
  return {
    runId: entry.run_id,
    status,
    startedAt: entry.started_at,
    ...(entry.ended_at === undefined ? {} : { endedAt: entry.ended_at }),
    ...(entry.error === undefined ? {} : { error: entry.error.message }),
    // The registry counts only the last process of a resumed run, and rotation
    // can delete part of the error log: neither can count too many.
    stepsFailed: Math.max(entry.steps_failed ?? 0, errorLog.stepsFailed),
    ...(lastStepError === undefined ? {} : { lastStepError }),
    ...(inFlight === undefined ? {} : { currentStep: currentStepOf(inFlight, nowMs) }),
    ...(logError === undefined ? {} : { logError }),
  };
}

/** How long the key has not been written, claiming no more than the logs prove. */
function describeSilence({ ageMs = 0, noRecordedWrite, unprovenWriteAt }: KeyHealth): string {
  const verb = unprovenWriteAt === undefined ? 'has not' : 'is not known to have';
  return noRecordedWrite
    ? `${verb} been written by any recorded run`
    : `${verb} been written for at least ${formatDurationMs(ageMs)}`;
}

function describeLastWrite(
  { ageMs = 0, writtenByRunId, unprovenWriteAt }: KeyHealth,
  latestRunId: string,
): string {
  const verb = unprovenWriteAt === undefined ? 'was last' : 'is last known to have been';
  const writer = writtenByRunId === latestRunId ? '' : ' by an earlier run';
  return `${verb} written ${formatDurationMs(ageMs)} ago${writer}`;
}

function unprovenAgeOf(
  { unprovenWriteAt = '' }: Pick<KeyHealth, 'unprovenWriteAt'>,
  nowMs: number,
): string {
  return formatDurationMs(elapsedMs(Date.parse(unprovenWriteAt), nowMs));
}

function describeAge(health: KeyHealth, latestRunId: string, nowMs: number): string {
  const { key, maxAgeMs, ageIsMinimum, unprovenWriteAt } = health;
  const age = ageIsMinimum ? describeSilence(health) : describeLastWrite(health, latestRunId);
  const limit = `(maxAgeMs ${formatDurationMs(maxAgeMs)})`;
  if (unprovenWriteAt === undefined) {
    return `${key} ${age} ${limit}`;
  }
  return `${key} ${age} ${limit}, and a write ${unprovenAgeOf(health, nowMs)} ago is not proven`;
}

function describeMissing(
  { key, missingInRunId, ...health }: KeyHealth,
  reason: MissingEvidence,
  latestRunId: string,
  nowMs: number,
): string {
  const culprit = missingInRunId === latestRunId ? 'the run' : 'an earlier run';
  const phrase = MISSING_EVIDENCE_PHRASE[reason](culprit, unprovenAgeOf(health, nowMs));
  return `${key} cannot be checked: ${phrase}`;
}

/** Why nothing writes the key any more, as far as the run tells. */
function staleCauseList({ status, currentStep, lastStepError }: RunHealth): string[] {
  const causeList: string[] = [];
  if (currentStep !== undefined) {
    const inFlight = formatDurationMs(currentStep.inFlightMs);
    causeList.push(`in step "${stepLabel(currentStep)}" for ${inFlight}`);
  } else if (status !== DISPLAY_STATUS.RUNNING) {
    causeList.push(STATUS_PHRASE[status]);
  }
  if (lastStepError !== undefined) {
    causeList.push(`last step error: ${lastStepError.message}`);
  }
  return causeList;
}

function describeStale(key: KeyHealth, run: RunHealth, nowMs: number): string {
  const causeList = staleCauseList(run);
  return describeAge(key, run.runId, nowMs) + (causeList.length === 0 ? '' : `: ${causeList.join('; ')}`);
}

function describeFailure({ status, error }: RunHealth): string {
  return STATUS_PHRASE[status] + (error === undefined ? '' : `: ${error}`);
}

function warningListOf(
  { status, stepsFailed, lastStepError, logError }: RunHealth,
  verdict: HealthVerdict,
): string[] {
  const warningList: string[] = [];
  // Fresh keys alone would hide that nothing writes them any more.
  if (verdict === HEALTH_VERDICT.HEALTHY && status === DISPLAY_STATUS.INTERRUPTED) {
    warningList.push(STATUS_PHRASE[status]);
  }
  if (status === DISPLAY_STATUS.OK && stepsFailed > 0) {
    warningList.push(
      `${stepsFailed} ${stepsFailed === 1 ? 'step' : 'steps'} failed` +
        (lastStepError === undefined ? '' : `, last error: ${lastStepError.message}`),
    );
  }
  if (logError !== undefined) {
    warningList.push(`a log could not be read: ${logError}`);
  }
  return warningList;
}

/** The verdict and its reasons: a definite failure first, then what is missing. */
function verdictOf(
  run: RunHealth,
  keyList: readonly KeyHealth[],
  nowMs: number,
): Pick<WorkflowHealth, 'verdict' | 'reasonList'> {
  const failureList = [
    ...(FAILED_STATUS_SET.has(run.status) ? [describeFailure(run)] : []),
    ...keyList.filter(({ stale }) => stale).map((key) => describeStale(key, run, nowMs)),
  ];
  if (failureList.length > 0) {
    return { verdict: HEALTH_VERDICT.UNHEALTHY, reasonList: failureList };
  }

  const missingList = keyList.flatMap((key) =>
    key.missingEvidence === undefined
      ? []
      : [describeMissing(key, key.missingEvidence, run.runId, nowMs)],
  );
  if (missingList.length > 0) {
    return { verdict: HEALTH_VERDICT.UNKNOWN, reasonList: missingList };
  }

  if (keyList.length > 0) {
    return {
      verdict: HEALTH_VERDICT.HEALTHY,
      reasonList: keyList.map((key) => describeAge(key, run.runId, nowMs)),
    };
  }
  return run.status === DISPLAY_STATUS.OK
    ? { verdict: HEALTH_VERDICT.HEALTHY, reasonList: [STATUS_PHRASE[run.status]] }
    : {
        verdict: HEALTH_VERDICT.UNKNOWN,
        reasonList: [`${STATUS_PHRASE[run.status]}, and no key declares maxAgeMs`],
      };
}

/** The health of a workflow no run of which is recorded. */
export function neverRunWorkflow(
  workflowName: string,
  maxAgeKeyList: readonly MaxAgeKey[],
): Judgement {
  return {
    workflowName,
    verdict: HEALTH_VERDICT.UNKNOWN,
    reasonList: [NEVER_RUN_PHRASE],
    warningList: [],
    keyList: maxAgeKeyList.map((key) => ({ ...key, missingEvidence: MISSING_EVIDENCE.NEVER_RUN })),
  };
}

/** Is this workflow doing its job, and if not, why? */
export function judgeWorkflow({ maxAgeKeyList, latest, freshness }: WorkflowFacts): Judgement {
  const { workflowName, nowMs } = freshness;
  const latestRun = runHealthOf(latest, nowMs);
  const keyList = maxAgeKeyList.map((key) => judgeKey(key, freshness));
  const judgement = verdictOf(latestRun, keyList, nowMs);
  return {
    workflowName,
    ...judgement,
    warningList: warningListOf(latestRun, judgement.verdict),
    latestRun,
    keyList,
  };
}
