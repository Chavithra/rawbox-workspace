import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';

import { explainStep, registryFilePathFor, runsDirFor, type RunRegistryEntry } from '@rawbox/runner/observe';

import { runsExplainCommand } from '../src/commands/runs/explain.js';

// `runs explain` prints what `explainStep` found. The rules are tested in the
// runner; these check what a user of the command sees.

const CLI_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

let rootDir = '';
let targetFolder = '';
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-explain-cli-'));
  targetFolder = path.join(rootDir, '.rawbox');
  await fs.mkdir(runsDirFor(targetFolder), { recursive: true });
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(p.log, 'error').mockImplementation((() => undefined) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(rootDir, { recursive: true, force: true });
});

const logged = (): string => logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
const strip = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\x1b\[[0-9;]*m/g, '');
const errorText = (): string => strip(String(errorSpy.mock.calls[0]?.[0]));

const at = (second: number): string => `2026-08-15T12:00:${String(second).padStart(2, '0')}.000Z`;

const FIFO = { name: 'lmdb-fifo', valueSizeMax: 100, queueSizeMax: 8 };

async function writeDocuments(): Promise<void> {
  const keysByWorkflow = { exec: {}, guard: { jobs: { strategy: FIFO } }, market: {} };
  for (const [name, keys] of Object.entries(keysByWorkflow)) {
    await fs.writeFile(
      path.join(rootDir, `${name}.json`),
      JSON.stringify({
        kind: 'Workflow',
        formatVersion: '1.0',
        name,
        storage: { defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 100 }, keys },
        steps: [],
      }),
    );
  }
  await fs.writeFile(
    path.join(rootDir, 'workspace.json'),
    JSON.stringify({
      kind: 'Workspace',
      name: 'bot',
      workflowPathList: ['./exec.json', './guard.json', './market.json'],
    }),
  );
}

async function writeRun(
  workflow: string,
  eventList: readonly (object | string)[] | undefined,
  startedAt = at(0),
): Promise<void> {
  const runId = `run-${workflow}`;
  const logPath = path.join(targetFolder, `${runId}.ndjson`);
  const entry: RunRegistryEntry = {
    format: 1,
    run_id: runId,
    workspace: 'bot',
    workflow,
    pid: 1,
    pid_started_at: 0,
    started_at: startedAt,
    log_path: logPath,
    error_log_path: `${logPath}.error`,
    status: 'ok',
  };
  await fs.writeFile(registryFilePathFor(targetFolder, runId), JSON.stringify(entry));
  if (eventList !== undefined) {
    await fs.writeFile(logPath, eventList.map((event) => `${JSON.stringify(event)}\n`).join(''));
  }
}

type Bindings = Record<string, string>;
const plan = (
  ...stepList: { label?: string; input?: Bindings; output?: Bindings; error?: Bindings }[]
) => ({
  ts: at(0),
  event: 'run.plan',
  steps: stepList.map((step, index) => ({ index, input: {}, output: {}, error: {}, ...step })),
});
const start = (second: number, step: object, input?: object) => ({
  ts: at(second),
  event: 'step.start',
  step,
  ...(input === undefined ? {} : { input }),
});
const end = (second: number, step: object, result: object = {}) => ({
  ts: at(second),
  event: 'step.end',
  step,
  outcome: 'ok',
  duration_ms: 12,
  ...result,
});
const seed = (second: number, ...keys: string[]) => ({
  ts: at(second),
  event: 'storage.seed',
  keys,
  duration_ms: 0,
});
const runStart = (second: number) => ({ ts: at(second), event: 'run.start' });
const runEnd = (second: number) => ({ ts: at(second), event: 'run.end', outcome: 'ok', steps_total: 1 });

/** exec › admit reads guard:ok, which guard › check wrote from market:mark and its own floor. */
async function writeBot(): Promise<void> {
  await writeDocuments();
  const poll = { index: 0, iteration: 0, label: 'poll', operation: 'feed/poll' };
  await writeRun('market', [
    runStart(0),
    plan({ label: 'poll', input: { last: 'market:mark' }, output: { price: 'market:mark' } }),
    seed(1, 'mark'),
    start(2, poll, { last: 90 }),
    end(3, poll, { output: { price: 88 } }),
    runEnd(4),
  ]);
  const check = { index: 0, iteration: 0, label: 'check', operation: 'value-ops/compare' };
  await writeRun('guard', [
    runStart(5),
    plan({
      label: 'check',
      input: { a: 'market:mark', floor: 'guard:floor' },
      output: { result: 'guard:ok' },
    }),
    seed(6, 'floor'),
    start(7, check, { a: 88, floor: 90 }),
    end(8, check, { output: { result: false } }),
    runEnd(9),
  ]);
  const admit = { index: 0, iteration: 2, label: 'admit', operation: 'control-flow/branch' };
  await writeRun('exec', [
    runStart(10),
    plan(
      { label: 'admit', input: { condition: 'guard:ok', yes: 'exec:yes' } },
      { label: 'place' },
    ),
    seed(11, 'yes'),
    start(12, admit, { condition: false, yes: 'place' }),
    end(13, admit, { output: { label: 'wait' } }),
    runEnd(14),
  ]);
}

/** A run of `exec` whose only step has these inputs, read at second 20. */
async function writeStep(
  inputs: Record<string, readonly [key: string, value?: unknown]>,
  result?: object,
): Promise<void> {
  const step = { index: 0, iteration: 0, operation: 'op/x' };
  const bindings = Object.fromEntries(Object.entries(inputs).map(([field, [key]]) => [field, key]));
  const values = Object.fromEntries(
    Object.entries(inputs).flatMap(([field, [, value]]) =>
      value === undefined ? [] : [[field, value]],
    ),
  );
  await writeRun('exec', [
    runStart(15),
    plan({ input: bindings }),
    seed(16, 's'),
    start(20, step, values),
    ...(result === undefined ? [] : [end(21, step, result)]),
  ]);
}

const explain = (
  step: string,
  options: Parameters<typeof runsExplainCommand>[2] = {},
): Promise<number> => runsExplainCommand('run-exec', step, { cwd: rootDir, ...options });

async function textOf(
  step: string,
  options: Parameters<typeof runsExplainCommand>[2] = {},
): Promise<string[]> {
  expect(await explain(step, options)).toBe(0);
  return strip(logged()).split('\n');
}

describe('runs explain — text', () => {
  it('shows the chain, each step under the input it wrote', async () => {
    await writeBot();

    expect(await textOf('admit')).toEqual([
      'exec › admit #2   control-flow/branch   ok   12ms   2026-08-15T12:00:12.000Z   run-exec',
      '  → label = "wait"',
      '  condition = false   ◄ guard:ok',
      '    written by guard › check #0 at 12:00:08.000 in run-guard (inferred)',
      '      a = 88       ◄ market:mark',
      '        written by market › poll #0 at 12:00:03.000 in run-market (inferred)',
      '          last = 90   ◄ market:mark   seeded at 12:00:01.000 in run-market (inferred from time alone)',
      '      floor = 90   ◄ guard:floor   seeded at 12:00:06.000 in run-guard (inferred from time alone)',
      '  yes = "place"       ◄ exec:yes   seeded at 12:00:11.000 in run-exec (inferred from time alone)',
    ]);
  });

  it('says where it stopped', async () => {
    await writeBot();

    expect(await textOf('0', { depth: 1 })).toContain(
      '    written by guard › check #0 at 12:00:08.000 in run-guard (inferred) [inputs not shown: raise --depth]',
    );
  });

  it('does not repeat a step that is already above', async () => {
    await writeDocuments();
    const loop = (iteration: number) => ({ index: 0, iteration, label: 'loop' });
    await writeRun('exec', [
      runStart(0),
      plan({ label: 'loop', input: { n: 'exec:n' }, output: { n: 'exec:n' } }),
      start(1, loop(0), { n: 0 }),
      end(2, loop(0), { output: { n: 1, label: 'loop' } }),
      start(3, loop(1), { n: 1 }),
    ]);

    expect(await textOf('loop')).toEqual([
      'exec › loop #1   unfinished   2026-08-15T12:00:03.000Z   run-exec',
      '  n = 1   ◄ exec:n',
      '    written by exec › loop #0 at 12:00:02.000 in run-exec (inferred) [inputs not shown: same step as above]',
    ]);
  });

  it('shows a failure, and a key written by one', async () => {
    await writeDocuments();
    const step = { index: 0, iteration: 0 };
    await writeRun('guard', [
      runStart(0),
      plan({ error: { message: 'guard:why' } }),
      start(1, step, {}),
      end(2, step, { outcome: 'error', error: { message: 'no feed' } }),
      runEnd(3),
    ]);
    await writeStep(
      { why: ['guard:why', 'no feed'] },
      { outcome: 'error', error: { message: 'refused' } },
    );

    expect(await textOf('0')).toEqual([
      'exec › step-0 #0   op/x   error   12ms   2026-08-15T12:00:20.000Z   run-exec',
      '  ✗ message = "refused"',
      '  why = "no feed"   ◄ guard:why',
      '    written by guard › step-0 #0, which failed, at 12:00:02.000 in run-guard (inferred)',
    ]);
  });

  const GUARD_PLAN = plan({ output: { x: 'guard:x' } });
  const OTHER_STEP = start(5, { index: 1, iteration: 0 });

  it.each([
    [
      'log rotation deleted the events that may show the write (run-guard)',
      [{ ts: at(3), event: 'log.rotate' }, GUARD_PLAN, OTHER_STEP],
    ],
    [
      'a damaged line of a log may hide the write (run-guard)',
      [runStart(3), GUARD_PLAN, 'damaged', OTHER_STEP],
    ],
    [
      'a log lacks events of steps that ran, and one may show the write (run-guard)',
      [runStart(3), GUARD_PLAN, OTHER_STEP],
    ],
    [
      'a log has no step events (logs.steps is off), so a step may have written it unseen (run-guard)',
      [runStart(3), GUARD_PLAN, runEnd(4)],
    ],
    ['the workflow that owns the key has no recorded run from before the read', undefined],
  ])('says that %s', async (phrase, guardLog) => {
    await writeDocuments();
    if (guardLog !== undefined) {
      await writeRun('guard', guardLog);
    }
    await writeStep({ x: ['guard:x', 1] });

    expect((await textOf('0')).at(-1)).toBe(`  x = 1   ◄ guard:x   source unknown: ${phrase}`);
  });

  it('shortens long values and keeps each on one line', async () => {
    await writeDocuments();
    await writeStep({ s: ['exec:s', `line\n${'x'.repeat(5000)}`] }, {
      output: { fits: 'y'.repeat(58), big: '€'.repeat(500) },
    });

    const lineList = await textOf('0');

    expect(lineList).toHaveLength(4);
    expect(lineList[1]).toBe(`  → fits = "${'y'.repeat(58)}"`);
    expect(lineList[2]).toBe(`  → big = "${'€'.repeat(59)}… (502 characters)`);
    expect(lineList[3]).toMatch(/^ {2}s = "line\\nx+… \(5008 characters\) {3}◄ exec:s {3}seeded at/);
  });

  it('says what is not certain, and why a source is unknown', async () => {
    await writeDocuments();
    const step = (iteration: number) => ({ index: 0, iteration });
    await writeRun('guard', [
      runStart(0),
      plan({ output: { x: 'guard:same', y: 'guard:other', z: 'guard:blank' } }),
      start(1, step(0), {}),
      end(2, step(0), { output: { x: 1, y: 1, label: '__START__' } }),
      start(3, step(1), {}),
      end(18, step(1), { output: { x: 1, y: 2, label: '__START__' } }),
      start(30, step(2), {}),
    ]);
    await writeRun('market', undefined);
    await writeStep({
      same: ['guard:same', 1],
      other: ['guard:other', 3],
      blank: ['guard:blank'],
      job: ['guard:jobs', 'a'],
      never: ['guard:never', 0],
      mark: ['market:mark', 0],
      gone: ['nobody:key', 0],
    });

    const lineList = await textOf('0');
    const lineOf = (field: string): string =>
      lineList.find((line) => line.startsWith(`  ${field} = `))!.replace(/ {2,}/g, ' ').trim();

    expect(lineList[lineList.indexOf('  same = 1                 ◄ guard:same') + 1]).toBe(
      '    written by guard › step-0 #1 at 12:00:18.000 in run-guard (inferred, another write may be the one read)',
    );
    expect(lineOf('other')).toBe(
      'other = 3 ◄ guard:other source unknown: every write it could have read wrote another value',
    );
    expect(lineOf('blank')).toBe(
      'blank = (not recorded) ◄ guard:blank source unknown: several writes are possible, and the logs do not record their values',
    );
    expect(lineOf('job')).toBe('job = "a" ◄ guard:jobs source unknown: the key is a queue, which is not traced');
    expect(lineOf('never')).toBe(
      'never = 0 ◄ guard:never source unknown: no log that remains shows a write',
    );
    expect(lineOf('mark')).toMatch(
      /^mark = 0 ◄ market:mark source unknown: a log could not be read \(run-market: ENOENT.*\)$/,
    );
    expect(lineOf('gone')).toBe(
      'gone = 0 ◄ nobody:key source unknown: nothing tells whether the key is a queue',
    );
  });

  it('says when a link rests on time alone', async () => {
    await writeDocuments();
    const step = { index: 0, iteration: 0 };
    await writeRun('guard', [
      runStart(0),
      plan({ output: { x: 'guard:x' } }),
      start(1, step),
      end(2, step),
      runEnd(3),
    ]);
    await writeStep({ x: ['guard:x', 1] });

    expect((await textOf('0')).at(-1)).toBe(
      '    written by guard › step-0 #0 at 12:00:02.000 in run-guard (inferred from time alone)',
    );
  });

  it('dates a write of another day in full', async () => {
    await writeDocuments();
    const step = { index: 0, iteration: 0 };
    const day = (event: object) => ({ ...event, ts: '2026-08-14T23:59:59.999Z' });
    await writeRun(
      'guard',
      [runStart(0), plan({ output: { x: 'guard:x' } }), start(1, step, {}), end(2, step, { output: { x: 1 } }), runEnd(3)].map(day),
      '2026-08-14T00:00:00.000Z',
    );
    await writeStep({ x: ['guard:x', 1] });

    expect((await textOf('0')).at(-1)).toContain(' at 2026-08-14T23:59:59.999Z in run-guard');
  });

  it('shows values without keys when the log has no run.plan', async () => {
    const step = { index: 0, iteration: 0 };
    await writeRun('exec', [runStart(0), start(1, step, { n: 4 })]);

    expect((await textOf('0')).at(-1)).toBe(
      '  n = 4   source unknown: a log has no run.plan, which says which step uses which key (run-exec)',
    );
  });
});

describe('runs explain — json and exit codes', () => {
  it('prints exactly the object of the library', async () => {
    await writeBot();
    expect(await explain('admit', { output: 'json', depth: 2, iteration: 2 })).toBe(0);

    const run = JSON.parse(
      await fs.readFile(registryFilePathFor(targetFolder, 'run-exec'), 'utf-8'),
    ) as RunRegistryEntry;
    const expected = await explainStep({ targetFolder, run, step: 'admit' }, { depth: 2 });
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(logged())).toEqual(expected._unsafeUnwrap());
  });

  it.each([
    ['place', {}, 'step "place" exists, but never ran in this run'],
    ['nope', {}, 'the run has no step "nope"; its steps are admit, place'],
    ['admit', { iteration: 7 }, 'step "admit" ran, but not iteration 7; its latest is 2'],
    ['admit', { iteration: -1 }, '--iteration expects an integer >= 0; got -1'],
    ['admit', { depth: 0 }, '--depth expects an integer >= 1; got 0'],
    ['admit', { depth: Number.NaN }, '--depth expects an integer >= 1; got NaN'],
  ])('exits 1 for step %s with %o', async (step, options, message) => {
    await writeBot();
    expect(await explain(step, { ...options, output: 'json' })).toBe(1);
    expect(errorText()).toBe(message);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('exits 1 when there is no such run', async () => {
    expect(await explain('admit')).toBe(1);
    expect(errorText()).toBe(`No run registry entry found for "run-exec" under ${rootDir}.`);
  });

  it('exits 1 when the entry of the run is damaged', async () => {
    const entryPath = registryFilePathFor(targetFolder, 'run-exec');
    await fs.writeFile(entryPath, '{');
    expect(await explain('admit')).toBe(1);
    expect(errorText()).toBe(`Run registry entry "${entryPath}" could not be read.`);
  });

  it('exits 1 when the other runs cannot be listed', async () => {
    await writeBot();
    // A link to itself: unreadable for every user, root included.
    await fs.symlink('run-loop.json', registryFilePathFor(targetFolder, 'run-loop'));
    expect(await explain('admit')).toBe(1);
    expect(errorText()).toMatch(/^Failed to explain the step: ELOOP/);
  });
});

describe('runs explain — the built binary', () => {
  const runCli = (...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(process.execPath, [CLI_ENTRY, ...args], { cwd: rootDir }, (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr }),
      );
    });

  it('takes a label or an index, and exits 0 or 1', async () => {
    await writeBot();

    const byIndex = await runCli('runs', 'explain', 'run-exec', '0', '--depth', '1', '--iteration', '2');
    expect(byIndex).toMatchObject({ code: 0, stderr: '' });
    expect(byIndex.stdout).toContain('exec › admit #2');
    expect(byIndex.stdout).toContain('raise --depth');
    expect(byIndex.stdout).not.toContain('\x1b[');

    const json = await runCli('runs', 'explain', 'run-exec', 'admit', '--output', 'json');
    expect(JSON.parse(json.stdout)).toMatchObject({ depth: 3, step: { label: 'admit' } });

    const missing = await runCli('runs', 'explain', 'run-exec', 'place', '--output', 'json');
    expect(missing).toMatchObject({ code: 1, stdout: '' });
    expect(missing.stderr).toContain('never ran');
  }, 30_000);

  it('documents itself in --help', async () => {
    const { stdout } = await runCli('runs', 'explain', '--help');
    const text = stdout.replace(/\s+/g, ' ');
    expect(text).toContain('label or index');
    expect(text).toContain('Exit code: 0');
    expect(text).toContain('[default: 3]');
  }, 30_000);
});
