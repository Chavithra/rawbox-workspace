import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';

import { runWorkflowInstance, type RunWorkflowOptions } from '../../src/tool/run-workflow.js';
import { RUN_EVENT, type RunEventSink } from '../../src/events/index.js';
import { explainStep } from '../../src/observe/explain.js';
import type { ExplainedInput, ExplainedStep } from '../../src/observe/explain-types.js';
import { registryFilePathFor, runsDirFor } from '../../src/observe/registry-read.js';
import type { RunRegistryEntry } from '../../src/observe/types.js';

// The runner writes the logs and the store here, so these fail if its event order,
// its commits or the store's layout drift from what `explainStep` assumes. Only the
// registry entries are written by hand: `@rawbox/cli` owns those files.

const PLUGIN = '@rawbox/rawbox-plugin-default';
const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'temp-explain-real-run-test');

beforeAll(() => fs.mkdir(rootDir, { recursive: true }));
afterAll(() => fs.rm(rootDir, { recursive: true, force: true }));

const KV = { name: 'lmdb-kv', valueSizeMax: 100 };
const FIFO = { name: 'lmdb-fifo', valueSizeMax: 100, queueSizeMax: 8 };

function stepOf(label: string, operation: string, bindings: object) {
  return { label, plugin: PLUGIN, specifier: '*', operation, ...bindings };
}

/** One workspace whose workflows run one after another, over one store. */
class Bot {
  readonly targetFolder: string;
  private runCount = 0;

  constructor(
    private readonly name: string,
    private readonly dir = path.join(rootDir, name),
  ) {
    this.targetFolder = path.join(dir, '.rawbox');
  }

  async declare(workflow: string, keys: object, steps: object[]): Promise<void> {
    await fs.mkdir(runsDirFor(this.targetFolder), { recursive: true });
    await fs.writeFile(
      path.join(this.dir, `${workflow}.json`),
      JSON.stringify({
        kind: 'Workflow',
        formatVersion: '1.0',
        name: workflow,
        storage: { defaultStrategy: KV, keys },
        steps,
      }),
    );
  }

  async run(workflow: string, options: RunWorkflowOptions = {}): Promise<RunRegistryEntry> {
    this.runCount += 1;
    const runId = options.runId ?? `run-${this.runCount}-${workflow}`;
    const startedAt = new Date().toISOString();
    const logPath = path.join(this.dir, `${runId}.ndjson`);
    const errorLogPath = path.join(this.dir, `${runId}.error.ndjson`);
    const result = await runWorkflowInstance(
      {
        workspace: { kind: 'Workspace', name: this.name, workflowPathList: [`./${workflow}.json`] },
        dir: this.dir,
      },
      path.join(this.dir, `${workflow}.json`),
      logPath,
      errorLogPath,
      { runId, ...options },
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const entry: RunRegistryEntry = {
      format: 1,
      run_id: runId,
      workspace: this.name,
      workflow,
      pid: process.pid,
      pid_started_at: 0,
      started_at: startedAt,
      log_path: logPath,
      error_log_path: errorLogPath,
      status: 'ok',
    };
    await fs.writeFile(registryFilePathFor(this.targetFolder, runId), JSON.stringify(entry));
    return entry;
  }

  /** Puts a value in the store that no workflow document can hold. */
  async put(workflow: string, key: string, content: unknown): Promise<void> {
    const dataDir = path.join(this.targetFolder, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const store = BoxStoreLmdb.create(this.name, pathToFileURL(dataDir))._unsafeUnwrap();
    const location = { key, workflow, workspace: this.name, strategy: KV as { name: 'lmdb-kv'; valueSizeMax: number } };
    (await store.put({ content, location }))._unsafeUnwrap();
  }

  async explain(run: RunRegistryEntry, step: string): Promise<ExplainedStep> {
    const result = await explainStep({ targetFolder: this.targetFolder, run, step });
    return result._unsafeUnwrap().step;
  }
}

function inputOf({ inputList }: ExplainedStep, field: string): ExplainedInput {
  return inputList!.find((input) => input.field === field)!;
}

const COMPARE = stepOf('check', 'value-ops/compare', {
  inputs: { a: 'mark', b: 'floor', operator: 'op' },
  outputs: { result: 'buys_enabled' },
});
const POLL = stepOf('poll', 'value-ops/increment', {
  inputs: { value: 'mark', step: 'delta' },
  outputs: { value: 'mark' },
});

async function declareBot(bot: Bot): Promise<void> {
  await bot.declare('market', { mark: { seed: 100 }, delta: { seed: -20 } }, [POLL, POLL].map(
    (step, index) => ({ ...step, label: `poll${index}` }),
  ));
  await bot.declare(
    'guard',
    { mark: { workflow: 'market' }, floor: { seed: 90 }, op: { seed: 'gt' }, buys_enabled: { seed: true } },
    [COMPARE],
  );
  await bot.declare(
    'exec',
    {
      buys_enabled: { workflow: 'guard' },
      yes: { seed: 'admit' },
      no: { seed: 'wait' },
      zero: { seed: 0 },
    },
    [
      stepOf('admit', 'control-flow/branch', {
        inputs: { condition: 'buys_enabled', thenLabel: 'yes', elseLabel: 'no' },
      }),
      stepOf('wait', 'time/sleep', { inputs: { ms: 'zero' } }),
    ],
  );
}

describe('explaining workflows the runner really ran', () => {
  it.each([
    ['full', true],
    ['summary', false],
  ] as const)('follows a decision across three of them (logs.steps: %s)', async (logsSteps, isFull) => {
    const bot = new Bot(`chain-${logsSteps}`);
    await declareBot(bot);
    await bot.run('market', { logsSteps });
    await bot.run('guard', { logsSteps });
    const run = await bot.run('exec', { logsSteps });

    // The documents may change after the run, and must not matter.
    for (const workflow of ['market', 'guard', 'exec']) {
      await bot.declare(workflow, {}, []);
    }

    const admit = await bot.explain(run, 'admit');
    expect(admit.outcome).toBe('ok');
    const condition = inputOf(admit, 'condition');
    expect(condition).toMatchObject({
      key: 'guard:buys_enabled',
      keyKind: { kind: 'plain', from: 'storage' },
      source: {
        kind: 'step',
        inferred: true,
        valueConfirmed: isFull,
        step: { workflow: 'guard', label: 'check', runId: 'run-2-guard' },
      },
    });
    expect(condition.value).toBe(isFull ? false : undefined);
    expect(inputOf(admit, 'thenLabel').source).toMatchObject({ kind: 'seed', runId: run.run_id });

    const check = condition.source.kind === 'step' ? condition.source.step : undefined;
    expect(inputOf(check!, 'a').source).toMatchObject({
      kind: 'step',
      valueConfirmed: isFull,
      step: {
        workflow: 'market',
        label: 'poll1',
        inputList: [
          { field: 'value', source: { step: { label: 'poll0', notExpanded: 'depth-limit' } } },
          { field: 'step', source: { kind: 'seed' } },
        ],
      },
    });
    expect(inputOf(check!, 'b').source).toMatchObject({ kind: 'seed', runId: 'run-2-guard' });
  });

  it('follows the errors: binding of a step that failed', async () => {
    const bot = new Bot('errors');
    await bot.declare('main', { no: { seed: false }, why: { seed: 'no feed' } }, [
      stepOf('try', 'value-ops/assert', {
        inputs: { condition: 'no', message: 'why' },
        errors: { message: 'failure' },
      }),
      stepOf('report', 'value-ops/echo', { inputs: { value: 'failure' }, outputs: { value: 'copy' } }),
    ]);
    const report = await bot.explain(await bot.run('main'), 'report');
    expect(inputOf(report, 'value')).toMatchObject({
      value: 'no feed',
      source: { valueConfirmed: true, binding: 'error', step: { label: 'try', outcome: 'error' } },
    });
  });

  it('takes a queue for one from the store alone, even drained', async () => {
    const bot = new Bot('queue');
    await bot.declare('main', { jobs: { strategy: FIFO, seed: ['a'] } }, [
      stepOf('take', 'value-ops/echo', { inputs: { value: 'jobs' }, outputs: { value: 'job' } }),
    ]);
    const run = await bot.run('main');
    const take = await bot.explain(run, 'take');
    expect(inputOf(take, 'value')).toEqual({
      field: 'value',
      key: 'main:jobs',
      keyKind: { kind: 'queue', from: 'storage' },
      value: 'a',
      source: { kind: 'unknown', reason: 'queue' },
    });
  });

  it('reads a log the runner rolled many times', async () => {
    const bot = new Bot('rolled');
    await bot.declare('main', { n: { seed: 0 }, one: { seed: 1 } }, [
      ...Array.from({ length: 12 }, (_unused, index) =>
        stepOf(`add${index}`, 'value-ops/increment', {
          inputs: { value: 'n', step: 'one' },
          outputs: { value: 'n' },
        }),
      ),
    ]);
    const run = await bot.run('main', { logsRotate: { maxBytes: 700, maxFiles: 50 } });
    expect((await fs.readdir(path.dirname(run.log_path))).length).toBeGreaterThan(8);
    for (let index = 1; index < 12; index += 1) {
      const add = await bot.explain(run, `add${index}`);
      expect(inputOf(add, 'value')).toMatchObject({
        value: index,
        source: { valueConfirmed: true, step: { label: `add${index - 1}` } },
      });
      expect(inputOf(add, 'step').source).toMatchObject({ kind: 'seed' });
    }
  });

  it.each(['full', 'summary'] as const)(
    'has no doubt about a loop that was stopped and resumed (logs.steps: %s)',
    async (logsSteps) => {
      const bot = new Bot(`resumed-${logsSteps}`);
      await bot.declare('loop', { n: { seed: 0 }, one: { seed: 1 }, ms: { seed: 5 }, back: { seed: 'add' } }, [
        stepOf('add', 'value-ops/increment', { inputs: { value: 'n', step: 'one' }, outputs: { value: 'n' } }),
        stepOf('nap', 'time/sleep', { inputs: { ms: 'ms' } }),
        stepOf('again', 'control-flow/jump', { inputs: { label: 'back' } }),
      ]);
      await bot.declare('reader', { n: { workflow: 'loop' } }, [
        stepOf('read', 'value-ops/echo', { inputs: { value: 'n' }, outputs: { value: 'seen' } }),
      ]);
      const runId = 'run-loop';
      for (let count = 0; count < 5; count += 1) {
        // Stopped in its third nap, whatever the machine's speed.
        const controller = new AbortController();
        let napCount = 0;
        const stopper: RunEventSink = {
          emit: (event) => {
            if (event.event === RUN_EVENT.STEP_START && event.step.label === 'nap') {
              napCount += 1;
              if (napCount === 3) controller.abort();
            }
          },
        };
        const { signal } = controller;
        await bot.run('loop', { runId, logsSteps, signal, resume: count > 0, sinkList: [stopper] });
        const read = await bot.explain(await bot.run('reader', { logsSteps }), 'read');
        const { source } = inputOf(read, 'value');
        expect(source).toMatchObject({
          kind: 'step',
          step: { runId, label: 'add', iteration: 2 * count + 2 },
        });
        expect(source).not.toHaveProperty('ambiguous');
      }
    },
  );

  it('does not name an older run when the events of the write could not be encoded', async () => {
    const bot = new Bot('unencodable');
    await bot.declare('main', { zero: { seed: 0 }, in: { workflow: 'feed' } }, [
      stepOf('copy', 'value-ops/echo', { inputs: { value: 'in' }, outputs: { value: 'out' } }),
      stepOf('rest', 'time/sleep', { inputs: { ms: 'zero' } }),
    ]);
    await bot.declare('reader', { out: { workflow: 'main' } }, [
      stepOf('read', 'value-ops/echo', { inputs: { value: 'out' }, outputs: { value: 'seen' } }),
    ]);
    await bot.put('feed', 'in', 1);
    await bot.run('main');
    await bot.put('feed', 'in', 1n);
    const dropped = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const writer = await bot.run('main');
    // One that logs no values, or its own events could not be encoded either.
    const reader = await bot.run('reader', { logsSteps: 'summary' });
    expect(dropped).toHaveBeenCalledTimes(2);
    dropped.mockRestore();
    expect(inputOf(await bot.explain(reader, 'read'), 'value').source).toEqual({
      kind: 'unknown',
      reason: 'log-incomplete',
      runId: writer.run_id,
    });
  });
});
