import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { explainStep } from '../../src/observe/explain.js';
import type {
  ExplainedInput,
  ExplainedStep,
  InputSource,
  StepExplanation,
  StepNotFound,
} from '../../src/observe/explain-types.js';
import { registryFilePathFor, runsDirFor } from '../../src/observe/registry-read.js';
import type { RunRegistryEntry } from '../../src/observe/types.js';

// ---------------------------------------------------------------------------
// `explainStep` over real files: workflow documents, registry entries and NDJSON
// logs laid down by hand. `explain-real-run.test.ts` checks the same function
// against logs and a store the runner wrote.
//
// Times are milliseconds after T0. `exec` reads guard:ok, `guard` reads
// market:mark and its own floor, `market` reads its own mark and delta.
// ---------------------------------------------------------------------------

const T0 = Date.parse('2026-08-15T12:00:00.000Z');
const at = (ms: number): string => new Date(T0 + ms).toISOString();

let dir: string;
let targetFolder: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-explain-'));
  targetFolder = path.join(dir, '.rawbox');
  await fs.mkdir(runsDirFor(targetFolder), { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

// -- Events ------------------------------------------------------------------

type LogLine = Record<string, unknown> | string;
type Values = Record<string, unknown>;

const step = (index: number, iteration: number) => ({
  index,
  iteration,
  label: `s${index}`,
  operation: `op/${index}`,
});
const runStart = (ms: number) => ({ ts: at(ms), event: 'run.start' });
const runEnd = (ms: number, outcome = 'ok', steps_total = 1) => ({
  ts: at(ms),
  event: 'run.end',
  outcome,
  steps_total,
});
const seed = (ms: number, keys: string[]) => ({
  ts: at(ms),
  event: 'storage.seed',
  keys,
  duration_ms: 1,
});
const start = (index: number, ms: number, input?: Values, iteration = 0) => ({
  ts: at(ms),
  event: 'step.start',
  step: step(index, iteration),
  ...(input === undefined ? {} : { input }),
});
/** Step 1 stands for the step that closes a loop: it jumps back to step 0. */
const end = (index: number, ms: number, output?: Values, iteration = 0) => ({
  ts: at(ms),
  event: 'step.end',
  step: step(index, iteration),
  outcome: 'ok',
  duration_ms: 1,
  ...(output === undefined ? {} : { output: index === 1 ? { label: 's0', ...output } : output }),
});
/** The whole of step 1, between two executions of step 0. */
const loop = (ms: number, iteration = 0) => [
  start(1, ms, {}, iteration),
  end(1, ms + 1, {}, iteration),
];
const fail = (index: number, ms: number, error: Values, iteration = 0) => ({
  ...end(index, ms, undefined, iteration),
  outcome: 'error',
  error,
});
const rotate = (ms: number) => ({ ts: at(ms), event: 'log.rotate' });

type Bindings = Record<string, string>;
interface PlanStep {
  readonly input?: Bindings;
  readonly output?: Bindings;
  readonly error?: Bindings;
}
const plan = (ms: number, ...stepList: PlanStep[]) => ({
  ts: at(ms),
  event: 'run.plan',
  steps: stepList.map(({ input = {}, output = {}, error = {} }, index) => ({
    index,
    label: `s${index}`,
    input,
    output,
    error,
  })),
});

const EXEC_PLAN: PlanStep[] = [
  { input: { condition: 'guard:ok', yes: 'exec:yes' } },
  { input: { ms: 'exec:ms' } },
];
const GUARD_PLAN: PlanStep[] = [
  {
    input: { a: 'market:mark', b: 'guard:floor' },
    output: { result: 'guard:ok' },
    error: { message: 'guard:ok' },
  },
  {},
];
const MARKET_PLAN: PlanStep[] = [
  { input: { value: 'market:mark', step: 'market:delta' }, output: { value: 'market:mark' } },
  {},
];

// -- Files -------------------------------------------------------------------

const KV = { name: 'lmdb-kv', valueSizeMax: 100 };
const FIFO = { name: 'lmdb-fifo', valueSizeMax: 100, queueSizeMax: 8 };

/** The documents, which here are the only evidence of what is a queue. */
async function writeDocuments(
  keysByWorkflow: Record<string, Record<string, object>> = {},
  workspace: object = {},
): Promise<void> {
  const nameList = [...new Set(['exec', 'guard', 'market', ...Object.keys(keysByWorkflow)])];
  for (const name of nameList) {
    await fs.writeFile(
      path.join(dir, `${name}.json`),
      JSON.stringify({
        kind: 'Workflow',
        formatVersion: '1.0',
        name,
        storage: { defaultStrategy: KV, keys: keysByWorkflow[name] ?? {} },
        steps: [],
      }),
    );
  }
  await fs.writeFile(
    path.join(dir, 'workspace.json'),
    JSON.stringify({
      kind: 'Workspace',
      name: 'ws',
      workflowPathList: nameList.map((name) => `./${name}.json`),
      ...workspace,
    }),
  );
}

const toText = (lineList: readonly LogLine[]): string =>
  lineList.map((line) => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join('');

interface RunFixture {
  readonly runId?: string;
  readonly startedMs?: number;
  /** One list per segment, or the only one's lines. */
  readonly log?: readonly LogLine[];
  readonly segmentList?: readonly (readonly [index: number, lineList: readonly LogLine[]])[];
  readonly entry?: Partial<RunRegistryEntry>;
}

/** When a log was last written to, as the file system tells: its last event. */
async function writeSegment(filePath: string, lineList: readonly LogLine[]): Promise<void> {
  await fs.writeFile(filePath, toText(lineList));
  const tsList = lineList.flatMap((line) => (typeof line === 'string' ? [] : [String(line['ts'])]));
  const last = new Date(tsList.at(-1) ?? T0);
  await fs.utimes(filePath, last, last);
}

async function writeRun(
  workflow: string,
  { runId = `run-${workflow}`, startedMs = 0, log, segmentList, entry = {} }: RunFixture,
): Promise<RunRegistryEntry> {
  const full: RunRegistryEntry = {
    format: 1,
    run_id: runId,
    workspace: 'ws',
    workflow,
    pid: 1,
    pid_started_at: 0,
    started_at: at(startedMs),
    log_path: path.join(dir, `${runId}.ndjson`),
    error_log_path: path.join(dir, `${runId}.error.ndjson`),
    status: 'running',
    ...entry,
  };
  await fs.writeFile(registryFilePathFor(targetFolder, runId), JSON.stringify(full));
  await fs.rm(full.log_path, { force: true });
  for (const [index, lineList] of segmentList ?? (log === undefined ? [] : [[0, log] as const])) {
    await writeSegment(
      path.join(dir, index === 0 ? `${runId}.ndjson` : `${runId}.${index}.ndjson`),
      lineList,
    );
  }
  return full;
}

/** `exec`, whose step 0 reads guard:ok at 1000 (between 990 and 1000). */
function writeExec(condition: unknown = true, isRecorded = true): Promise<RunRegistryEntry> {
  return writeRun('exec', {
    log: [
      runStart(980),
      plan(985, ...EXEC_PLAN),
      seed(990, ['yes', 'ms']),
      start(0, 1000, isRecorded ? { condition, yes: 'go' } : undefined),
      end(0, 1001, isRecorded ? { label: 'go' } : undefined),
    ],
  });
}

/** `guard` with these events after its seeding at 100. */
const guardLog = (...lineList: LogLine[]): LogLine[] => [
  runStart(90),
  plan(95, ...GUARD_PLAN),
  seed(100, ['floor', 'ok']),
  ...lineList,
];

// -- Asking ------------------------------------------------------------------

async function explained(
  run: RunRegistryEntry,
  stepArg = 's0',
  { depth, iteration }: { depth?: number; iteration?: number } = {},
): Promise<StepExplanation> {
  const result = await explainStep(
    { targetFolder, run, step: stepArg, ...(iteration === undefined ? {} : { iteration }) },
    depth === undefined ? {} : { depth },
  );
  return result._unsafeUnwrap();
}

async function notFound(
  run: RunRegistryEntry,
  stepArg: string,
  iteration?: number,
): Promise<StepNotFound> {
  const result = await explainStep({
    targetFolder,
    run,
    step: stepArg,
    ...(iteration === undefined ? {} : { iteration }),
  });
  return result._unsafeUnwrapErr();
}

function inputOf({ inputList }: ExplainedStep, field: string): ExplainedInput {
  const input = inputList?.find((candidate) => candidate.field === field);
  expect(input, `input ${field}`).toBeDefined();
  return input!;
}

/** The source of `condition`, for the only read of `exec`. */
async function conditionSource(run: RunRegistryEntry, depth?: number): Promise<InputSource> {
  const { step: root } = await explained(run, 's0', depth === undefined ? {} : { depth });
  return inputOf(root, 'condition').source;
}

/** A source without the step it leads to, for a short comparison. */
function linkOf(source: InputSource): object {
  if (source.kind !== 'step') return source;
  const { step: writer, ...link } = source;
  return { ...link, writer: `${writer.runId}/${writer.index}#${writer.iteration}` };
}

const unknown = (reason: string, more: object = {}) => ({ kind: 'unknown', reason, ...more });

// ---------------------------------------------------------------------------

describe('explaining a step across workflows', () => {
  async function writeBot(): Promise<RunRegistryEntry> {
    await writeDocuments();
    await writeRun('market', {
      log: [
        runStart(0),
        plan(5, ...MARKET_PLAN),
        seed(10, ['mark', 'delta']),
        start(0, 20, { value: 100, step: -1 }),
        end(0, 21, { value: 99 }),
        start(1, 22, {}),
        end(1, 300, {}),
        start(0, 310, { value: 99, step: -1 }, 1),
        end(0, 311, { value: 98 }, 1),
        start(1, 313, {}, 1),
      ],
    });
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, { a: 98, b: 99 }),
        end(0, 401, { result: false }),
        start(1, 402, {}),
      ),
    });
    return writeExec(false);
  }

  it('gives the whole chain at the default depth', async () => {
    const run = await writeBot();
    const from = 'workflow-document';
    const inferred = { inferred: true, valueConfirmed: true };
    const seeded = (runId: string, ms: number) => ({
      kind: 'seed',
      inferred: true,
      valueConfirmed: false,
      runId,
      seededAt: at(ms),
    });

    expect(await explained(run)).toEqual({
      workspace: 'ws',
      depth: 3,
      step: {
        workflow: 'exec',
        runId: 'run-exec',
        index: 0,
        iteration: 0,
        label: 's0',
        operation: 'op/0',
        startedAt: at(1000),
        endedAt: at(1001),
        durationMs: 1,
        outcome: 'ok',
        output: { label: 'go' },
        inputList: [
          {
            field: 'condition',
            key: 'guard:ok',
            keyKind: { kind: 'plain', from },
            value: false,
            source: {
              kind: 'step',
              ...inferred,
              writtenAt: at(401),
              binding: 'output',
              field: 'result',
              step: {
                workflow: 'guard',
                runId: 'run-guard',
                index: 0,
                iteration: 0,
                label: 's0',
                operation: 'op/0',
                startedAt: at(400),
                endedAt: at(401),
                durationMs: 1,
                outcome: 'ok',
                output: { result: false },
                inputList: [
                  {
                    field: 'a',
                    key: 'market:mark',
                    keyKind: { kind: 'plain', from },
                    value: 98,
                    source: {
                      kind: 'step',
                      ...inferred,
                      writtenAt: at(311),
                      binding: 'output',
                      field: 'value',
                      step: {
                        workflow: 'market',
                        runId: 'run-market',
                        index: 0,
                        iteration: 1,
                        label: 's0',
                        operation: 'op/0',
                        startedAt: at(310),
                        endedAt: at(311),
                        durationMs: 1,
                        outcome: 'ok',
                        output: { value: 98 },
                        inputList: [
                          {
                            field: 'value',
                            key: 'market:mark',
                            keyKind: { kind: 'plain', from },
                            value: 99,
                            source: {
                              kind: 'step',
                              ...inferred,
                              writtenAt: at(21),
                              binding: 'output',
                              field: 'value',
                              step: {
                                workflow: 'market',
                                runId: 'run-market',
                                index: 0,
                                iteration: 0,
                                label: 's0',
                                operation: 'op/0',
                                startedAt: at(20),
                                endedAt: at(21),
                                durationMs: 1,
                                outcome: 'ok',
                                output: { value: 99 },
                                notExpanded: 'already-on-path',
                              },
                            },
                          },
                          {
                            field: 'step',
                            key: 'market:delta',
                            keyKind: { kind: 'plain', from },
                            value: -1,
                            source: seeded('run-market', 10),
                          },
                        ],
                      },
                    },
                  },
                  {
                    field: 'b',
                    key: 'guard:floor',
                    keyKind: { kind: 'plain', from },
                    value: 99,
                    source: seeded('run-guard', 100),
                  },
                ],
              },
            },
          },
          {
            field: 'yes',
            key: 'exec:yes',
            keyKind: { kind: 'plain', from },
            value: 'go',
            source: seeded('run-exec', 990),
          },
        ],
      },
    });
  });

  it('stops at the depth asked for, and says that there is more', async () => {
    const run = await writeBot();
    const source = await conditionSource(run, 1);
    expect(source).toMatchObject({ kind: 'step', step: { notExpanded: 'depth-limit' } });
    expect(source).not.toHaveProperty('step.inputList');

    const deeper = await conditionSource(run, 2);
    expect(deeper).toMatchObject({
      step: { inputList: [{ source: { step: { notExpanded: 'depth-limit' } } }, {}] },
    });
  });

  it('does not say that there is more below a step without inputs', async () => {
    await writeDocuments();
    await writeRun('guard', {
      log: [
        runStart(0),
        plan(1, { output: { result: 'guard:ok' } }),
        start(0, 2, {}),
        end(0, 3, { result: true }),
        runEnd(4),
      ],
    });
    const source = await conditionSource(await writeExec(), 1);
    expect(source).toMatchObject({ kind: 'step', step: { inputList: [] } });
    expect(source).not.toHaveProperty('step.notExpanded');
  });

  it('follows the same source from two inputs', async () => {
    await writeDocuments();
    const bindings = { x: 'guard:ok', y: 'guard:ok' };
    await writeRun('guard', {
      log: guardLog(start(0, 400, { a: 1, b: 2 }), end(0, 401, { result: 7 }), start(1, 402, {})),
    });
    const run = await writeRun('exec', {
      log: [runStart(980), plan(985, { input: bindings }), start(0, 1000, { x: 7, y: 7 })],
    });
    const { step: root } = await explained(run);
    expect(inputOf(root, 'x').source).toMatchObject({ step: { workflow: 'guard', inputList: [{}, {}] } });
    expect(inputOf(root, 'y').source).toEqual(inputOf(root, 'x').source);
  });

  it('keeps a step on another branch expandable', async () => {
    await writeDocuments();
    // Both inputs of step 2 come from step 1, by different keys, and step 1 from step 0.
    const run = await writeRun('exec', {
      log: [
        runStart(0),
        plan(
          1,
          { output: { v: 'exec:a' } },
          { input: { a: 'exec:a' }, output: { p: 'exec:p', q: 'exec:q' } },
          { input: { p: 'exec:p', q: 'exec:q' } },
        ),
        start(0, 2, {}),
        end(0, 3, { v: 1 }),
        start(1, 4, { a: 1 }),
        end(1, 5, { p: 2, q: 3 }),
        start(2, 6, { p: 2, q: 3 }),
      ],
    });
    const { step: root } = await explained(run, 's2');
    for (const field of ['p', 'q']) {
      expect(inputOf(root, field).source).toMatchObject({
        field,
        step: { index: 1, inputList: [{ source: { step: { index: 0, inputList: [] } } }] },
      });
    }
  });
});

describe('which writes count', () => {
  beforeEach(() => writeDocuments());

  it('an errors: binding of a failed step the run went on from', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, { a: 1, b: 2 }),
        fail(0, 401, { message: 'no feed' }),
        start(1, 402, {}),
      ),
    });
    const source = await conditionSource(await writeExec('no feed'));
    expect(linkOf(source)).toEqual({
      kind: 'step',
      inferred: true,
      valueConfirmed: true,
      writtenAt: at(401),
      binding: 'error',
      field: 'message',
      writer: 'run-guard/0#0',
    });
    expect(source).toMatchObject({ step: { outcome: 'error', error: { message: 'no feed' } } });
  });

  it('not a failed step that ended the run', async () => {
    const error = { message: 'x' };
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, {}),
        end(0, 401, { result: 'x' }),
        start(1, 402, {}),
        end(1, 499, {}),
        start(0, 500, {}, 1),
        fail(0, 501, error, 1),
        { ...runEnd(502, 'error', 3), error },
      ),
    });
    expect(linkOf(await conditionSource(await writeExec('x')))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it('the last step of a run that ended ok', async () => {
    await writeRun('guard', {
      log: guardLog(start(0, 400, {}), end(0, 401, { result: 1 }), runEnd(402)),
    });
    const source = await conditionSource(await writeExec(1));
    expect(linkOf(source)).toMatchObject({ valueConfirmed: true, writer: 'run-guard/0#0' });
    expect(source).not.toHaveProperty('ambiguous');
  });

  it('a step the log ends on, by its value only', async () => {
    const lineList = [
      start(0, 300, {}),
      end(0, 301, { result: 1 }),
      ...loop(302),
      start(0, 400, {}, 1),
      end(0, 401, { result: 2 }, 1),
    ];
    await writeRun('guard', { log: guardLog(...lineList) });
    expect(linkOf(await conditionSource(await writeExec(2)))).toMatchObject({
      writer: 'run-guard/0#1',
    });
    expect(linkOf(await conditionSource(await writeExec(1)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it('the attempt a resumed run repeated, not the one whose outputs were lost', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, { a: 1, b: 9 }),
        end(0, 401, { result: 'same' }),
        runStart(500),
        plan(501, ...GUARD_PLAN),
        start(0, 502, { a: 2, b: 9 }),
        end(0, 503, { result: 'same' }),
        start(1, 504, {}),
      ),
    });
    const source = await conditionSource(await writeExec('same'));
    expect(source).toMatchObject({ writtenAt: at(503), step: { startedAt: at(502) } });
    expect(source).not.toHaveProperty('ambiguous');
  });

  it('a write committed before the process died, once the resumed run goes on after it', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, {}),
        end(0, 401, { result: 1 }),
        runStart(2000),
        plan(2001, ...GUARD_PLAN),
        start(1, 2002, {}),
      ),
    });
    expect(linkOf(await conditionSource(await writeExec(1)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it('never a write that came after the read', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, {}),
        end(0, 401, { result: 1 }),
        ...loop(402),
        start(0, 1001, {}, 1),
        end(0, 1002, { result: 1 }, 1),
        start(1, 1003, {}),
      ),
    });
    expect(linkOf(await conditionSource(await writeExec(1)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it('the last of two fields bound to one key', async () => {
    await writeRun('guard', {
      log: [
        runStart(0),
        plan(1, { output: { first: 'guard:ok', second: 'guard:ok' } }),
        start(0, 2, {}),
        end(0, 3, { first: 1, second: 2 }),
        runEnd(4),
      ],
    });
    expect(linkOf(await conditionSource(await writeExec(2)))).toMatchObject({ field: 'second' });
  });

  it('compares objects by content, whatever the order of their fields', async () => {
    await writeRun('guard', {
      log: guardLog(start(0, 400, {}), end(0, 401, { result: { a: 1, b: [2] } }), runEnd(402)),
    });
    expect(linkOf(await conditionSource(await writeExec({ b: [2], a: 1 })))).toMatchObject({
      valueConfirmed: true,
    });
  });
});

describe('seeds', () => {
  beforeEach(() => writeDocuments());

  const seeded = (runId: string, ms: number) => ({
    kind: 'seed',
    inferred: true,
    valueConfirmed: false,
    runId,
    seededAt: at(ms),
  });
  const earlierRun: RunFixture = {
    runId: 'run-old',
    log: [
      runStart(0),
      plan(1, ...GUARD_PLAN),
      seed(2, ['ok']),
      start(0, 3, {}),
      end(0, 4, { result: 'v' }),
      runEnd(5),
    ],
  };

  it('a later seeding supersedes an earlier write, of the same value or not', async () => {
    await writeRun('guard', earlierRun);
    await writeRun('guard', { startedMs: 90, log: guardLog(start(0, 101, {})) });
    expect(await conditionSource(await writeExec('v'))).toEqual(seeded('run-guard', 100));
  });

  it('a value outlives the run that wrote it', async () => {
    await writeRun('guard', earlierRun);
    await writeRun('guard', {
      startedMs: 90,
      log: [
        runStart(90),
        plan(95, {}, ...GUARD_PLAN),
        seed(100, ['floor']),
        start(0, 101, {}),
        end(0, 102, {}),
        runEnd(103),
      ],
    });
    expect(linkOf(await conditionSource(await writeExec('v')))).toMatchObject({
      writer: 'run-old/0#0',
    });
  });

  it('a run that failed to start hides nothing', async () => {
    await writeRun('guard', earlierRun);
    await writeRun('guard', {
      startedMs: 90,
      log: [
        runStart(90),
        { ts: at(91), event: 'bootstrap.error', stage: 'lock' },
        runEnd(92, 'error', 0),
      ],
    });
    await writeRun('guard', {
      runId: 'run-unborn',
      startedMs: 95,
      entry: { status: 'bootstrap-failed', ended_at: at(96) },
    });
    expect(linkOf(await conditionSource(await writeExec('v')))).toMatchObject({
      writer: 'run-old/0#0',
    });
  });

  it('a key no step writes keeps its seed, whatever the log lost since', async () => {
    const run = await writeRun('exec', {
      log: [
        runStart(980),
        plan(985, ...EXEC_PLAN),
        seed(990, ['yes', 'ms']),
        start(1, 992, { ms: 5 }),
        'not json',
        start(1, 1000, { ms: 5 }, 2),
      ],
    });
    const { step: root } = await explained(run, 's1');
    expect(inputOf(root, 'ms').source).toEqual(seeded('run-exec', 990));
  });
});

describe('a write the log does not show, or does not prove', () => {
  /** An older run that wrote ok, which a wrong answer would name. */
  beforeEach(async () => {
    await writeDocuments();
    await writeRun('guard', {
      runId: 'run-old',
      log: [runStart(0), plan(1, ...GUARD_PLAN), start(0, 10, {}), end(0, 11, { result: true }), runEnd(12)],
    });
  });

  const newRun = (...lineList: LogLine[]): Promise<RunRegistryEntry> =>
    writeRun('guard', {
      runId: 'run-new',
      startedMs: 100,
      log: [runStart(100), plan(101, ...GUARD_PLAN), ...lineList],
    });
  const incomplete = unknown('log-incomplete', { runId: 'run-new' });
  const failedRun = (ms: number, error: object = { message: 'connection lost' }) => ({
    ...runEnd(ms, 'error'),
    error,
  });

  it.each([
    ['another step starts', [start(0, 110, {}), start(1, 120, {}), end(1, 121), runEnd(122, 'ok', 2)]],
    ['the run ends ok', [start(0, 110, {}), runEnd(122)]],
    ['the run fails', [start(0, 110, {}), failedRun(122)]],
    [
      'a resumed run goes on after it',
      [start(0, 110, {}), runStart(200), plan(201, ...GUARD_PLAN), start(1, 202, {})],
    ],
  ])('a step without its end is no proof that it wrote nothing, once %s', async (_name, log) => {
    await newRun(...log);
    expect(await conditionSource(await writeExec(true))).toEqual(incomplete);
    expect(await conditionSource(await writeExec(true, false))).toEqual(incomplete);
  });

  it('a step without its end wrote nothing when the run was stopped or resumed at it', async () => {
    for (const log of [
      [start(0, 110, {}), runEnd(122, 'interrupted', 0)],
      [start(0, 110, {}), runStart(200), plan(201, ...GUARD_PLAN), start(0, 202, {})],
    ]) {
      await newRun(...log);
      const source = await conditionSource(await writeExec(true));
      expect(linkOf(source)).toMatchObject({ writer: 'run-old/0#0' });
      expect(source).not.toHaveProperty('ambiguous');
    }
  });

  it.each([
    ['outputs', end(0, 111, { result: true })],
    ['errors: bindings', fail(0, 111, { message: true })],
  ])('the %s of the last step of a failed run may be stored', async (_name, ended) => {
    await newRun(start(0, 110, {}), ended, failedRun(112));
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-new/0#0',
      valueConfirmed: true,
      ambiguous: true,
    });
    expect(await conditionSource(await writeExec(true, false))).toEqual(
      unknown('values-not-recorded'),
    );
  });

  it('a step whose own failure ended the run wrote nothing', async () => {
    const error = { message: 'boom', stack: 'Error: boom\n    at poll (poll.js:1:1)' };
    await newRun(start(0, 110, {}), fail(0, 111, error), failedRun(112, error));
    const source = await conditionSource(await writeExec(true, false));
    expect(linkOf(source)).toMatchObject({ writer: 'run-old/0#0' });
  });

  it('a resumed run tells whether the run failed before or after the commit', async () => {
    const failed = [start(0, 110, {}), end(0, 111, { result: true }), failedRun(112)];
    const resumed = [runStart(200), plan(201, ...GUARD_PLAN)];
    await newRun(...failed, ...resumed, start(1, 202, {}));
    const committed = await conditionSource(await writeExec(true));
    expect(linkOf(committed)).toMatchObject({ writer: 'run-new/0#0' });
    expect(committed).not.toHaveProperty('ambiguous');

    await newRun(...failed, ...resumed, start(0, 202, {}));
    const repeated = await conditionSource(await writeExec(true));
    expect(linkOf(repeated)).toMatchObject({ writer: 'run-old/0#0' });
    expect(repeated).not.toHaveProperty('ambiguous');
  });

  it('a resumed run that does not go on where the log stopped has lost events', async () => {
    const [s0, , s2] = [GUARD_PLAN[0]!, {}, {}];
    const longPlan = plan(101, s0, {}, s2);
    await writeRun('guard', {
      runId: 'run-new',
      startedMs: 100,
      log: [runStart(100), longPlan, start(0, 110, {}), end(0, 111, { result: false }), runStart(300), longPlan, start(2, 302, {})],
    });
    expect(await conditionSource(await writeExec(true))).toEqual(incomplete);
  });

  it('a log that opens on a resumed run hides its steps and its seeding', async () => {
    await newRun(start(1, 302, {}, 0), end(1, 303), runEnd(304));
    expect(await conditionSource(await writeExec(true))).toEqual(incomplete);

    const run = await writeRun('exec', {
      log: [runStart(980), plan(985, ...EXEC_PLAN), start(0, 1000, { yes: 'go' }, 3)],
    });
    expect(inputOf((await explained(run)).step, 'yes').source).toEqual(
      unknown('log-incomplete', { runId: 'run-exec' }),
    );
  });

  it('a gap that may hold the write read leaves a link in doubt', async () => {
    await writeRun('guard', {
      runId: 'run-new',
      startedMs: 100,
      segmentList: [
        [
          3,
          [
            rotate(400),
            plan(400, ...GUARD_PLAN),
            start(0, 500, {}, 9),
            end(0, 995, { result: true }, 9),
            start(1, 1003, {}, 9),
          ],
        ],
      ],
    });
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-new/0#9',
      ambiguous: true,
    });
    expect(await conditionSource(await writeExec(true, false))).toEqual(
      unknown('log-trimmed', { runId: 'run-new' }),
    );
  });

  it('events of another run in the same file are not taken for this one', async () => {
    const of = (run_id: string, lineList: LogLine[]): LogLine[] =>
      lineList.map((line) => ({ ...(line as object), run_id }));
    const shared = [
      ...of('run-one', [...guardLog(start(0, 110, {}), end(0, 111, { result: 1 }), runEnd(112))]),
      ...of('run-two', [
        runStart(200),
        plan(201, ...GUARD_PLAN),
        start(0, 210, {}),
        end(0, 211, { result: 2 }),
        runEnd(212),
      ]),
    ];
    for (const [runId, startedMs] of [['run-one', 90], ['run-two', 200]] as const) {
      const entry = { log_path: path.join(dir, 'shared.ndjson') };
      await writeRun('guard', { runId, startedMs, entry });
    }
    await writeSegment(path.join(dir, 'shared.ndjson'), shared);
    const source = await conditionSource(await writeExec(2));
    expect(linkOf(source)).toMatchObject({ writer: 'run-two/0#0' });
    expect(source).not.toHaveProperty('ambiguous');
  });

  it('a roll another run made in the same file has trimmed the log for this one too', async () => {
    await writeRun('guard', {
      runId: 'run-new',
      startedMs: 100,
      segmentList: [
        [
          2,
          [
            { ...rotate(300), run_id: 'run-other' },
            { ...plan(301, ...GUARD_PLAN), run_id: 'run-new' },
            { ...start(1, 302, {}, 4), run_id: 'run-new' },
          ],
        ],
      ],
    });
    expect(await conditionSource(await writeExec(true))).toEqual(
      unknown('log-trimmed', { runId: 'run-new' }),
    );
  });
});

describe('the race between a commit and a read', () => {
  beforeEach(() => writeDocuments());

  // `exec` read between 990 (its previous event) and 1000. A write is committed
  // between its `step.end` and the next `step.start`.
  const twoWrites = (firstValue: unknown, secondValue: unknown, secondEnd: number, next: number) =>
    guardLog(
      start(0, 400, {}),
      end(0, 401, { result: firstValue }),
      ...loop(402),
      start(0, 500, {}, 1),
      end(0, secondEnd, { result: secondValue }, 1),
      start(1, next, {}, 1),
    );

  it.each([
    ['ended just before the read, and was not visible yet', 1, 2, 995, 1003, 1, 0],
    ['ended just before the read, and was visible', 1, 2, 995, 1003, 2, 1],
    ['ended in the very millisecond of the read', 1, 2, 1000, 1003, 2, 1],
    ['was committed in the millisecond the read may have begun', 1, 2, 980, 990, 1, 0],
  ])('the last write %s', async (_name, first, second, secondEnd, next, read, writer) => {
    await writeRun('guard', { log: twoWrites(first, second, secondEnd, next) });
    const source = await conditionSource(await writeExec(read));
    expect(linkOf(source)).toMatchObject({
      valueConfirmed: true,
      writer: `run-guard/0#${writer}`,
    });
    expect(source).not.toHaveProperty('ambiguous');
  });

  it('a write that was surely visible is not skipped for an earlier one that matches', async () => {
    await writeRun('guard', { log: twoWrites(1, 2, 980, 989) });
    expect(await conditionSource(await writeExec(1))).toEqual(unknown('value-mismatch'));
  });

  it('two possible writes of the value read: the newest, marked ambiguous', async () => {
    await writeRun('guard', { log: twoWrites(true, true, 995, 1003) });
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      ambiguous: true,
      valueConfirmed: true,
      writer: 'run-guard/0#1',
    });
  });

  it('a seed is the source when the only write that may have followed it does not match', async () => {
    await writeRun('guard', {
      log: guardLog(start(0, 500, {}), end(0, 995, { result: 2 }), start(1, 1003, {})),
    });
    expect(await conditionSource(await writeExec(1))).toMatchObject({
      kind: 'seed',
      valueConfirmed: false,
    });
  });

  it('a seeding during the read leaves an earlier matching write in doubt', async () => {
    await writeRun('guard', {
      runId: 'run-old',
      log: guardLog(start(0, 400, {}), end(0, 401, { result: 1 }), runEnd(402)),
    });
    await writeRun('guard', {
      startedMs: 970,
      log: [runStart(970), plan(971, ...GUARD_PLAN), seed(995, ['ok']), start(0, 1002, {})],
    });
    expect(linkOf(await conditionSource(await writeExec(1)))).toMatchObject({
      ambiguous: true,
      writer: 'run-old/0#0',
    });
  });

  it('within one run the order of the log decides, even in the same millisecond', async () => {
    const run = await writeRun('exec', {
      log: [
        runStart(0),
        plan(1, { input: { n: 'exec:n' }, output: { n: 'exec:n' } }),
        start(0, 5, { n: 0 }, 0),
        end(0, 5, { n: 1, label: 's0' }, 0),
        start(0, 5, { n: 1 }, 1),
        end(0, 5, { n: 1, label: 's0' }, 1),
        start(0, 5, { n: 1 }, 2),
        end(0, 5, { n: 1 }, 2),
        runEnd(5),
      ],
    });
    const { step: root } = await explained(run);
    expect(root.iteration).toBe(2);
    const { source } = inputOf(root, 'n');
    expect(linkOf(source)).toMatchObject({ writer: 'run-exec/0#1' });
    expect(source).not.toHaveProperty('ambiguous');
  });
});

describe('values the logs do not record', () => {
  beforeEach(() => writeDocuments());

  it('links by time alone when one write is possible (logs.steps: summary)', async () => {
    await writeRun('guard', {
      log: guardLog(start(0, 400), end(0, 401), start(1, 402)),
    });
    const { step: root } = await explained(await writeExec(undefined, false));
    expect(root).not.toHaveProperty('output');
    const input = inputOf(root, 'condition');
    expect(input.key).toBe('guard:ok');
    expect(input).not.toHaveProperty('value');
    expect(linkOf(input.source)).toMatchObject({
      valueConfirmed: false,
      writer: 'run-guard/0#0',
    });
  });

  it('does not choose between two possible writes', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 400),
        end(0, 401),
        start(0, 500, undefined, 1),
        end(0, 995, undefined, 1),
        start(1, 1003),
      ),
    });
    expect(await conditionSource(await writeExec(1))).toEqual(unknown('values-not-recorded'));
  });

  it('takes a null for a value, not for a missing one', async () => {
    await writeRun('guard', {
      log: guardLog(start(0, 400, {}), end(0, 401, { result: null }), start(1, 402, {})),
    });
    const { step: root } = await explained(await writeExec(null));
    expect(inputOf(root, 'condition')).toMatchObject({
      value: null,
      source: { kind: 'step', valueConfirmed: true },
    });
  });

  it('says so when the owner logs no steps (logs.steps: off)', async () => {
    await writeRun('guard', { log: guardLog(runEnd(500, 'interrupted', 7)) });
    expect(await conditionSource(await writeExec())).toEqual(
      unknown('no-step-events', { runId: 'run-guard' }),
    );
  });

  it('takes the seed when that run ended before any step', async () => {
    await writeRun('guard', { log: guardLog(runEnd(500, 'interrupted', 0)) });
    expect(await conditionSource(await writeExec())).toMatchObject({ kind: 'seed' });
  });

  it('is not misled by the steps of a later process of the same run', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 200, {}),
        end(0, 201, { result: true }),
        start(1, 202, {}),
        runStart(300),
        plan(301, ...GUARD_PLAN),
        runEnd(400, 'interrupted', 9),
        runStart(500),
        plan(501, ...GUARD_PLAN),
        start(1, 502, {}, 5),
      ),
    });
    expect(await conditionSource(await writeExec(true))).toEqual(
      unknown('no-step-events', { runId: 'run-guard' }),
    );
  });

  it('a write after an unlogged process is the source again', async () => {
    await writeRun('guard', {
      log: guardLog(
        runEnd(300, 'interrupted', 9),
        runStart(400),
        plan(401, ...GUARD_PLAN),
        start(0, 402, {}, 5),
        end(0, 403, { result: true }, 5),
        start(1, 404, {}, 5),
      ),
    });
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-guard/0#5',
    });
  });
});

describe('why a source is unknown', () => {
  beforeEach(() => writeDocuments());

  it('no write in any log that remains', async () => {
    await writeRun('guard', {
      log: [runStart(0), plan(1, {}, ...GUARD_PLAN), start(0, 2, {}), end(0, 3, {}), runEnd(4)],
    });
    expect(await conditionSource(await writeExec())).toEqual(unknown('never-written'));
  });

  it('no run of the owner before the read', async () => {
    expect(await conditionSource(await writeExec())).toEqual(unknown('owner-run-not-found'));
    await writeRun('guard', { startedMs: 1001, log: guardLog() });
    expect(await conditionSource(await writeExec())).toEqual(unknown('owner-run-not-found'));
    // Started in the millisecond of the read, it may have been first.
    await writeRun('guard', { startedMs: 1000 });
    expect(await conditionSource(await writeExec())).toMatchObject({ reason: 'log-unreadable' });
  });

  it('no run.plan in the log of the reader: the values are still shown', async () => {
    const run = await writeRun('exec', {
      log: [runStart(0), start(0, 1, { condition: 4 }), end(0, 2, {}), runEnd(3)],
    });
    expect((await explained(run)).step.inputList).toEqual([
      { field: 'condition', value: 4, source: unknown('no-run-plan', { runId: 'run-exec' }) },
    ]);
  });

  it.each([
    ['a step', [start(0, 1, {}), end(0, 2, { result: true })]],
    ['only a seeding', [seed(1, ['floor'])]],
    ['only how many steps ran', [runEnd(3, 'ok', 2)]],
  ])('no run.plan in the log of the owner, which shows %s', async (_name, lineList) => {
    await writeRun('guard', { log: [runStart(0), ...lineList] });
    expect(await conditionSource(await writeExec(true))).toEqual(
      unknown('no-run-plan', { runId: 'run-guard' }),
    );
  });

  it('a log of the owner that is gone', async () => {
    await writeRun('guard', { entry: { status: 'ok', ended_at: at(500) } });
    expect(await conditionSource(await writeExec())).toEqual(
      unknown('log-unreadable', { runId: 'run-guard', error: expect.stringContaining('ENOENT') }),
    );
  });

  it('a log of the owner that cannot be read costs only its own link', async () => {
    const guard = await writeRun('guard', {});
    await fs.mkdir(guard.log_path);
    const { step: root } = await explained(await writeExec());
    expect(inputOf(root, 'condition').source).toEqual(
      unknown('log-unreadable', { runId: 'run-guard', error: expect.stringContaining('EISDIR') }),
    );
    expect(inputOf(root, 'yes').source).toMatchObject({ kind: 'seed' });
  });

  it('an older run does not stand in for a newer one that cannot be read', async () => {
    await writeRun('guard', {
      runId: 'run-old',
      log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), runEnd(402)),
    });
    await writeRun('guard', { startedMs: 500, entry: { status: 'ok', ended_at: at(600) } });
    expect(await conditionSource(await writeExec(true))).toMatchObject({
      reason: 'log-unreadable',
    });
  });

  it('a newer run makes an older unreadable one irrelevant', async () => {
    await writeRun('guard', { runId: 'run-old', entry: { status: 'ok', ended_at: at(50) } });
    await writeRun('guard', {
      startedMs: 90,
      log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), runEnd(402)),
    });
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it.each(['bootstrapping', 'bootstrap-failed'] as const)(
    'a run that is %s and has no log wrote nothing',
    async (status) => {
      await writeRun('guard', {
        runId: 'run-old',
        log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), runEnd(402)),
      });
      await writeRun('guard', { startedMs: 500, entry: { status } });
      expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
        writer: 'run-old/0#0',
      });
    },
  );

  it('a damaged line after the last write, but not one before it', async () => {
    const write = [start(0, 400, {}), end(0, 401, { result: true }), start(1, 402, {})];
    await writeRun('guard', { log: guardLog(...write, '{"ts":"2026', end(1, 500, {})) });
    expect(await conditionSource(await writeExec(true))).toEqual(
      unknown('log-damaged', { runId: 'run-guard' }),
    );
    await writeRun('guard', { log: guardLog('{"ts":"2026', ...write) });
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it('an event without a time, which is damage too, but not an empty line', async () => {
    const write = [start(0, 400, {}), end(0, 401, { result: true }), start(1, 402, {})];
    await writeRun('guard', {
      log: guardLog(...write, { ...end(0, 0), ts: 'never' }, end(1, 500, {})),
    });
    expect(await conditionSource(await writeExec(true))).toEqual(
      unknown('log-damaged', { runId: 'run-guard' }),
    );
    await writeRun('guard', { log: guardLog(...write, '', '  ', end(1, 500, {})) });
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });

  it('is not troubled by a last line cut short, which nothing followed', async () => {
    const guard = await writeRun('guard', {
      log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), start(1, 402, {})),
    });
    await fs.appendFile(guard.log_path, '{"ts":"2026');
    expect(linkOf(await conditionSource(await writeExec(true)))).toMatchObject({
      writer: 'run-guard/0#0',
    });
  });
});

describe('queues', () => {
  it('are never given a writer', async () => {
    await writeDocuments({ guard: { ok: { strategy: FIFO } } });
    await writeRun('guard', {
      log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), start(1, 402, {})),
    });
    const { step: root } = await explained(await writeExec(true));
    expect(inputOf(root, 'condition')).toEqual({
      field: 'condition',
      key: 'guard:ok',
      keyKind: { kind: 'queue', from: 'workflow-document' },
      value: true,
      source: unknown('queue'),
    });
  });

  it('are recognised from the reader alone', async () => {
    await writeDocuments({ exec: { ok: { strategy: FIFO, workflow: 'guard' } } });
    await writeRun('guard', { log: guardLog() });
    expect(await conditionSource(await writeExec())).toEqual(unknown('queue'));
  });

  it.each([
    ['there is no workspace document', async () => fs.rm(path.join(dir, 'workspace.json'))],
    ['the document is of another workspace', () => writeDocuments({}, { name: 'other' })],
    [
      'the document uses another target folder',
      () => writeDocuments({}, { targetFolder: './elsewhere' }),
    ],
    ['the owner is not listed', () => writeDocuments({}, { workflowPathList: ['./exec.json'] })],
    ['the reader is not listed', () => writeDocuments({}, { workflowPathList: ['./guard.json'] })],
    ['the owner does not load', () => fs.writeFile(path.join(dir, 'guard.json'), '{')],
  ])('may be one, so no writer is given, when %s', async (_name, breakDocuments) => {
    await writeDocuments();
    await breakDocuments();
    await writeRun('guard', {
      log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), start(1, 402, {})),
    });
    const { step: root } = await explained(await writeExec(true));
    expect(inputOf(root, 'condition')).toMatchObject({
      keyKind: { kind: 'unknown' },
      source: unknown('key-kind-unknown'),
    });
  });
});

describe('finding the execution', () => {
  beforeEach(() => writeDocuments());

  const looping = (): Promise<RunRegistryEntry> =>
    writeRun('exec', {
      log: [
        runStart(0),
        plan(1, ...EXEC_PLAN, {}),
        start(0, 2, { condition: 'a' }),
        end(0, 3, {}),
        start(1, 4, {}),
        end(1, 5, {}),
        start(0, 6, { condition: 'b' }, 1),
        end(0, 7, {}, 1),
        start(1, 8, {}, 1),
      ],
    });

  it('takes the latest, or the iteration asked for, by label or by index', async () => {
    const run = await looping();
    for (const stepArg of ['s0', '0']) {
      expect((await explained(run, stepArg)).step).toMatchObject({ iteration: 1, startedAt: at(6) });
      expect((await explained(run, stepArg, { iteration: 0 })).step).toMatchObject({
        iteration: 0,
        startedAt: at(2),
      });
    }
  });

  it('explains a step that has not ended', async () => {
    const { step: root } = await explained(await looping(), 's1');
    expect(root).toMatchObject({ iteration: 1, outcome: 'unfinished', inputList: [{}] });
    expect(root).not.toHaveProperty('endedAt');
    expect(root).not.toHaveProperty('durationMs');
  });

  it('prefers a label to an index', async () => {
    const steps = [
      { index: 0, label: '1', input: {}, output: {}, error: {} },
      { index: 1, input: {}, output: {}, error: {} },
    ];
    const run = await writeRun('exec', {
      log: [
        { ts: at(0), event: 'run.plan', steps },
        { ...start(0, 1, {}), step: { index: 0, iteration: 0, label: '1' } },
        { ...start(1, 2, {}), step: { index: 1, iteration: 0 } },
      ],
    });
    expect((await explained(run, '1')).step.index).toBe(0);
    const { step: unlabelled } = await explained(run, '01').catch(() => ({ step: undefined }));
    expect(unlabelled).toBeUndefined();
  });

  it('finds a labelled step without run.plan', async () => {
    const run = await writeRun('exec', { log: [runStart(0), start(0, 1, {}), end(0, 2, {})] });
    expect((await explained(run, 's0')).step.index).toBe(0);
    expect((await explained(run, '0')).step.index).toBe(0);
    expect(await notFound(run, 's9')).toEqual({
      reason: 'no-such-step',
      message: 'no step "s9" is in the log, which has no run.plan',
    });
  });

  it('explains a step of which only the end is left, without run.plan', async () => {
    const run = await writeRun('exec', { log: [rotate(1), end(0, 2, { x: 1 })] });
    expect((await explained(run)).step).toMatchObject({ output: { x: 1 }, inputList: [] });
  });

  it('takes the repeated attempt of a resumed run', async () => {
    const run = await writeRun('exec', {
      log: [
        runStart(0),
        plan(1, ...EXEC_PLAN),
        start(0, 2, { condition: 'a' }),
        runStart(100),
        plan(101, ...EXEC_PLAN),
        start(0, 102, { condition: 'b' }),
        end(0, 103, {}),
        runEnd(104),
      ],
    });
    expect((await explained(run, 's0', { iteration: 0 })).step).toMatchObject({
      startedAt: at(102),
      outcome: 'ok',
    });
  });

  it.each([
    ['nope', undefined, 'no-such-step', 'the run has no step "nope"; its steps are s0, s1, s2'],
    ['7', undefined, 'no-such-step', 'the run has no step "7"; its steps are s0, s1, s2'],
    ['s2', undefined, 'never-ran', 'step "s2" exists, but never ran in this run'],
    ['s0', 9, 'no-such-iteration', 'step "s0" ran, but not iteration 9; its latest is 1'],
  ])('says why %s #%s is not there', async (stepArg, iteration, reason, message) => {
    expect(await notFound(await looping(), stepArg, iteration)).toEqual({ reason, message });
  });

  it('does not say that a step never ran when the log cannot tell', async () => {
    const off = await writeRun('exec', {
      log: [runStart(0), plan(1, ...EXEC_PLAN), runEnd(9, 'ok', 4)],
    });
    expect(await notFound(off, 's0')).toEqual({
      reason: 'no-step-events',
      message:
        'the log does not tell whether step "s0" ran: it has no step events ' +
        '(logs.steps is off, or no step has started)',
    });

    const trimmed = await writeRun('exec', {
      segmentList: [[1, [rotate(5), plan(5, ...EXEC_PLAN), start(1, 6, {}, 3)]]],
    });
    expect(await notFound(trimmed, 's0')).toEqual({
      reason: 'log-trimmed',
      message: 'the log no longer shows step "s0": rotation deleted its start',
    });
    expect(await notFound(trimmed, 's1', 0)).toEqual({
      reason: 'log-trimmed',
      message: 'the log no longer shows step "s1" #0: rotation deleted its start',
    });

    const damaged = await writeRun('exec', {
      log: [runStart(0), plan(1, ...EXEC_PLAN), '{"ts":"2026', start(1, 6, {})],
    });
    expect(await notFound(damaged, 's0')).toEqual({
      reason: 'log-damaged',
      message: 'the log does not show step "s0", but has a damaged line that may have',
    });
  });

  it('says that a run which ended before its first step never ran it', async () => {
    const run = await writeRun('exec', {
      log: [runStart(0), plan(1, ...EXEC_PLAN), runEnd(9, 'interrupted', 0)],
    });
    expect(await notFound(run, 's0')).toMatchObject({ reason: 'never-ran' });
  });

  it('says when the log cannot be read', async () => {
    const missing = await writeRun('exec', {});
    expect(await notFound(missing, 's0')).toEqual({
      reason: 'log-unreadable',
      message: expect.stringContaining('ENOENT'),
    });
  });
});

describe('a log of several segments', () => {
  beforeEach(() => writeDocuments());

  /** Segment `index`, in which `guard` wrote ok three times, starting at `ms`. */
  const loopSegment = (index: number, ms: number): [number, LogLine[]] => [
    index,
    [
      ...(index === 0
        ? guardLog()
        : [rotate(ms), plan(ms, ...GUARD_PLAN)]),
      ...[0, 1, 2].flatMap((n) => [
        start(0, ms + 10 * n + 1, { a: 1, b: 2 }, index * 3 + n),
        end(0, ms + 10 * n + 2, { result: index * 3 + n }, index * 3 + n),
        start(1, ms + 10 * n + 3, {}, index * 3 + n),
        end(1, ms + 10 * n + 4, {}, index * 3 + n),
      ]),
    ],
  ];

  it('is read only around the instant of the read', async () => {
    await writeRun('guard', {
      segmentList: [
        loopSegment(0, 100),
        loopSegment(1, 200),
        loopSegment(2, 300),
        loopSegment(3, 400),
        loopSegment(4, 1400),
      ],
    });
    const run = await writeExec(11);
    const opened = vi.spyOn(fsSync, 'createReadStream');
    expect(linkOf(await conditionSource(run, 1))).toMatchObject({ writer: 'run-guard/0#11' });
    const guardFiles = opened.mock.calls.map(([file]) => path.basename(String(file)));
    expect(guardFiles).toContain('run-guard.3.ndjson');
    expect(guardFiles).not.toContain('run-guard.1.ndjson');
  });

  it('is searched backwards for the instant of the read', async () => {
    const segmentList = [0, 1, 2, 3, 4, 5].map((index) =>
      loopSegment(index, index < 4 ? 100 * (index + 1) : 1000 * index),
    );
    await writeRun('guard', { segmentList });
    // A segment nobody has to read, and one whose first line is damaged.
    await fs.rm(path.join(dir, 'run-guard.1.ndjson'));
    await fs.mkdir(path.join(dir, 'run-guard.1.ndjson'));
    await writeSegment(path.join(dir, 'run-guard.5.ndjson'), ['{"ts"', ...segmentList[5]![1]]);
    expect(linkOf(await conditionSource(await writeExec(11), 1))).toMatchObject({
      writer: 'run-guard/0#11',
    });
  });

  it('is searched from its end for the step to explain', async () => {
    const run = await writeRun('guard', {
      segmentList: [0, 1, 2, 3].map((index) => loopSegment(index, 100 * (index + 1))),
    });
    const opened = vi.spyOn(fsSync, 'createReadStream');
    expect((await explained(run, 's1', { depth: 1 })).step.iteration).toBe(11);
    const files = opened.mock.calls.map(([file]) => path.basename(String(file)));
    expect(files).not.toContain('run-guard.1.ndjson');
  });

  it('is read back to its start when the last write is far', async () => {
    const quiet = (index: number, ms: number): [number, LogLine[]] => [
      index,
      [rotate(ms), plan(ms, ...GUARD_PLAN), { ts: at(ms + 1), event: 'log' }],
    ];
    await writeRun('guard', {
      segmentList: [loopSegment(0, 100), quiet(1, 200), quiet(2, 300), quiet(3, 400)],
    });
    expect(linkOf(await conditionSource(await writeExec(2)))).toMatchObject({
      writer: 'run-guard/0#2',
    });
  });

  it('joins a step cut by the roll', async () => {
    await writeRun('guard', {
      segmentList: [
        [0, guardLog(start(0, 400, { a: 1, b: 2 }))],
        [1, [rotate(410), plan(410, ...GUARD_PLAN), end(0, 411, { result: 5 })]],
        [2, [rotate(412), plan(412, ...GUARD_PLAN), start(1, 412, {})]],
        [3, [rotate(500), plan(500, ...GUARD_PLAN), end(1, 501, {})]],
      ],
    });
    expect(await conditionSource(await writeExec(5))).toMatchObject({
      step: { startedAt: at(400), inputList: [{ value: 1 }, { value: 2 }] },
    });
  });

  it('says that the start of the log is gone, for a write or a seed it may have held', async () => {
    await writeRun('guard', {
      segmentList: [[2, [rotate(300), plan(300, ...GUARD_PLAN), start(1, 301, {})]]],
    });
    const trimmed = unknown('log-trimmed', { runId: 'run-guard' });
    expect(await conditionSource(await writeExec())).toEqual(trimmed);

    const run = await writeRun('exec', {
      segmentList: [
        [1, [rotate(900), plan(900, ...EXEC_PLAN), start(0, 1000, { condition: 1, yes: 'go' })]],
      ],
    });
    const { step: root } = await explained(run);
    expect(inputOf(root, 'yes').source).toEqual(unknown('log-trimmed', { runId: 'run-exec' }));
  });

  it('explains a step whose start is gone from when it ended', async () => {
    await writeRun('guard', {
      segmentList: [
        [
          1,
          [
            rotate(300),
            plan(300, ...GUARD_PLAN),
            { ...end(0, 350, { result: 5 }), duration_ms: 200 },
            start(1, 351, {}),
          ],
        ],
      ],
    });
    const source = await conditionSource(await writeExec(5));
    expect(source).toMatchObject({
      step: { startedAt: at(150), durationMs: 200, inputList: [{ field: 'a' }, { field: 'b' }] },
    });
    expect(source).not.toHaveProperty('step.inputList.0.value');
  });

  it('still allows for a race when the event before the read is gone', async () => {
    await writeRun('guard', {
      log: guardLog(
        start(0, 400, {}),
        end(0, 401, { result: 1 }),
        ...loop(402),
        start(0, 500, {}, 1),
        end(0, 995, { result: 2 }, 1),
        start(1, 998, {}, 1),
      ),
    });
    const run = await writeRun('exec', {
      segmentList: [
        [1, [rotate(1000), plan(1000, ...EXEC_PLAN), start(0, 1000, { condition: 1 })]],
      ],
    });
    expect(linkOf(await conditionSource(run))).toMatchObject({ writer: 'run-guard/0#0' });

    // Nor is it known what a step without its start read: both writes stay possible.
    const startless = await writeRun('exec', {
      segmentList: [
        [1, [rotate(1000), plan(1000, ...EXEC_PLAN), { ...end(0, 1010, {}), duration_ms: 10 }]],
      ],
    });
    expect(await conditionSource(startless)).toEqual(unknown('values-not-recorded'));
  });
});

describe('which runs are read', () => {
  beforeEach(() => writeDocuments());

  const guardRun = (runId: string, ms: number, value: unknown): Promise<RunRegistryEntry> =>
    writeRun('guard', {
      runId,
      startedMs: ms,
      log: [
        runStart(ms),
        plan(ms + 1, ...GUARD_PLAN),
        start(0, ms + 2, {}),
        end(0, ms + 3, { result: value }),
        runEnd(ms + 4),
      ],
    });

  it('the newest first, and no older or later one than needed', async () => {
    await guardRun('run-1', -900_000, 1);
    await guardRun('run-2', -500_000, 2);
    await guardRun('run-3', -100_000, 3);
    await guardRun('run-4', 5000, 3);
    const run = await writeExec(3);
    const opened = vi.spyOn(fsSync, 'createReadStream');
    expect(linkOf(await conditionSource(run, 1))).toMatchObject({ writer: 'run-3/0#0' });
    const files = new Set(opened.mock.calls.map(([file]) => path.basename(String(file))));
    expect([...files].filter((file) => file.startsWith('run-'))).not.toContain('run-1.ndjson');
    expect(files).not.toContain('run-2.ndjson');
    expect(files).not.toContain('run-4.ndjson');
  });

  it('an older run still writing beside a newer one', async () => {
    await writeRun('guard', {
      runId: 'run-long',
      startedMs: -100_000,
      log: [
        runStart(-100_000),
        plan(-99_999, ...GUARD_PLAN),
        start(0, 700, {}),
        end(0, 701, { result: 'long' }),
        start(1, 702, {}),
        end(1, 900, {}),
      ],
    });
    await guardRun('run-short', 100, 'short');
    expect(linkOf(await conditionSource(await writeExec('long')))).toMatchObject({
      writer: 'run-long/0#0',
    });
  });

  it('an older run that may have written after what the newest shows', async () => {
    const newest = (...lineList: LogLine[]): Promise<RunRegistryEntry> =>
      writeRun('guard', {
        runId: 'run-newest',
        segmentList: [[1, [rotate(300), plan(300, ...GUARD_PLAN), ...lineList, end(1, 900, {})]]],
      });
    await writeRun('guard', {
      runId: 'run-beside',
      log: guardLog(start(0, 700, {}), end(0, 701, { result: 'x' }), runEnd(702)),
    });
    // Whether the newest log is only known to have lost its start, or shows an earlier write.
    await newest();
    expect(linkOf(await conditionSource(await writeExec('x')))).toMatchObject({
      writer: 'run-beside/0#0',
    });
    await newest(start(0, 400, {}), end(0, 401, { result: 'y' }), start(1, 402, {}));
    expect(linkOf(await conditionSource(await writeExec('x')))).toMatchObject({
      writer: 'run-beside/0#0',
    });
  });

  it('an older run when the newest may have written too late', async () => {
    await guardRun('run-old', -500_000, 1);
    await writeRun('guard', {
      startedMs: 100,
      log: [
        runStart(100),
        plan(101, ...GUARD_PLAN),
        start(0, 500, {}),
        end(0, 995, { result: 2 }),
        start(1, 1003, {}),
      ],
    });
    expect(linkOf(await conditionSource(await writeExec(1)))).toMatchObject({
      writer: 'run-old/0#0',
    });
  });

  it('none older than a gap that hides them anyway', async () => {
    await guardRun('run-old', -500_000, 1);
    await writeRun('guard', {
      segmentList: [[1, [rotate(300), plan(300, ...GUARD_PLAN), start(1, 301, {})]]],
    });
    const run = await writeExec(1);
    const opened = vi.spyOn(fsSync, 'createReadStream');
    expect(await conditionSource(run)).toMatchObject({ reason: 'log-trimmed' });
    const files = opened.mock.calls.map(([file]) => path.basename(String(file)));
    expect(files).not.toContain('run-old.ndjson');
  });

  it('none of another workspace that shares the target folder', async () => {
    await writeRun('guard', {
      entry: { workspace: 'other' },
      log: guardLog(start(0, 400, {}), end(0, 401, { result: true }), runEnd(402)),
    });
    expect(await conditionSource(await writeExec(true))).toEqual(unknown('owner-run-not-found'));
  });
});
