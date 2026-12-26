import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { err } from 'neverthrow';

import {
  createRunId,
  runWorkflowInstance,
  type RunWorkflowOptions,
} from '../../src/tool/run-workflow.js';
import * as workflowRun from '../../src/machine/workflow-run.js';
import * as preflight from '../../src/machine/preflight.js';
import * as storeRouter from '../../src/workflow/store-router.js';
import * as storeSupport from '../../src/workflow/store-support.js';
import {
  MemoryRunEventSink,
  OUTCOME,
  RUN_EVENT,
  RunEventProducer,
} from '../../src/events/index.js';

// Each stage of a run, failing: which `bootstrap.error` stage it reports, where
// in the event order it lands, and what it leaves of the store.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sandboxDir = path.join(__dirname, 'temp-run-stages');

/** A real, built workspace package. */
const DEFAULT_PLUGIN = '@rawbox/rawbox-plugin-default';

beforeAll(async () => {
  await fs.rm(sandboxDir, { recursive: true, force: true });
  await fs.mkdir(sandboxDir, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await fs.rm(sandboxDir, { recursive: true, force: true });
});

interface Scenario {
  directory: string;
  workspacePath: string;
  workflowPath: string;
  logPath: string;
  run: (options?: RunWorkflowOptions) => Promise<{
    outcome: string;
    sink: MemoryRunEventSink;
  }>;
}

/** One echo step reading the seeded key `value`, which is also the halt reason. */
function workflowBody(
  override: { operation?: string; stepInputs?: string; seed?: string } = {},
): string {
  return [
    'kind: Workflow',
    'formatVersion: "1.0"',
    'name: stages',
    'storage:',
    '  defaultStrategy:',
    '    name: lmdb-kv',
    '    valueSizeMax: 1900',
    '  keys:',
    '    value:',
    `      seed: ${override.seed ?? 'hello'}`,
    'steps:',
    '  - label: only-step',
    `    plugin: "${DEFAULT_PLUGIN}"`,
    '    specifier: "*"',
    `    operation: ${override.operation ?? 'value-ops/echo'}`,
    '    inputs:',
    `      ${override.stepInputs ?? 'value: value'}`,
    '',
  ].join('\n');
}

async function scenario(
  name: string,
  files: { workflow?: string; workspaceLineList?: readonly string[] } = {},
): Promise<Scenario> {
  const directory = path.join(sandboxDir, name);
  await fs.mkdir(directory, { recursive: true });
  const workspacePath = path.join(directory, 'workspace.yaml');
  const workflowPath = path.join(directory, 'stages.workflow.yaml');
  const logPath = path.join(directory, 'run.ndjson');
  await fs.writeFile(
    workspacePath,
    [
      'kind: Workspace',
      `name: ${name}`,
      'workflowPathList:',
      '  - stages.workflow.yaml',
      ...(files.workspaceLineList ?? []),
      '',
    ].join('\n'),
  );
  await fs.writeFile(workflowPath, files.workflow ?? workflowBody());

  return {
    directory,
    workspacePath,
    workflowPath,
    logPath,
    run: async (options = {}) => {
      const sink = new MemoryRunEventSink();
      const result = await runWorkflowInstance(workspacePath, workflowPath, logPath, undefined, {
        ...options,
        sinkList: [sink, ...(options.sinkList ?? [])],
      });
      return { outcome: result.isOk() ? result.value.outcome : result.error, sink };
    },
  };
}

function kindList(sink: MemoryRunEventSink): string[] {
  return sink.eventList.map((event) => event.event);
}

/** Counts how often the run opened and closed its store. */
function watchStore(
  replace: (
    opened: storeRouter.OpenedWorkflowStore,
  ) => storeRouter.OpenedWorkflowStore = (opened) => opened,
): { opened: number; closed: number } {
  const count = { opened: 0, closed: 0 };
  const openWorkflowStore = storeRouter.openWorkflowStore;
  vi.spyOn(storeRouter, 'openWorkflowStore').mockImplementation(async (parameters) => {
    const result = await openWorkflowStore(parameters);
    return result.map((opened) => {
      count.opened += 1;
      return replace({
        ...opened,
        close: async () => {
          count.closed += 1;
          await opened.close();
        },
      });
    });
  });
  return count;
}

async function exists(filePath: string): Promise<boolean> {
  return fs.access(filePath).then(
    () => true,
    () => false,
  );
}

describe('a run id the caller supplied', () => {
  it.each(['../escape', 'a/b', '.hidden', 'a:b', 'two words', '', '   ', 'x'.repeat(129)])(
    'refuses %j before writing a file or opening a store',
    async (runId) => {
      const { directory, run } = await scenario('invalid-run-id');
      const store = watchStore();
      const entryListBefore = await fs.readdir(directory);

      const { outcome, sink } = await run({ runId });

      expect(outcome).toBe(
        `Invalid runId ${JSON.stringify(runId)}: a run id is letters, digits, ".", "_" and "-", ` +
          'starting with a letter or digit, at most 128 characters.',
      );
      expect(sink.eventList).toEqual([]);
      expect(await fs.readdir(directory)).toEqual(entryListBefore);
      expect(store.opened).toBe(0);
    },
  );

  it('still closes the sinks it was handed when it refuses the id', async () => {
    const { run } = await scenario('invalid-run-id-sinks');

    const { sink } = await run({ runId: '../escape' });

    expect(sink).toMatchObject({ flushCount: 1, closeCount: 1 });
  });

  it('accepts an id createRunId made', async () => {
    const { run } = await scenario('generated-run-id');
    const runId = createRunId();

    const { outcome, sink } = await run({ runId });

    expect(outcome).toBe(OUTCOME.OK);
    expect(sink.eventList[0]).toMatchObject({ run_id: runId });
  });
});

describe('a stage that fails before the run has an identity', () => {
  it('reports resume without a runId before reading any document', async () => {
    const { run } = await scenario('no-run-id', { workflow: 'not: a workflow' });

    const { outcome, sink } = await run({ resume: true });

    expect(outcome).toBe('Resuming a workflow run requires an explicit non-empty runId.');
    expect(kindList(sink)).toEqual([RUN_EVENT.BOOTSTRAP_ERROR]);
    expect(sink.eventList[0]).toMatchObject({ stage: 'resume', message: outcome });
  });

  it('reports a workflow file that does not exist at the workflow stage', async () => {
    const { run, workflowPath } = await scenario('workflow-missing');
    await fs.rm(workflowPath);

    const { outcome, sink } = await run();

    expect(outcome).toContain(`Failed to load or validate workflow at "${workflowPath}": ENOENT`);
    expect(kindList(sink)).toEqual([RUN_EVENT.BOOTSTRAP_ERROR]);
    expect(sink.eventList[0]).toMatchObject({ stage: 'workflow', message: outcome });
  });

  it('reports a workflow document of the wrong shape at the workflow stage', async () => {
    const { run, workflowPath } = await scenario('workflow-invalid', {
      workflow: ['kind: Workflow', 'formatVersion: "1.0"', 'name: stages', ''].join('\n'),
    });

    const { outcome, sink } = await run();

    expect(outcome).toContain(`Workflow validation failed for "${workflowPath}":\n`);
    expect(sink.eventList).toHaveLength(1);
    expect(sink.eventList[0]).toMatchObject({ stage: 'workflow', message: outcome });
  });

  it('reports a caller-supplied seed override that does not apply at the seed-override stage', async () => {
    const { run } = await scenario('override-unknown-key');

    const { outcome, sink } = await run({
      seedOverrideLayerList: [{ source: 'the command line', blockPath: '--seed', valueRecord: { nope: 1 } }],
    });

    expect(outcome).toContain('nope');
    expect(outcome).toContain('--seed');
    expect(kindList(sink)).toEqual([RUN_EVENT.BOOTSTRAP_ERROR]);
    expect(sink.eventList[0]).toMatchObject({ stage: 'seed-override', message: outcome });
  });
});

describe('a stage that fails before the store is opened', () => {
  /** `run.start`, the named stage, an error `run.end`, and no store anywhere. */
  async function expectFailedStage(
    { directory, run }: Scenario,
    stage: string,
    messagePattern: RegExp,
  ): Promise<void> {
    const store = watchStore();

    const { outcome, sink } = await run();

    expect(outcome).toMatch(messagePattern);
    expect(kindList(sink)).toEqual([
      RUN_EVENT.RUN_START,
      RUN_EVENT.BOOTSTRAP_ERROR,
      RUN_EVENT.RUN_END,
    ]);
    expect(sink.eventList[1]).toMatchObject({ stage, message: outcome });
    expect(sink.eventList[2]).toMatchObject({
      outcome: OUTCOME.ERROR,
      error: { message: outcome },
      steps_total: 0,
    });
    expect(store).toEqual({ opened: 0, closed: 0 });
    expect(await exists(path.join(directory, '.rawbox', 'data'))).toBe(false);
  }

  it('reports an unreadable rawbox.lock at the lock stage', async () => {
    const run = await scenario('lock-malformed');
    await fs.writeFile(path.join(run.directory, 'rawbox.lock'), '{ not json');

    await expectFailedStage(run, 'lock', /rawbox\.lock/);
  });

  it('reports an operation the plugin does not have at the resolve stage', async () => {
    await expectFailedStage(
      await scenario('resolve-unknown-operation', {
        workflow: workflowBody({ operation: 'value-ops/no-such-operation' }),
      }),
      'resolve',
      /no-such-operation/,
    );
  });

  it('reports a seed the consuming step rejects at the seed-validation stage', async () => {
    await expectFailedStage(
      await scenario('seed-wrong-type', {
        workflow: workflowBody({
          operation: 'time/sleep',
          stepInputs: 'ms: value',
          seed: 'not-a-number',
        }),
      }),
      'seed-validation',
      /^Seed Validation Failed: /,
    );
  });

  it('reports every unwired strategy at the store stage', async () => {
    vi.spyOn(storeSupport, 'collectUnwiredStrategyProblems').mockReturnValue(['first', 'second']);

    await expectFailedStage(await scenario('unwired-strategy'), 'store', /^first\nsecond$/);
  });

  it('reports a preflight failure as an error run.end, with no bootstrap.error', async () => {
    const { directory, run } = await scenario('preflight-fails');
    const store = watchStore();
    const failure = new Error('definition is broken');
    vi.spyOn(preflight, 'runPreflight').mockResolvedValue(err(failure));

    const { outcome, sink } = await run();

    expect(outcome).toBe('Workflow execution failed: definition is broken');
    expect(kindList(sink)).toEqual([RUN_EVENT.RUN_START, RUN_EVENT.RUN_PLAN, RUN_EVENT.RUN_END]);
    expect(sink.eventList[2]).toMatchObject({
      outcome: OUTCOME.ERROR,
      error: { message: 'definition is broken', stack: failure.stack },
    });
    expect(sink.eventList[2]).not.toHaveProperty('timed_out');
    expect(store).toEqual({ opened: 0, closed: 0 });
    expect(await exists(path.join(directory, '.rawbox', 'data'))).toBe(false);
  });

  it('concludes interrupted when preflight failed because of the abort', async () => {
    const { run } = await scenario('preflight-aborted');
    const store = watchStore();
    const controller = new AbortController();
    vi.spyOn(preflight, 'runPreflight').mockImplementation(async () => {
      controller.abort();
      return err(new Error('Preflight Check aborted.'));
    });

    const { outcome, sink } = await run({ signal: controller.signal });

    expect(outcome).toBe(OUTCOME.INTERRUPTED);
    expect(kindList(sink)).toEqual([RUN_EVENT.RUN_START, RUN_EVENT.RUN_PLAN, RUN_EVENT.RUN_END]);
    expect(sink.eventList[2]).toMatchObject({ outcome: OUTCOME.INTERRUPTED });
    expect(store.opened).toBe(0);
  });
});

describe('a run whose store was opened', () => {
  it('opens it only after preflight passed, and closes it once the run is over', async () => {
    const { run } = await scenario('store-order');
    const store = watchStore();
    const runPreflight = preflight.runPreflight;
    let openedBeforePreflightEnded = -1;
    vi.spyOn(preflight, 'runPreflight').mockImplementation(async (input, signal) => {
      const result = await runPreflight(input, signal);
      openedBeforePreflightEnded = store.opened;
      return result;
    });

    const { outcome, sink } = await run();

    expect(outcome).toBe(OUTCOME.OK);
    expect(openedBeforePreflightEnded).toBe(0);
    expect(store).toEqual({ opened: 1, closed: 1 });
    expect(kindList(sink)).toEqual([
      RUN_EVENT.RUN_START,
      RUN_EVENT.RUN_PLAN,
      RUN_EVENT.STORAGE_SEED,
      RUN_EVENT.STEP_START,
      RUN_EVENT.STEP_END,
      RUN_EVENT.RUN_END,
    ]);
  });

  it('closes it when seeding fails, reported at the seed stage', async () => {
    const { run } = await scenario('seed-write-fails');
    const store = watchStore((opened) => ({
      ...opened,
      boxStore: {
        get: (location) => opened.boxStore.get(location),
        put: (box) => opened.boxStore.put(box),
        transact: async () => err('disk full'),
      },
    }));

    const { outcome, sink } = await run();

    expect(outcome).toBe('Database Seeding Failed: disk full');
    expect(kindList(sink)).toEqual([
      RUN_EVENT.RUN_START,
      RUN_EVENT.RUN_PLAN,
      RUN_EVENT.BOOTSTRAP_ERROR,
      RUN_EVENT.RUN_END,
    ]);
    expect(sink.eventList[2]).toMatchObject({ stage: 'seed', message: outcome });
    expect(store).toEqual({ opened: 1, closed: 1 });
  });

  it('closes it when resuming fails, reported at the resume stage', async () => {
    const { run } = await scenario('resume-unknown');
    const store = watchStore();

    const { outcome, sink } = await run({ runId: 'never-ran', resume: true });

    expect(outcome).toContain('Failed to load checkpoint for run "never-ran": ');
    expect(kindList(sink)).toEqual([
      RUN_EVENT.RUN_START,
      RUN_EVENT.RUN_PLAN,
      RUN_EVENT.BOOTSTRAP_ERROR,
      RUN_EVENT.RUN_END,
    ]);
    expect(sink.eventList[2]).toMatchObject({ stage: 'resume', message: outcome });
    expect(store).toEqual({ opened: 1, closed: 1 });
  });

  it.each([
    {
      name: 'malformed',
      corrupt: { format: 99 },
      message:
        'Invalid checkpoint for run "run-1": Unsupported checkpoint format: expected 1, got 99.',
    },
    {
      name: 'out-of-bounds',
      corrupt: { completed: false, nextStepIndex: 7 },
      message:
        'Checkpoint for run "run-1" references step index 7, which is out of bounds for workflow "stages" (1 steps).',
    },
  ])('refuses to resume from a $name checkpoint', async ({ name, corrupt, message }) => {
    const { run } = await scenario(`resume-${name}`);
    expect((await run({ runId: 'run-1' })).outcome).toBe(OUTCOME.OK);
    const store = watchStore((opened) => ({
      ...opened,
      boxStore: {
        get: async (location) =>
          (await opened.boxStore.get(location)).map((stored) => ({
            ...(stored as Record<string, unknown>),
            ...corrupt,
          })),
        put: (box) => opened.boxStore.put(box),
        transact: (batch) => opened.boxStore.transact(batch),
      },
    }));

    const { outcome, sink } = await run({ runId: 'run-1', resume: true });

    expect(outcome).toBe(message);
    expect(sink.eventList[2]).toMatchObject({ stage: 'resume', message });
    expect(store).toEqual({ opened: 1, closed: 1 });
  });

  it('closes it when the run cannot be built, and reports the throw', async () => {
    const { run } = await scenario('machine-throws');
    const store = watchStore();
    vi.spyOn(workflowRun, 'WorkflowRun').mockImplementation(function () {
      throw new Error('no machine today');
    });

    const { outcome, sink } = await run();

    expect(outcome).toBe('Workflow run failed unexpectedly: no machine today');
    expect(sink.eventList.at(-1)).toMatchObject({
      event: RUN_EVENT.RUN_END,
      outcome: OUTCOME.ERROR,
      error: { message: outcome },
    });
    expect(store).toEqual({ opened: 1, closed: 1 });
  });

  it('closes it when the run breaks while it is reported on', async () => {
    const { run } = await scenario('observe-throws');
    const store = watchStore();
    vi.spyOn(RunEventProducer.prototype, 'observe').mockImplementation(() => {
      throw new Error('observer broke');
    });

    const { outcome, sink } = await run();

    expect(outcome).toBe('Workflow execution failed: observer broke');
    expect(sink.eventList.at(-1)).toMatchObject({
      event: RUN_EVENT.RUN_END,
      outcome: OUTCOME.ERROR,
      error: { message: 'observer broke' },
    });
    expect(store).toEqual({ opened: 1, closed: 1 });
  });

  it('leaves no listener on a signal the caller may reuse', async () => {
    const { run } = await scenario('signal-reuse');
    const { signal } = new AbortController();

    const { outcome } = await run({ signal });

    expect(outcome).toBe(OUTCOME.OK);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('closes it when the abort lands between opening and the first step', async () => {
    const { run } = await scenario('abort-after-seeding');
    const store = watchStore();
    const controller = new AbortController();

    const { outcome, sink } = await run({
      signal: controller.signal,
      sinkList: [
        {
          emit(event): void {
            if (event.event === RUN_EVENT.STORAGE_SEED) controller.abort();
          },
        },
      ],
    });

    expect(outcome).toBe(OUTCOME.INTERRUPTED);
    expect(kindList(sink)).toEqual([
      RUN_EVENT.RUN_START,
      RUN_EVENT.RUN_PLAN,
      RUN_EVENT.STORAGE_SEED,
      RUN_EVENT.RUN_END,
    ]);
    expect(store).toEqual({ opened: 1, closed: 1 });
  });
});

describe('the log options a run is given', () => {
  it('rolls the log at logsRotate and reports each roll to every sink', async () => {
    const { directory, run } = await scenario('rotates');

    const { outcome, sink } = await run({ logsRotate: { maxBytes: 200, maxFiles: 50 } });

    expect(outcome).toBe(OUTCOME.OK);
    const [firstRoll] = sink.ofKind(RUN_EVENT.LOG_ROTATE);
    expect(firstRoll).toMatchObject({ sealed_segment: 0, live_segment: 1, max_bytes: 200 });
    const [markerLine] = (
      await fs.readFile(path.join(directory, 'run.1.ndjson'), 'utf-8')
    ).split('\n');
    expect(JSON.parse(markerLine ?? '')).toEqual(firstRoll);
  });

  it('keeps step events out of the file, but not out of a caller sink, when logsSteps is off', async () => {
    const { logPath, run } = await scenario('steps-off');

    const { sink } = await run({ logsSteps: 'off' });

    expect(sink.ofKind(RUN_EVENT.STEP_END)).toHaveLength(1);
    const logContent = await fs.readFile(logPath, 'utf-8');
    expect(logContent).toContain('"event":"run.end"');
    expect(logContent).not.toContain('"event":"step.');
  });
});

describe('a run over an in-memory workspace', () => {
  it('reads no workspace document and stores its data under the given directory', async () => {
    const { directory, workspacePath, workflowPath, logPath } = await scenario('in-memory');
    await fs.rm(workspacePath);
    const sink = new MemoryRunEventSink();

    const result = await runWorkflowInstance(
      {
        workspace: { kind: 'Workspace', name: 'scratch', workflowPathList: [] },
        dir: path.relative(process.cwd(), directory),
      },
      workflowPath,
      logPath,
      undefined,
      { sinkList: [sink] },
    );

    expect(result._unsafeUnwrap()).toEqual({ outcome: OUTCOME.OK });
    expect(sink.eventList[0]).toMatchObject({ event: RUN_EVENT.RUN_START, workspace: 'scratch' });
    expect(await exists(workspacePath)).toBe(false);
    expect(await exists(path.join(directory, '.rawbox', 'data', 'scratch'))).toBe(true);
  });

  it('names the in-memory workspace in a diagnostic about it', async () => {
    const { directory, workflowPath, logPath } = await scenario('in-memory-bad-rotate');

    const result = await runWorkflowInstance(
      {
        workspace: {
          kind: 'Workspace',
          name: 'scratch',
          workflowPathList: [],
          logs: { rotate: { maxBytes: 4096 } },
        },
        dir: directory,
      },
      workflowPath,
      logPath,
    );

    expect(result._unsafeUnwrapErr()).toContain(
      'Log rotation validation failed for workspace "<in-memory workspace "scratch">":\n  - ',
    );
  });
});
