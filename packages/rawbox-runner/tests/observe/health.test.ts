import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { readWorkspaceHealth, type WorkspaceHealth } from '../../src/observe/health.js';
import type { WorkflowHealth } from '../../src/observe/health-rules.js';
import { registryFilePathFor, runsDirFor } from '../../src/observe/registry-read.js';
import type { RunRegistryEntry } from '../../src/observe/types.js';
import type { ProbeFn } from '../../src/utils/pid-probe.js';

// ---------------------------------------------------------------------------
// `readWorkspaceHealth` over real files: workflow documents, registry entries
// and NDJSON logs laid down by hand. `health-real-run.test.ts` checks the same
// function against logs the runner wrote.
//
// Times are seconds before NOW. `market_state` may be 60 seconds old.
// ---------------------------------------------------------------------------

const NOW = Date.parse('2026-08-15T12:00:00.000Z');
const RUN_ID = 'run-1';
const PID_STARTED_AT = 1_700_000_000_000;

const ALIVE: ProbeFn = () => ({ alive: true, startedAtMs: PID_STARTED_AT });
const DEAD: ProbeFn = () => ({ alive: false });

const ago = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-health-'));
  await fs.mkdir(runsDirFor(dir), { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

type LogLine = Record<string, unknown> | string;

const step = (index: number, iteration = 0) => ({ index, iteration, label: `s${index}` });
const start = (index: number, at: number, iteration = 0) => ({
  ts: ago(at),
  event: 'step.start',
  step: step(index, iteration),
});
const end = (index: number, at: number, iteration = 0) => ({
  ts: ago(at),
  event: 'step.end',
  step: step(index, iteration),
  outcome: 'ok',
});
const fail = (index: number, at: number, message = 'boom') => ({
  ...end(index, at),
  outcome: 'error',
  error: { message },
});
const runStart = (at: number) => ({ ts: ago(at), event: 'run.start' });
const runEnd = (at: number, outcome = 'ok') => ({ ts: ago(at), event: 'run.end', outcome });
const rotate = (at: number) => ({ ts: ago(at), event: 'log.rotate' });
const beat = (index: number, at: number, inFlightMs: number) => ({
  ts: ago(at),
  event: 'run.heartbeat',
  step: step(index),
  in_flight_ms: inFlightMs,
});
/** Step 0 writes market_state, step 1 other, step 2 market_state only when it fails. */
const plan = (at: number) => ({
  ts: ago(at),
  event: 'run.plan',
  steps: [
    { index: 0, input: {}, output: { state: 'wf:market_state' }, error: {} },
    { index: 1, input: { state: 'wf:market_state' }, output: { out: 'wf:other' }, error: {} },
    { index: 2, input: {}, output: {}, error: { message: 'wf:market_state' } },
  ],
});

const FRESH_KEYS = { market_state: { maxAgeMs: 60_000 } };

async function writeWorkflow(
  name: string,
  keys: Record<string, { maxAgeMs?: number }> = {},
): Promise<string> {
  const outputs = Object.fromEntries(Object.keys(keys).map((key) => [key, key]));
  await fs.writeFile(
    path.join(dir, `${name}.json`),
    JSON.stringify({
      kind: 'Workflow',
      formatVersion: '1.0',
      name,
      storage: { defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 100 }, keys },
      steps: [{ plugin: 'p', specifier: '*', operation: 'o', outputs }],
    }),
  );
  return `./${name}.json`;
}

async function writeLines(filePath: string, lineList: readonly LogLine[]): Promise<void> {
  const text = lineList.map((line) => (typeof line === 'string' ? line : JSON.stringify(line)));
  await fs.writeFile(filePath, text.map((line) => `${line}\n`).join(''));
  // A real log is as old as its last event.
  const last = lineList.at(-1);
  const lastAt = new Date(typeof last === 'object' && last['ts'] !== 'today' ? String(last['ts']) : NOW);
  await fs.utimes(filePath, lastAt, lastAt);
}

interface RunFixture {
  readonly entry?: Partial<RunRegistryEntry>;
  readonly log?: readonly LogLine[];
  readonly errorLog?: readonly LogLine[];
}

async function writeRun({ entry = {}, log, errorLog }: RunFixture): Promise<RunRegistryEntry> {
  const runId = entry.run_id ?? RUN_ID;
  const full: RunRegistryEntry = {
    format: 1,
    run_id: runId,
    workspace: 'ws',
    workflow: 'wf',
    pid: 1,
    pid_started_at: PID_STARTED_AT,
    started_at: ago(1000),
    log_path: path.join(dir, `${runId}.ndjson`),
    error_log_path: path.join(dir, `${runId}.error.ndjson`),
    status: 'running',
    ...entry,
  };
  await fs.writeFile(registryFilePathFor(dir, runId), JSON.stringify(full));
  if (log !== undefined) await writeLines(full.log_path, log);
  if (errorLog !== undefined) await writeLines(full.error_log_path, errorLog);
  return full;
}

function health(workflowPathList: string[], probe: ProbeFn = ALIVE): Promise<WorkspaceHealth> {
  return readWorkspaceHealth(
    {
      workspace: { name: 'ws', workflowPathList },
      workspacePath: path.join(dir, 'workspace.yaml'),
      targetFolder: dir,
    },
    { now: () => NOW, probe },
  );
}

async function healthOfRun(
  run: RunFixture,
  keys: Record<string, { maxAgeMs?: number }> = FRESH_KEYS,
  probe: ProbeFn = ALIVE,
): Promise<WorkflowHealth> {
  await writeRun(run);
  const { workflowList } = await health([await writeWorkflow('wf', keys)], probe);
  return workflowList[0]!;
}

/** A loop whose last write of market_state was committed `at` seconds ago. */
const writtenAt = (at: number): LogLine[] => [
  runStart(1000),
  plan(1000),
  start(0, at + 1),
  end(0, at),
  start(1, at),
];

describe('verdict from how the latest run ended, with no maxAgeMs key', () => {
  it.each([
    ['ok', ALIVE, 'healthy', 'the run finished'],
    ['error', ALIVE, 'unhealthy', 'the run failed: it broke'],
    ['bootstrap-failed', ALIVE, 'unhealthy', 'the run failed to start: it broke'],
    ['interrupted', ALIVE, 'unknown', 'the run was stopped, and no key declares maxAgeMs'],
    ['running', ALIVE, 'unknown', 'the run is running, and no key declares maxAgeMs'],
    ['bootstrapping', ALIVE, 'unknown', 'the run is starting, and no key declares maxAgeMs'],
    ['running', DEAD, 'unhealthy', 'the run crashed'],
    ['bootstrapping', DEAD, 'unhealthy', 'the run crashed'],
  ] as const)('%s is judged', async (status, probe, verdict, reason) => {
    const isFailed = status === 'error' || status === 'bootstrap-failed';
    const result = await healthOfRun(
      { entry: { status, ...(isFailed ? { error: { message: 'it broke' } } : {}) } },
      { market_state: {} },
      probe,
    );

    expect(result).toMatchObject({ verdict, reasonList: [reason], warningList: [], keyList: [] });
    expect(result.latestRun?.status).toBe(probe === DEAD ? 'crashed' : status);
    expect(result.latestRun?.error).toBe(isFailed ? 'it broke' : undefined);
  });
});

describe('verdict from the age of a maxAgeMs key', () => {
  it('gives the whole evidence of a fresh key as fields', async () => {
    expect(await healthOfRun({ log: writtenAt(10) })).toStrictEqual({
      workflowPath: './wf.json',
      workflowName: 'wf',
      verdict: 'healthy',
      reasonList: ['market_state was last written 10s ago (maxAgeMs 1m)'],
      warningList: [],
      latestRun: {
        runId: RUN_ID,
        status: 'running',
        startedAt: ago(1000),
        stepsFailed: 0,
        currentStep: { index: 1, label: 's1', inFlightMs: 10_000, asOf: ago(0) },
      },
      keyList: [
        {
          key: 'market_state',
          maxAgeMs: 60_000,
          lastWriteAt: ago(10),
          writtenByRunId: RUN_ID,
          ageMs: 10_000,
          stale: false,
        },
      ],
    });
  });

  it.each([
    ['exactly maxAgeMs old', 60, 'healthy'],
    ['one second older', 61, 'unhealthy'],
  ])('%s', async (_name, at, verdict) => {
    expect((await healthOfRun({ log: writtenAt(at) })).verdict).toBe(verdict);
  });

  it('is unknown until the first write, then unhealthy once the first run is too old', async () => {
    const log = [runStart(60), plan(60), start(1, 60), end(1, 1), start(2, 1)];

    const young = await healthOfRun({ entry: { started_at: ago(60) }, log });
    expect(young.verdict).toBe('unknown');
    expect(young.keyList).toStrictEqual([
      { key: 'market_state', maxAgeMs: 60_000, missingEvidence: 'not-written-yet' },
    ]);
    expect(young.reasonList).toStrictEqual([
      'market_state cannot be checked: no recorded run has written it yet',
    ]);

    const old = await healthOfRun({ entry: { started_at: ago(61) }, log });
    expect(old.verdict).toBe('unhealthy');
    expect(old.keyList).toStrictEqual([
      {
        key: 'market_state',
        maxAgeMs: 60_000,
        ageMs: 61_000,
        ageIsMinimum: true,
        noRecordedWrite: true,
        stale: true,
      },
    ]);
    expect(old.reasonList).toStrictEqual([
      'market_state has not been written by any recorded run (maxAgeMs 1m): in step "s2" for 1s',
    ]);
  });

  it('counts every write, of any iteration, and only the last one', async () => {
    const result = await healthOfRun({
      log: [...writtenAt(500), end(1, 21), start(0, 21, 1), end(0, 20, 1), start(1, 20, 1)],
    });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(20), stale: false });
  });

  it('takes the latest of several steps writing the key', async () => {
    const twoWriters = {
      ...plan(1000),
      // `null` is no step: a damaged entry does not hide the others.
      steps: [null, ...[0, 1].map((index) => ({ index, output: { state: 'wf:market_state' } }))],
    };
    for (const [first, second] of [[0, 1], [1, 0]] as const) {
      const result = await healthOfRun({
        log: [twoWriters, end(first, 50), start(second, 50), end(second, 5), start(2, 5)],
      });
      expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(5) });
    }
  });

  it('takes the latest of two steps that write it in turn', async () => {
    const steps = [0, 1].map((index) => ({ index, output: { state: 'wf:market_state' } }));
    const result = await healthOfRun({
      log: [{ ...plan(99), steps }, end(0, 50), start(1, 50), end(1, 20), start(0, 20, 1), end(0, 5, 1), start(2, 5)],
    });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(5) });
  });

  it.each([
    ['a failed step', [start(0, 9), fail(0, 8), start(1, 8)]],
    ['an errors: binding', [start(2, 9), end(2, 8), start(1, 8)]],
    ['another key', [start(1, 9), end(1, 8), start(2, 8)]],
    ['a seed', [{ ts: ago(8), event: 'storage.seed', keys: ['market_state'] }, start(1, 8)]],
    ['a step.end with no usable step', [{ ...end(0, 8), step: 'x' }, start(1, 8)]],
    ['a step.end with no usable ts', [{ ...end(0, 8), ts: 'today' }, start(1, 8)]],
  ])('does not count %s as a write', async (_name, eventList) => {
    const result = await healthOfRun({ log: [...writtenAt(500), ...eventList] });
    expect(result).toMatchObject({ verdict: 'unhealthy' });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(500), stale: true });
  });

  it('takes a write a few seconds ahead of the clock for age 0', async () => {
    const result = await healthOfRun({ log: writtenAt(-5) });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(-5), ageMs: 0, stale: false });
    expect(result.latestRun?.currentStep?.inFlightMs).toBe(0);
  });

  it('cannot tell the age of a write further ahead, unless another one is fresh', async () => {
    const result = await healthOfRun({ log: writtenAt(-6) });
    expect(result.verdict).toBe('unknown');
    expect(result.keyList).toStrictEqual([
      {
        key: 'market_state',
        maxAgeMs: 60_000,
        missingEvidence: 'write-in-future',
        missingInRunId: RUN_ID,
      },
    ]);
    expect(result.reasonList).toStrictEqual([
      'market_state cannot be checked: its last write in the log of the run is dated in the future',
    ]);

    const corrected = await healthOfRun({ log: [...writtenAt(-6), end(1, 9), start(0, 9, 1), end(0, 8, 1), start(1, 8, 1)] });
    expect(corrected.verdict).toBe('healthy');
  });

  it('needs every key to be fresh', async () => {
    const result = await healthOfRun(
      { log: writtenAt(10) },
      { ...FRESH_KEYS, other: { maxAgeMs: 5_000 }, plain: {} },
    );
    expect(result.verdict).toBe('unhealthy');
    expect(result.keyList.map(({ key, stale }) => [key, stale])).toStrictEqual([
      ['market_state', false],
      ['other', true],
    ]);
    expect(result.reasonList).toHaveLength(1);
    expect(result.reasonList[0]).toContain('other has not been written by any recorded run');
  });

  it.each(['error', 'bootstrap-failed'] as const)('%s beats a fresh key', async (status) => {
    const result = await healthOfRun({ entry: { status }, log: writtenAt(10) });
    expect(result.verdict).toBe('unhealthy');
    expect(result.keyList[0]?.stale).toBe(false);
    expect(result.reasonList).toHaveLength(1);
  });
});

describe('a step.end alone does not prove the write', () => {
  // The write is committed after `step.end`, together with the read of the next
  // step's inputs: the next `step.start`, or an ok `run.end`, is the proof.
  const unproven = [...writtenAt(500), end(1, 21), start(0, 21, 1), end(0, 20, 1)];

  it('not counted when a resumed run executes the step again', async () => {
    const result = await healthOfRun({ log: [...unproven, runStart(10), plan(10), start(0, 9, 1)] });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(500), stale: true });
  });

  it.each([
    ['the run is still writing it', 'running', []],
    ['the run was stopped before the commit', 'interrupted', [runEnd(20, 'interrupted')]],
    ['a failed run executes the step again', 'running', [runEnd(19, 'error'), runStart(10), start(0, 9, 1)]],
    ['the run failed at the commit', 'error', [runEnd(19, 'error')]],
  ] as const)('only possible when %s', async (_name, status, rest) => {
    const result = await healthOfRun({ entry: { status }, log: [...unproven, ...rest] });
    expect(result.keyList[0]).toMatchObject({
      lastWriteAt: ago(500),
      missingEvidence: 'write-not-proven',
    });
  });

  it.each([
    ['another step starts', 'running', [start(1, 20, 1)]],
    ['the same step starts its next iteration', 'running', [start(0, 20, 2)]],
    ['the run ends ok', 'ok', [runEnd(20)]],
    ['a resumed run goes on to the next step', 'running', [runStart(10), plan(10), start(1, 9, 1)]],
    ['a stopped run goes on to the next step', 'running', [runEnd(19, 'interrupted'), runStart(10), start(1, 9, 1)]],
  ] as const)('counted once %s', async (_name, status, rest) => {
    const result = await healthOfRun({ entry: { status }, log: [...unproven, ...rest] });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(20), stale: false });
  });
});

describe('the last write of a failed run', () => {
  const failed = [...writtenAt(500), end(1, 21), start(0, 21, 1), end(0, 20, 1), runEnd(19, 'error')];

  it.each([
    ['goes on to the next step', start(1, 9, 1)],
    ['executes the step again', start(0, 9, 1)],
  ])('stays unproven when a resumed run %s', async (_name, next) => {
    const result = await healthOfRun({ log: [...failed, runStart(10), next] });
    expect(result.keyList[0]).toMatchObject({
      lastWriteAt: ago(500),
      missingEvidence: 'write-not-proven',
      unprovenWriteAt: ago(20),
    });
  });
});

it('a run that failed before any step leaves nothing unproven', async () => {
  const result = await healthOfRun({
    entry: { status: 'error' },
    log: [runStart(9), plan(9), { ...runEnd(8, 'error'), steps_total: 0 }],
  });
  expect(result.keyList[0]).toMatchObject({ stale: true });
  expect(result.keyList[0]).not.toHaveProperty('unprovenWriteAt');
});

describe('missing evidence is never guessed', () => {
  const NO_PLAN = 'the log of the run has no run.plan';
  const NO_STEPS =
    'the log of the run has no step events (logs.steps is off, or no step has started)';

  it.each([
    ['no log', undefined, 'log-missing', 'the log of the run is missing'],
    ['an empty log', [], 'no-run-plan', NO_PLAN],
    ['no run.plan', [runStart(9), start(0, 9), end(0, 8), start(1, 8)], 'no-run-plan', NO_PLAN],
    ['only the end of a step, and no run.plan', [rotate(9), end(0, 8), runEnd(7)], 'no-run-plan', NO_PLAN],
    ['a process that logged nothing, and no run.plan', [runStart(9), runStart(8), { ...runEnd(7), steps_total: 0 }], 'no-run-plan', NO_PLAN],
    ['a run.plan without steps', [{ ...plan(9), steps: 1 }, start(1, 8)], 'no-run-plan', NO_PLAN],
    ['no step events', [runStart(9), plan(9), beat(0, 1, 1)], 'no-step-events', NO_STEPS],
    ['no step events since a resume', [...writtenAt(500), runStart(3), plan(3)], 'no-step-events', NO_STEPS],
    [
      'an earlier process that logged no steps',
      [runStart(99), plan(99), runStart(9), plan(9), start(1, 9)],
      'no-step-events',
      NO_STEPS,
    ],
  ])('%s is unknown', async (_name, log, missingEvidence, why) => {
    const result = await healthOfRun(log === undefined ? {} : { log });
    expect(result.verdict).toBe('unknown');
    expect(result.keyList[0]).toMatchObject({ missingEvidence, missingInRunId: RUN_ID });
    expect(result.keyList[0]).not.toHaveProperty('stale');
    expect(result.reasonList).toStrictEqual([`market_state cannot be checked: ${why}`]);
  });

  it('a crash with no plan is still unhealthy', async () => {
    const result = await healthOfRun({ entry: { started_at: ago(9) }, log: [runStart(9)] }, FRESH_KEYS, DEAD);
    expect(result).toMatchObject({ verdict: 'unhealthy', reasonList: ['the run crashed'] });
  });

  it('a stale key beats another whose log part is gone', async () => {
    const result = await healthOfRun(
      { log: [rotate(30), plan(30), start(2, 30)] },
      { ...FRESH_KEYS, other: { maxAgeMs: 5_000 } },
    );
    expect(result.verdict).toBe('unhealthy');
    expect(result.reasonList).toHaveLength(1);
  });

  it('a run that ended before any step has all its evidence', async () => {
    const result = await healthOfRun({
      entry: { status: 'interrupted', started_at: ago(30), ended_at: ago(29) },
      log: [runStart(30), plan(30), { ...runEnd(29, 'interrupted'), steps_total: 0 }],
    });
    expect(result.keyList[0]?.missingEvidence).toBe('not-written-yet');
  });

  it.each([
    ['whose bootstrap failed before the plan', 'bootstrap-failed', [{ ts: ago(29), event: 'bootstrap.error' }]],
    ['killed before it wrote a log', 'bootstrapping', undefined],
  ] as const)('a run %s wrote nothing', async (_name, status, log) => {
    const result = await healthOfRun(
      { entry: { status, started_at: ago(30) }, ...(log === undefined ? {} : { log }) },
      FRESH_KEYS,
      DEAD,
    );
    expect(result.keyList[0]?.missingEvidence).toBe('not-written-yet');
  });

  it('a run killed as it was resumed may have written before', async () => {
    const result = await healthOfRun(
      { entry: { status: 'bootstrapping' }, log: [runStart(40), start(0, 40), end(0, 30)] },
      FRESH_KEYS,
      DEAD,
    );
    expect(result.keyList[0]?.missingEvidence).toBe('no-run-plan');
  });

  it('uses the last heartbeat for the current step when the log has no step events', async () => {
    const result = await healthOfRun({
      log: [plan(900), beat(0, 700, 5), beat(1, 5, 600_000), { ...beat(2, 1, 1), in_flight_ms: 'x' }],
    });
    expect(result.latestRun?.currentStep).toStrictEqual({
      index: 1,
      label: 's1',
      inFlightMs: 600_000,
      asOf: ago(5),
    });
  });

  it('reads a run whose first process wrote no plan', async () => {
    const result = await healthOfRun({
      log: [runStart(90), end(0, 40), start(1, 40), runStart(30), plan(30), start(1, 30)],
    });
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(40), stale: false });
  });
});

describe('a log whose oldest segments were deleted', () => {
  it('is unknown while the lost part may hold a fresh write', async () => {
    const result = await healthOfRun({ log: [rotate(60), plan(60), start(1, 60)] });
    expect(result.verdict).toBe('unknown');
    expect(result.reasonList).toStrictEqual([
      'market_state cannot be checked: log rotation deleted the part of the log of the run that may show its last write',
    ]);
    expect(result.keyList[0]).toStrictEqual({
      key: 'market_state',
      maxAgeMs: 60_000,
      missingEvidence: 'log-trimmed',
      missingInRunId: RUN_ID,
    });
  });

  it('is stale once the kept part alone is longer than maxAgeMs', async () => {
    const result = await healthOfRun({ log: [rotate(61), plan(61), start(1, 61)] });
    expect(result.verdict).toBe('unhealthy');
    expect(result.keyList[0]).toStrictEqual({
      key: 'market_state',
      maxAgeMs: 60_000,
      ageMs: 61_000,
      ageIsMinimum: true,
      stale: true,
    });
    expect(result.reasonList[0]).toContain('market_state has not been written for at least 1m (maxAgeMs 1m)');
  });

  it('reads across the segments that remain', async () => {
    await writeRun({});
    await writeLines(path.join(dir, `${RUN_ID}.3.ndjson`), [rotate(90), plan(90), start(0, 90), end(0, 20)]);
    await writeLines(path.join(dir, `${RUN_ID}.4.ndjson`), [rotate(20), plan(20), start(1, 20)]);

    const { workflowList } = await health([await writeWorkflow('wf', FRESH_KEYS)]);
    expect(workflowList[0]?.keyList[0]).toMatchObject({ lastWriteAt: ago(20), stale: false });
  });

  it('does not take a later rotation for a deletion', async () => {
    const result = await healthOfRun({
      entry: { started_at: ago(50) },
      log: [runStart(50), plan(50), start(1, 50), rotate(40), plan(40)],
    });
    expect(result.keyList[0]?.missingEvidence).toBe('not-written-yet');
  });
});

describe('a stale key says why', () => {
  const stale = 'market_state was last written 8m ago (maxAgeMs 1m)';

  it.each([
    ['interrupted', ALIVE, [`${stale}: the run was stopped`]],
    ['ok', ALIVE, [`${stale}: the run finished`]],
    ['running', DEAD, ['the run crashed', `${stale}: the run crashed`]],
    ['running', ALIVE, [`${stale}: in step "s1" for 8m`]],
  ] as const)('%s', async (status, probe, reasonList) => {
    const result = await healthOfRun({ entry: { status }, log: writtenAt(500) }, FRESH_KEYS, probe);
    expect(result).toMatchObject({ verdict: 'unhealthy', reasonList });
    expect(result.latestRun?.currentStep === undefined).toBe(status !== 'running' || probe === DEAD);
  });

  it('names the last step error, and no step between two steps', async () => {
    const result = await healthOfRun({
      log: [...writtenAt(500), fail(1, 5)],
      errorLog: [
        fail(1, 90, 'first'),
        fail(1, 5, 'feed is down'),
        { ts: ago(4), event: 'log', message: 'a log line', severity: 'error' },
      ],
    });
    expect(result.reasonList).toStrictEqual([`${stale}: last step error: feed is down`]);
    expect(result.latestRun).toStrictEqual({
      runId: RUN_ID,
      status: 'running',
      startedAt: ago(1000),
      stepsFailed: 2,
      lastStepError: { message: 'feed is down', ts: ago(5) },
    });
    expect(result.warningList).toStrictEqual([]);
  });

  it('joins the step it is in and the last step error', async () => {
    const result = await healthOfRun({ log: writtenAt(500), errorLog: [fail(1, 600)] });
    expect(result.reasonList).toStrictEqual([
      `${stale}: in step "s1" for 8m; last step error: boom`,
    ]);
  });
});

describe('the current step', () => {
  it('may have no usable label, and ignores an event that names no step', async () => {
    const unlabelled = { ...start(1, 500), step: { index: 1, iteration: 0, label: 7 } };
    const result = await healthOfRun({
      log: [plan(500), unlabelled, { ...start(0, 5), step: { label: 'x' } }],
    });
    expect(result.latestRun?.currentStep).toStrictEqual({
      index: 1,
      inFlightMs: 500_000,
      asOf: ago(0),
    });
    expect(result.reasonList[0]).toContain(': in step "step-1" for 8m');
  });

  it('counts from its start, whatever the heartbeats say', async () => {
    const result = await healthOfRun({ log: [plan(500), start(1, 500), beat(1, 5, 10)] });
    expect(result.latestRun?.currentStep).toMatchObject({ inFlightMs: 500_000, asOf: ago(0) });
  });

  it('is forgotten when the run is resumed', async () => {
    const resumed = [...writtenAt(500), runStart(9), plan(9)];
    expect((await healthOfRun({ log: resumed })).latestRun).not.toHaveProperty('currentStep');
    const beating = await healthOfRun({ log: [...resumed, beat(2, 1, 3_000)] });
    expect(beating.latestRun?.currentStep).toMatchObject({ index: 2, inFlightMs: 3_000, asOf: ago(1) });
  });

  it('is absent between two steps', async () => {
    const result = await healthOfRun({ log: [...writtenAt(500), end(1, 499)] });
    expect(result.latestRun).not.toHaveProperty('currentStep');
    expect(result.reasonList).toStrictEqual(['market_state was last written 8m ago (maxAgeMs 1m)']);
  });
});

describe('two runs that log to one file', () => {
  const by = (runId: string, lineList: readonly LogLine[]): LogLine[] =>
    lineList.map((line) => (typeof line === 'string' ? line : { ...line, run_id: runId }));
  const shared = (): string => path.join(dir, 'shared.ndjson');
  /** The run judged, and another one of workflow `x`, both live, with one log and one error log. */
  async function healthOf(
    log: readonly LogLine[],
    { entry = {}, errorLog = [] }: Pick<RunFixture, 'entry' | 'errorLog'> = {},
    probe: ProbeFn = ALIVE,
  ): Promise<WorkflowHealth> {
    const paths = { log_path: shared(), error_log_path: path.join(dir, 'shared.error.ndjson') };
    await writeRun({ entry: { run_id: 'run-x', workflow: 'x', ...paths } });
    return healthOfRun({ entry: { ...paths, ...entry }, log, errorLog }, FRESH_KEYS, probe);
  }
  /** Writes step 0 of `x` at each instant. Its plan binds the same steps to other keys. */
  const other = (...atList: number[]): LogLine[] =>
    by('run-x', atList.flatMap((at, i) => [start(0, at, i), end(0, at, i), start(1, at, i)]));
  const otherPlan = (at: number): LogLine =>
    by('run-x', [{ ...plan(at), steps: [{ index: 1, output: { out: 'x:out' } }] }])[0]!;

  it('is not fresh on the writes of the other run', async () => {
    const result = await healthOf([
      ...by(RUN_ID, writtenAt(500)),
      ...by('run-x', [runStart(400)]),
      otherPlan(400),
      ...other(9, 5),
    ]);
    expect(result).toMatchObject({
      verdict: 'unhealthy',
      latestRun: { currentStep: { index: 1, inFlightMs: 500_000 } },
      keyList: [{ lastWriteAt: ago(500), stale: true }],
    });
  });

  it('is fresh on its own write, whatever the other run did since', async () => {
    const result = await healthOf([
      ...by(RUN_ID, writtenAt(10)),
      ...by('run-x', [runStart(9), plan(9), start(2, 9), end(2, 8), runEnd(7, 'error')]),
    ]);
    expect(result).toMatchObject({ verdict: 'healthy', keyList: [{ lastWriteAt: ago(10) }] });
  });

  it('counts only its own failed steps', async () => {
    const result = await healthOf(by(RUN_ID, writtenAt(10)), {
      errorLog: [...by(RUN_ID, [fail(1, 9, 'mine')]), ...by('run-x', [fail(1, 8, 'theirs')])],
    });
    expect(result.latestRun).toMatchObject({ stepsFailed: 1, lastStepError: { message: 'mine' } });
  });

  it('has written nothing when it was killed before it logged, whatever the other run logged', async () => {
    const entry = { status: 'bootstrapping', started_at: ago(30) } as const;
    const result = await healthOf([otherPlan(40), ...other(9)], { entry }, DEAD);
    expect(result.keyList[0]?.missingEvidence).toBe('not-written-yet');
  });

  describe('that has rolled', () => {
    const young = { started_at: ago(50) };
    const itsStart = by(RUN_ID, [runStart(50), plan(50), start(1, 50)]);

    it.each([
      ['by the other run', [...itsStart, ...by('run-x', [rotate(40)]), otherPlan(40), ...other(9)]],
      ['before it started', [...other(70), ...by('run-x', [rotate(60)]), otherPlan(60), ...itsStart]],
      ['while it was starting', [...other(70), ...by('run-x', [rotate(45)]), otherPlan(45), ...by(RUN_ID, [runStart(40), plan(40), start(1, 40)])]],
      ['by its own first line', [...other(70), ...by(RUN_ID, [rotate(50)]), ...itsStart]],
      ['and lost only what is older than it', [...by('run-x', [rotate(60)]), otherPlan(60), ...itsStart]],
    ])('%s has all its evidence', async (_name, log) => {
      const result = await healthOf(log, { entry: young });
      expect(result.keyList[0]?.missingEvidence).toBe('not-written-yet');
    });

    it('may have lost its write up to its own first line that is left', async () => {
      const log = [
        ...by('run-x', [rotate(400)]),
        otherPlan(400),
        ...by(RUN_ID, [rotate(30), plan(30), start(1, 30)]),
      ];
      const result = await healthOf(log);
      expect(result.keyList[0]).toMatchObject({ missingEvidence: 'log-trimmed', missingInRunId: RUN_ID });

      const later = await healthOf([...log.slice(0, 2), ...by(RUN_ID, [rotate(61), plan(61), start(1, 61)])]);
      expect(later.keyList[0]).toMatchObject({ ageMs: 61_000, ageIsMinimum: true, stale: true });
    });

    it.each(['running', 'bootstrapping'] as const)('may have lost all of a %s run', async (status) => {
      const result = await healthOf([...by('run-x', [rotate(400)]), otherPlan(400), ...other(9)], {
        entry: { status },
      });
      expect(result.keyList[0]?.missingEvidence).toBe('log-trimmed');
    });
  });

  describe('and one crashed', () => {
    const latestRunId = async (): Promise<string | undefined> =>
      (await health([await writeWorkflow('wf', FRESH_KEYS)], DEAD)).workflowList[0]?.latestRun?.runId;
    /** Crashed after `log`, while a run that started later ended ok 20 seconds ago. */
    async function crashedBefore(log: readonly LogLine[]): Promise<void> {
      await writeRun({ entry: { run_id: 'run-c', started_at: ago(300), log_path: shared() } });
      await writeRun({
        entry: { run_id: 'run-b', status: 'ok', started_at: ago(200), ended_at: ago(20), log_path: shared() },
        log,
      });
    }

    it('dates it by its own last event, not by the file', async () => {
      await crashedBefore([
        ...by('run-c', [runStart(300), plan(300), start(0, 300)]),
        ...by('run-b', [runStart(200), plan(200), start(0, 200), end(0, 20), runEnd(20)]),
        ...by('run-x', [rotate(9), plan(9), start(0, 9)]),
      ]);
      const { workflowList } = await health([await writeWorkflow('wf', FRESH_KEYS)], DEAD);
      expect(workflowList[0]).toMatchObject({ verdict: 'healthy', latestRun: { runId: 'run-b' } });
    });

    it('finds that event across long lines, damage and segments', async () => {
      const long = { ...start(0, 5), input: { text: 'é'.repeat(100_000) } };
      await crashedBefore([...by('run-c', [runStart(300)]), ...by('run-b', [runStart(200), runEnd(20)])]);
      await writeLines(path.join(dir, 'shared.1.ndjson'), [
        ...by('run-x', [rotate(100)]),
        ...by('run-c', [long, { ...start(0, 1), ts: 'today' }]),
        '{"cut',
        ...by('run-x', [long, long]),
      ]);
      await writeLines(path.join(dir, 'shared.2.ndjson'), by('run-x', [rotate(4), start(0, 4)]));
      expect(await latestRunId()).toBe('run-c');
    });

    it('gives up far from the end of the file, and goes by its start', async () => {
      const text = 'x'.repeat(1024 * 1024);
      const filler = Array.from({ length: 9 }, () => ({ ...start(0, 4), input: { text } }));
      const log = [...by('run-b', [runEnd(20)]), ...by('run-c', [start(0, 10)])];
      await crashedBefore([...log, ...by('run-x', filler.slice(0, 7))]);
      expect(await latestRunId()).toBe('run-c');
      await crashedBefore([...log, ...by('run-x', filler)]);
      expect(await latestRunId()).toBe('run-b');
    });

    it('goes by its start when it logged nothing', async () => {
      await crashedBefore([...by('run-b', [runStart(200), runEnd(20)]), ...by('run-x', [start(0, 9)])]);
      expect(await latestRunId()).toBe('run-b');
    });
  });
});

describe('a healthy workflow whose latest run was stopped', () => {
  const stopped = { status: 'interrupted', ended_at: ago(5) } as const;
  const log = [...writtenAt(10), end(1, 5), runEnd(5, 'interrupted')];

  it('says so in a warning', async () => {
    expect(await healthOfRun({ entry: stopped, log })).toMatchObject({
      verdict: 'healthy',
      reasonList: ['market_state was last written 10s ago (maxAgeMs 1m)'],
      warningList: ['the run was stopped'],
    });
  });

  it('is not warned about twice when that is a reason already', async () => {
    const result = await healthOfRun({ entry: stopped, log }, { market_state: { maxAgeMs: 1_000 } });
    expect(result).toMatchObject({ verdict: 'unhealthy', warningList: [] });
  });
});

describe('an ok run with failed steps', () => {
  it('stays healthy, with a warning', async () => {
    const result = await healthOfRun(
      { entry: { status: 'ok', ended_at: ago(5), steps_failed: 3 }, errorLog: [fail(1, 9)] },
      {},
    );
    expect(result).toMatchObject({
      verdict: 'healthy',
      warningList: ['3 steps failed, last error: boom'],
      latestRun: { stepsFailed: 3, endedAt: ago(5), lastStepError: { message: 'boom' } },
    });
  });

  it('counts the failures of a run that was resumed, and needs no message', async () => {
    const resumed = await healthOfRun(
      { entry: { status: 'ok', steps_failed: 0 }, errorLog: [fail(1, 9)] },
      {},
    );
    expect(resumed.warningList).toStrictEqual(['1 step failed, last error: boom']);

    await fs.rm(path.join(dir, `${RUN_ID}.error.ndjson`));
    const noMessage = await healthOfRun({ entry: { status: 'ok', steps_failed: 2 } }, {});
    expect(noMessage.warningList).toStrictEqual(['2 steps failed']);
  });
});

describe('which run is judged', () => {
  const statusOf = async (probe: ProbeFn = ALIVE) =>
    (await health([await writeWorkflow('wf')], probe)).workflowList[0]?.latestRun?.runId;

  it('the last one to end, of this workflow and this workspace', async () => {
    const ended = (run_id: string, startedAt: number, endedAt: number) => ({
      run_id,
      status: 'ok' as const,
      started_at: ago(startedAt),
      ended_at: ago(endedAt),
    });
    // Resumed after run-b had come and gone: it keeps its `started_at`.
    await writeRun({ entry: ended('run-a', 300, 10) });
    await writeRun({ entry: ended('run-b', 100, 90) });
    await writeRun({ entry: { ...ended('run-c', 5, 1), workflow: 'x' } });
    await writeRun({ entry: { ...ended('run-d', 5, 1), workspace: 'other' } });
    expect(await statusOf()).toBe('run-a');
  });

  it('a live one before any other, and the last started of two', async () => {
    await writeRun({ entry: { run_id: 'run-a', status: 'ok', started_at: ago(5), ended_at: ago(1) } });
    await writeRun({ entry: { run_id: 'run-b', started_at: ago(200) } });
    await writeRun({ entry: { run_id: 'run-c', started_at: ago(100) } });
    await writeRun({ entry: { run_id: 'run-d', started_at: ago(300) } });
    expect(await statusOf()).toBe('run-c');
    await writeRun({ entry: { run_id: 'run-e', status: 'bootstrapping', started_at: ago(50) } });
    expect(await statusOf()).toBe('run-e');
  });

  it('a crashed one is as recent as its log, or its start without one', async () => {
    await writeRun({ entry: { run_id: 'run-a', started_at: ago(300) }, log: [runStart(300), runStart(20)] });
    await writeRun({ entry: { run_id: 'run-b', status: 'ok', started_at: ago(99), ended_at: ago(50) } });
    await writeRun({ entry: { run_id: 'run-c', started_at: ago(30) } });
    expect(await statusOf(DEAD)).toBe('run-a');
  });

  it('is not called crashed when it ended after the registry was listed', async () => {
    const entry = await writeRun({});
    const { workflowList } = await health([await writeWorkflow('wf')], () => {
      fsSync.writeFileSync(registryFilePathFor(dir, RUN_ID), JSON.stringify({ ...entry, status: 'ok' }));
      return { alive: false };
    });
    expect(workflowList[0]).toMatchObject({ verdict: 'healthy', latestRun: { status: 'ok' } });
  });

  it('is still crashed when its entry has been pruned since', async () => {
    await writeRun({});
    const { workflowList } = await health([await writeWorkflow('wf')], () => {
      fsSync.rmSync(registryFilePathFor(dir, RUN_ID), { force: true });
      return { alive: false };
    });
    expect(workflowList[0]?.latestRun?.status).toBe('crashed');
  });
});

describe('a key the latest run did not write', () => {
  const KEY = 'market_state';
  /** Run `n` of `wf`, over `endedAt` seconds ago, with `log` or else a log that writes nothing. */
  async function earlier(n: number, endedAt: number, log?: readonly LogLine[]): Promise<void> {
    await writeRun({
      entry: { run_id: `run-${n}`, status: 'ok', started_at: ago(endedAt + 20), ended_at: ago(endedAt) },
      log: log ?? [runStart(endedAt + 20), plan(endedAt + 20), start(1, endedAt + 20), end(1, endedAt), runEnd(endedAt)],
    });
  }
  /** A run that wrote the key when it ended. */
  const writer = (endedAt: number): LogLine[] => [
    runStart(endedAt + 20),
    plan(endedAt + 20),
    start(0, endedAt + 20),
    end(0, endedAt),
    runEnd(endedAt),
  ];
  const latest = (startedAt: number): Promise<RunRegistryEntry> =>
    writeRun({
      entry: { run_id: 'run-live', started_at: ago(startedAt) },
      log: [runStart(startedAt), plan(startedAt), start(1, startedAt)],
    });
  async function makeUnreadable(n: number): Promise<void> {
    await fs.rm(path.join(dir, `run-${n}.ndjson`));
    await fs.mkdir(path.join(dir, `run-${n}.ndjson`));
  }
  const judge = async (keys: Record<string, { maxAgeMs?: number }> = FRESH_KEYS) =>
    (await health([await writeWorkflow('wf', keys)])).workflowList[0]!;

  /** The runs whose main log `judge` opens, in order. */
  async function judgeAndListReads(keys?: Record<string, { maxAgeMs?: number }>) {
    const opened = vi.spyOn(fsSync, 'createReadStream');
    const result = await judge(keys);
    const readList = opened.mock.calls
      .map(([file]) => path.basename(String(file), '.ndjson'))
      .filter((name) => !name.endsWith('.error'));
    return { result, readList };
  }

  it('is fresh on the write of an earlier run', async () => {
    await latest(20);
    await earlier(1, 30);
    await earlier(2, 55, writer(55));
    expect(await judge()).toMatchObject({
      verdict: 'healthy',
      reasonList: [`${KEY} was last written 55s ago by an earlier run (maxAgeMs 1m)`],
      keyList: [{ lastWriteAt: ago(55), writtenByRunId: 'run-2', ageMs: 55_000, stale: false }],
    });
  });

  it('is stale on the write of an earlier run, still dated when that costs one log', async () => {
    await latest(20);
    await earlier(1, 7_200, writer(7_200));
    await earlier(2, 9_000);
    const { result, readList } = await judgeAndListReads();
    expect(readList).toStrictEqual(['run-live', 'run-1']);
    expect(result).toMatchObject({
      verdict: 'unhealthy',
      reasonList: [`${KEY} was last written 2h ago by an earlier run (maxAgeMs 1m): in step "s1" for 20s`],
      keyList: [{ lastWriteAt: ago(7_200), writtenByRunId: 'run-1', ageMs: 7_200_000, stale: true }],
    });
  });

  it('is unhealthy in a restart loop that never writes, without reading every log', async () => {
    await latest(20);
    for (let n = 1; n <= 6; n += 1) await earlier(n, n * 30);
    const { result, readList } = await judgeAndListReads();
    expect(readList).toStrictEqual(['run-live', 'run-1', 'run-2', 'run-3']);
    // Runs 1 and 2 could make it fresh, run 3 is the one more, run 4 bounds the age.
    expect(result.keyList).toStrictEqual([
      { key: KEY, maxAgeMs: 60_000, ageMs: 120_000, ageIsMinimum: true, stale: true },
    ]);
    expect(result.reasonList[0]).toContain(`${KEY} has not been written for at least 2m (maxAgeMs 1m)`);
  });

  it('is unhealthy when every recorded run ended ok and none wrote it', async () => {
    await earlier(1, 70);
    await earlier(2, 100);
    const result = await judge();
    expect(result.verdict).toBe('unhealthy');
    expect(result.keyList[0]).toMatchObject({ noRecordedWrite: true, ageMs: 120_000 });
    expect(result.reasonList).toStrictEqual([
      `${KEY} has not been written by any recorded run (maxAgeMs 1m): the run finished`,
    ]);
  });

  it('reads no earlier log once the latest write is known', async () => {
    await writeRun({ entry: { run_id: 'run-live', started_at: ago(400) }, log: writtenAt(300) });
    await earlier(1, 300);
    const { result, readList } = await judgeAndListReads();
    expect(readList).toStrictEqual(['run-live']);
    expect(result.keyList[0]).toMatchObject({ lastWriteAt: ago(300), stale: true });
  });

  it('reads on while any one key needs it', async () => {
    await writeRun({ entry: { run_id: 'run-live', started_at: ago(20) }, log: writtenAt(10) });
    await earlier(1, 30, [plan(50), start(1, 50), end(1, 30), runEnd(30)]);
    const result = await judge({ ...FRESH_KEYS, other: { maxAgeMs: 60_000 } });
    expect(result.keyList.map(({ writtenByRunId }) => writtenByRunId)).toStrictEqual(['run-live', 'run-1']);
  });

  it('counts the newest write of overlapping runs', async () => {
    await writeRun({ entry: { run_id: 'run-live', started_at: ago(900) }, log: writtenAt(300) });
    await earlier(1, 40, writer(40));
    await writeRun({ entry: { run_id: 'run-2', started_at: ago(950) }, log: writtenAt(10) });
    expect((await judge()).keyList[0]).toMatchObject({ lastWriteAt: ago(10), writtenByRunId: 'run-2' });
  });

  it.each([
    ['no plan', [runStart(99), start(0, 99), end(0, 40), runEnd(40)], 'no-run-plan', 'the log of an earlier run has no run.plan'],
    ['an empty log', [], 'no-run-plan', 'the log of an earlier run has no run.plan'],
    [
      'no step events',
      [runStart(99), plan(99), runEnd(40)],
      'no-step-events',
      'the log of an earlier run has no step events (logs.steps is off, or no step has started)',
    ],
    [
      'a trimmed log',
      [rotate(50), plan(50), start(1, 50), end(1, 40), runEnd(40)],
      'log-trimmed',
      'log rotation deleted the part of the log of an earlier run that may show its last write',
    ],
  ])('is unknown while an earlier run with %s may have written it', async (_name, log, missingEvidence, why) => {
    await latest(20);
    await earlier(1, 40, log);
    await earlier(2, 200, writer(200));
    expect(await judge()).toMatchObject({
      verdict: 'unknown',
      reasonList: [`${KEY} cannot be checked: ${why}`],
      keyList: [{ lastWriteAt: ago(200), missingEvidence, missingInRunId: 'run-1' }],
    });
    // The same run is too old to have kept this key fresh.
    const strict = await judge({ [KEY]: { maxAgeMs: 30_000 } });
    expect(strict.verdict).toBe('unhealthy');
    expect(strict.keyList[0]).toMatchObject({ ageIsMinimum: true, stale: true });
    expect(strict.reasonList[0]).toContain(`${KEY} has not been written for at least `);
  });

  it('is unknown while an unreadable log may show the write, until its run ended too long ago', async () => {
    await latest(20);
    await earlier(1, 40);
    await makeUnreadable(1);
    expect((await judge()).keyList[0]).toMatchObject({ missingEvidence: 'log-unreadable', missingInRunId: 'run-1' });
    expect((await judge({ [KEY]: { maxAgeMs: 30_000 } })).keyList[0]).toMatchObject({ ageMs: 40_000, stale: true });
  });

  it('is unknown when a crashed run left no log to tell when it last wrote', async () => {
    await writeRun({ entry: { run_id: 'run-1', started_at: ago(900), pid: 7 } });
    await latest(20);
    await earlier(2, 100);
    await earlier(3, 200);
    const { workflowList } = await health([await writeWorkflow('wf', FRESH_KEYS)], (pid) =>
      pid === 7 ? { alive: false } : ALIVE(pid),
    );
    expect(workflowList[0]).toMatchObject({
      verdict: 'unknown',
      reasonList: [`${KEY} cannot be checked: the log of an earlier run is missing`],
      keyList: [{ missingEvidence: 'log-missing', missingInRunId: 'run-1' }],
    });
  });

  it('a fresh write settles it, whatever evidence is missing', async () => {
    await writeRun({ entry: { run_id: 'run-live', started_at: ago(5) }, log: [runStart(5), plan(5)] });
    await earlier(1, 10, writer(10));
    expect((await judge()).verdict).toBe('healthy');
  });
});

describe('a write the log does not prove', () => {
  // The run may have committed it: a split write can commit before a foreign read
  // fails, and the sink drops an event it cannot encode.
  it.each([
    ['the run failed at the commit', 'error', [start(0, 9, 1), end(0, 8, 1), runEnd(7, 'error')], 8],
    ['the run was stopped at the commit', 'interrupted', [start(0, 9, 1), end(0, 8, 1), runEnd(7, 'interrupted')], 8],
    ['the step.end is missing', 'running', [start(0, 9, 1), start(1, 8, 1)], 8],
    ['the step.end of a one-step loop is missing', 'running', [start(0, 9, 1), start(0, 8, 2)], 8],
    ['the last step.end is missing', 'ok', [start(0, 9, 1), runEnd(7)], 7],
  ] as const)('is said to be possible when %s', async (_name, status, rest, at) => {
    const log = [...writtenAt(500), end(1, 20), ...rest];
    const strict = { market_state: { maxAgeMs: (at - 1) * 1000 } };
    const known = await healthOfRun({ entry: { status }, log }, strict);
    expect(known.verdict).toBe('unhealthy');
    expect(known.keyList[0]).toMatchObject({ lastWriteAt: ago(500), unprovenWriteAt: ago(at) });
    expect(known.reasonList.at(-1)).toContain(
      `market_state is last known to have been written 8m ago (maxAgeMs ${at - 1}s), and a write ${at}s ago is not proven`,
    );

    const never = await healthOfRun(
      { entry: { status }, log: [plan(1000), start(1, 1000), end(1, 20), ...rest] },
      strict,
    );
    expect(never.reasonList.at(-1)).toContain(
      `market_state is not known to have been written by any recorded run (maxAgeMs ${at - 1}s), and a write ${at}s ago is not proven`,
    );
  });

  it('leaves the key unknown while that write may keep it fresh', async () => {
    const log = [...writtenAt(500), end(1, 60), start(0, 60, 1), start(1, 60, 1)];
    expect(await healthOfRun({ log })).toMatchObject({
      verdict: 'unknown',
      reasonList: ['market_state cannot be checked: the log of the run does not prove its write 1m ago'],
      keyList: [
        {
          lastWriteAt: ago(500),
          unprovenWriteAt: ago(60),
          missingEvidence: 'write-not-proven',
          missingInRunId: RUN_ID,
        },
      ],
    });
    expect((await healthOfRun({ log }, { market_state: { maxAgeMs: 59_999 } })).keyList[0]).toMatchObject({
      stale: true,
    });
  });

  it('names the run of the last such write', async () => {
    await writeRun({
      entry: { run_id: 'run-old', status: 'ok', started_at: ago(90), ended_at: ago(5) },
      log: [plan(90), start(0, 90), start(1, 20), end(1, 5), runEnd(5)],
    });
    const result = await healthOfRun({ log: [plan(500), start(0, 500), start(1, 30)] });
    expect(result.keyList[0]).toMatchObject({ unprovenWriteAt: ago(20), missingInRunId: 'run-old' });
    expect(result.reasonList[0]).toContain('the log of an earlier run does not prove');
  });

  it.each([
    ['a step that failed', [start(0, 9, 1), { ...fail(0, 8), step: step(0, 1) }, start(1, 7, 1)]],
    ['a step stopped midway', [start(0, 9, 1), runEnd(8, 'interrupted')]],
    ['a step a resumed run starts again', [start(0, 9, 1), end(0, 8, 1), runStart(7), start(0, 7, 1)]],
  ])('is not suspected for %s', async (_name, rest) => {
    const result = await healthOfRun({ log: [...writtenAt(500), end(1, 20), ...rest] });
    expect(result.keyList[0]).not.toHaveProperty('unprovenWriteAt');
  });

  it('is dated by the last of them, in any step or run', async () => {
    const steps = [0, 1].map((index) => ({ index, output: { state: 'wf:market_state' } }));
    await writeRun({
      entry: { run_id: 'run-old', status: 'error', started_at: ago(90), ended_at: ago(5) },
      log: [{ ...plan(90), steps }, start(1, 30), start(0, 20), start(2, 10), start(1, 9, 1), start(2, 5, 1)],
    });
    const result = await healthOfRun({ log: [plan(500), start(1, 500)] });
    expect(result.keyList[0]).toMatchObject({ unprovenWriteAt: ago(5) });
  });

  it('does not matter once a later write is proven', async () => {
    const result = await healthOfRun({
      log: [plan(900), start(0, 900), start(1, 890), end(1, 880), start(0, 880, 1), end(0, 500, 1), start(1, 500, 1)],
    });
    expect(result.keyList[0]).not.toHaveProperty('unprovenWriteAt');
  });
});

describe('the whole workspace', () => {
  it('names the workspace and lists every workflow, whatever is wrong with one', async () => {
    await writeRun({ entry: { status: 'ok' } });
    await fs.writeFile(path.join(dir, 'broken.json'), '{');
    await fs.writeFile(path.join(dir, 'invalid.json'), '{"kind":"Workflow"}');

    const result = await health([
      './missing.json',
      './broken.json',
      './invalid.json',
      await writeWorkflow('never', FRESH_KEYS),
      await writeWorkflow('wf'),
    ]);

    expect(result).toMatchObject({
      workspace: 'ws',
      targetFolder: dir,
      generatedAt: ago(0),
      verdict: 'unknown',
    });
    expect(result.workflowList.map(({ verdict }) => verdict)).toStrictEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'healthy',
    ]);
    for (const { loadError, workflowPath: _path, ...rest } of result.workflowList.slice(0, 3)) {
      expect(loadError).toBeTruthy();
      expect(rest).toStrictEqual({
        verdict: 'unknown',
        reasonList: [`the workflow document does not load: ${loadError}`],
        warningList: [],
        keyList: [],
      });
    }
    expect(result.workflowList[3]).toStrictEqual({
      workflowPath: './never.json',
      workflowName: 'never',
      verdict: 'unknown',
      reasonList: ['the workflow has never run'],
      warningList: [],
      keyList: [{ key: 'market_state', maxAgeMs: 60_000, missingEvidence: 'never-run' }],
    });
  });

  it.each([
    [[], 'unknown'],
    [['ok', 'ok'], 'healthy'],
    [['ok', 'interrupted'], 'unknown'],
    [['error', 'interrupted', 'ok'], 'unhealthy'],
  ] as const)('%j is %s', async (statusList, verdict) => {
    const pathList: string[] = [];
    for (const [index, status] of statusList.entries()) {
      const workflow = `wf${index}`;
      await writeRun({ entry: { run_id: `run-${index}`, workflow, status } });
      pathList.push(await writeWorkflow(workflow));
    }
    expect((await health(pathList)).verdict).toBe(verdict);
  });

  it('uses the real clock and process table by default', async () => {
    await writeRun({ entry: { pid: 2 ** 22 + 1 } });
    const before = Date.now();
    const result = await readWorkspaceHealth({
      workspace: { name: 'ws', workflowPathList: [await writeWorkflow('wf')] },
      workspacePath: path.join(dir, 'workspace.yaml'),
      targetFolder: dir,
    });
    expect(Date.parse(result.generatedAt)).toBeGreaterThanOrEqual(before);
    expect(result.workflowList[0]?.latestRun?.status).toBe('crashed');
  });
});

describe('a log that cannot be read', () => {
  // A directory in place of the file fails to read for every user, root included.
  it('is unknown, says so, and does not hide the other workflows', async () => {
    await writeRun({});
    await fs.mkdir(path.join(dir, `${RUN_ID}.ndjson`));
    await writeRun({ entry: { run_id: 'run-2', workflow: 'fine', status: 'ok' } });

    const { workflowList } = await health([
      await writeWorkflow('wf', FRESH_KEYS),
      await writeWorkflow('fine'),
    ]);

    expect(workflowList.map(({ verdict }) => verdict)).toStrictEqual(['unknown', 'healthy']);
    const { keyList, latestRun, reasonList, warningList } = workflowList[0]!;
    expect(reasonList).toStrictEqual([
      'market_state cannot be checked: the log of the run could not be read',
    ]);
    expect(keyList[0]?.missingEvidence).toBe('log-unreadable');
    expect(latestRun?.logError).toContain('EISDIR');
    expect(warningList).toStrictEqual([`a log could not be read: ${latestRun?.logError}`]);
  });

  it('an unreadable error log costs only the error messages', async () => {
    await fs.mkdir(path.join(dir, `${RUN_ID}.error.ndjson`));
    const result = await healthOfRun({ log: writtenAt(10) });
    expect(result.verdict).toBe('healthy');
    expect(result.latestRun?.stepsFailed).toBe(0);
    expect(result.latestRun?.logError).toContain('EISDIR');
    expect(result.warningList).toHaveLength(1);
  });
});
