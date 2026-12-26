import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';

import { DEPENDENCY_ENV_READY_FILENAME, resolveDependencyEnvDir } from '@rawbox/runner';

import { runCommandDefinition, runWorkflowCommand } from '../src/commands/workflow/run.js';
import { clearTranscript, linesOf, reported } from './clack-transcript.js';

vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);

// ---------------------------------------------------------------------------
// `workflow run <workflow-path>` end to end (rawbox-cli README, "Execute
// Workflow (`run` / `workflow run`)"): a real npm install into a real env, a
// real store, a real run, one case per outcome.
//
// What the command decides around a run is `run-command.test.ts`, and how flags
// become options is `run-options.test.ts`; neither pays for an install.
//
// The plugin is a clone of the built default plugin under a name that resolves
// from nowhere but an env auto-setup produced, so a run that completes really
// did install and load it.
// ---------------------------------------------------------------------------

const PLUGIN = 'rawbox-plugin-autosetup-e2e';
const WORKFLOW_NAME = 'run-command-example';
const BUILT_PLUGIN_DIR = path.resolve(import.meta.dirname, '..', '..', 'rawbox-plugin-default');
const rootDir = path.join(import.meta.dirname, 'temp-run-test');
const pluginDir = path.join(rootDir, '_plugin');

/**
 * Clones the built default plugin into `destination` as `name`. `echoPrefix`
 * patches `value-ops/echo` to mark its output, so a run's own output names the
 * install it really loaded.
 */
async function clonePlugin(destination: string, name: string, echoPrefix?: string): Promise<void> {
  await fs.cp(BUILT_PLUGIN_DIR, destination, {
    recursive: true,
    filter: (source) => !['node_modules', 'tsconfig.tsbuildinfo'].includes(path.basename(source)),
  });

  const manifestPath = path.join(destination, 'package.json');
  const manifest: object = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
  await fs.writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, name, dependencies: {}, devDependencies: {}, scripts: {} }),
    'utf-8',
  );

  if (echoPrefix !== undefined) {
    const echoPath = path.join(destination, 'dist', 'value-ops', 'echo.definition.js');
    const source = await fs.readFile(echoPath, 'utf-8');
    const patched = source.replace('value: input.value', `value: \`${echoPrefix}:\${input.value}\``);
    expect(patched, 'echo definition was not in the expected form').not.toBe(source);
    await fs.writeFile(echoPath, patched, 'utf-8');
  }
}

beforeAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
  await clonePlugin(pluginDir, PLUGIN);
}, 120_000);

afterAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

beforeEach(() => {
  clearTranscript();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A step of the plugin as a YAML flow mapping. */
function step(operation: string, fields: string, specifier = `file:${pluginDir}`): string {
  return `{ plugin: ${PLUGIN}, specifier: "${specifier}", operation: ${operation}, ${fields} }`;
}

function workflowYaml(keyList: readonly string[], stepList: readonly string[]): string {
  return [
    'kind: Workflow',
    'formatVersion: "1.0"',
    `name: ${WORKFLOW_NAME}`,
    'storage:',
    '  defaultStrategy: { name: lmdb-kv, valueSizeMax: 1900 }',
    ...(keyList.length > 0 ? ['  keys:', ...keyList.map((key) => `    ${key}`)] : []),
    ...(stepList.length > 0 ? ['steps:', ...stepList.map((entry) => `  - ${entry}`)] : ['steps: []']),
  ].join('\n');
}

/** Sleeps, then halts without `fail`. */
const SLEEP_THEN_HALT = workflowYaml(
  ['sleep_ms: { seed: 1 }', 'halt_reason: { seed: run command test }'],
  [
    step('time/sleep', 'label: sleep-step, inputs: { ms: sleep_ms }, outputs: { timestamp: slept_at }'),
    step('control-flow/halt', 'label: done, inputs: { reason: halt_reason }'),
  ],
);

function echoYaml(specifier?: string): string {
  return workflowYaml(
    ['greeting: { seed: hello }'],
    [step('value-ops/echo', 'label: echo-step, inputs: { value: greeting }, outputs: { value: echoed }', specifier)],
  );
}

interface Scenario {
  directory: string;
  workspacePath: string;
  workflowPath: string;
}

/** `<root>/<name>/{workspace.yaml,workflows/main.yaml}`, plus `workspaceExtra` appended verbatim. */
async function makeScenario(name: string, workflow: string, workspaceExtra = ''): Promise<Scenario> {
  const directory = path.join(rootDir, name);
  const workspacePath = path.join(directory, 'workspace.yaml');
  const workflowPath = path.join(directory, 'workflows', 'main.yaml');
  await fs.mkdir(path.dirname(workflowPath), { recursive: true });
  await fs.writeFile(
    workspacePath,
    `kind: Workspace\nname: ${name}\nworkflowPathList:\n  - ./workflows/main.yaml\n${workspaceExtra}`,
    'utf-8',
  );
  await fs.writeFile(workflowPath, workflow, 'utf-8');
  return { directory, workspacePath, workflowPath };
}

/** `<directory>/.rawbox/envs/<hash>`, the env auto-setup installs the plugin into. */
function envDirOf(directory: string, specifier = `file:${pluginDir}`): string {
  return resolveDependencyEnvDir(path.join(directory, '.rawbox'), { plugin: PLUGIN, specifier }, directory);
}

async function readEvents(file: string): Promise<Array<Record<string, unknown>>> {
  return (await fs.readFile(file, 'utf-8'))
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The one run's files under the default log directory, named by the run id they share. */
async function defaultLogs(
  directory: string,
): Promise<{ runId: string; fileList: string[]; eventList: Array<Record<string, unknown>>; logDir: string }> {
  const logDir = path.join(directory, '.rawbox', 'logs', WORKFLOW_NAME);
  const fileList = await fs.readdir(logDir);
  // Segment 0 only: neither the error log nor a rotated `<run-id>.N.ndjson`.
  const logFileList = fileList.filter((file) => /^[^.]+\.ndjson$/.test(file));
  expect(logFileList).toHaveLength(1);
  const runId = logFileList[0]!.replace(/\.ndjson$/, '');
  return { runId, fileList, eventList: await readEvents(path.join(logDir, `${runId}.ndjson`)), logDir };
}

/** The value the one `echo-step` produced, read from the run's log. */
async function echoedValue(logFile: string): Promise<unknown> {
  const stepEnd = (await readEvents(logFile)).find((event) => event['event'] === 'step.end');
  return (stepEnd?.['output'] as Record<string, unknown> | undefined)?.['value'];
}

// ---------------------------------------------------------------------------

describe('workflow run — completing', () => {
  it('from a bare workflow path: discovers the workspace, installs the plugin, and logs the whole run', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario('completes', SLEEP_THEN_HALT);

    // Through the handler `run` and `workflow run` share. A halt without
    // `fail` is a clean exit.
    expect(await runCommandDefinition.handler({ 'workflow-path': workflowPath }), reported()).toBe(0);

    expect(reported()).toContain(`Auto-discovered workspace ${workspacePath}`);
    expect(reported()).toContain(`Auto-setup: plugin ${PLUGIN}`);
    const installed = path.join(envDirOf(directory), 'node_modules', PLUGIN, 'package.json');
    expect((await fs.stat(installed)).isFile()).toBe(true);

    const { runId, fileList, eventList } = await defaultLogs(directory);
    expect(runId).toMatch(/^run-/);
    // The error file is created by its first failure event, and there was none.
    expect(fileList).toEqual([`${runId}.ndjson`]);
    // The filename's run id is the one every event carries (OBSERVABILITY.md,
    // "The run-event stream").
    expect(new Set(eventList.map((event) => event['run_id']))).toEqual(new Set([runId]));
    expect(eventList[0]).toMatchObject({ event: 'run.start', format: 1, workflow: WORKFLOW_NAME });
    expect(eventList.at(-1)).toMatchObject({ event: 'run.end', outcome: 'ok' });
  }, 120_000);

  it('a second run finds the env ready and leaves it untouched', async () => {
    const { directory, workflowPath } = await makeScenario('second-run', SLEEP_THEN_HALT);
    expect(await runWorkflowCommand(workflowPath), reported()).toBe(0);
    // An install rewrites the env's `package.json`, and nothing else does.
    const manifestPath = path.join(envDirOf(directory), 'package.json');
    const before = (await fs.stat(manifestPath)).mtimeMs;
    clearTranscript();

    expect(await runWorkflowCommand(workflowPath), reported()).toBe(0);

    expect(reported()).not.toContain('Auto-setup');
    expect((await fs.stat(manifestPath)).mtimeMs).toBe(before);
  }, 180_000);

  it('--heartbeat reports the step in flight, between its own start and end', async () => {
    const { directory, workflowPath } = await makeScenario(
      'heartbeat',
      workflowYaml(
        ['sleep_ms: { seed: 300 }'],
        [step('time/sleep', 'label: long-sleep, inputs: { ms: sleep_ms }, outputs: { timestamp: slept_at }')],
      ),
    );
    const logFile = path.join(directory, 'run.ndjson');

    expect(await runWorkflowCommand(workflowPath, { logFile, heartbeatMs: 40 }), reported()).toBe(0);

    const eventList = await readEvents(logFile);
    const kindList = eventList.map((event) => event['event']);
    const heartbeatList = eventList.slice(kindList.indexOf('step.start') + 1, kindList.indexOf('step.end'));
    expect(heartbeatList.length).toBeGreaterThan(0);
    expect(kindList.filter((kind) => kind === 'run.heartbeat')).toHaveLength(heartbeatList.length);
    for (const event of heartbeatList) {
      expect(event).toMatchObject({
        event: 'run.heartbeat',
        step: { label: 'long-sleep' },
        in_flight_ms: expect.any(Number),
      });
      // Never an alarm.
      expect(event).not.toHaveProperty('severity');
    }
  }, 120_000);

  it('--seed beats the workspace block, which beats the workflow, and the log says which applied', async () => {
    const { directory, workflowPath } = await makeScenario(
      'seed-precedence',
      echoYaml(),
      // Keyed by path, spelt without the `./` the list entry carries.
      'seedOverrides:\n  workflows/main.yaml:\n    greeting: from-the-workspace\n',
    );
    const workspaceLog = path.join(directory, 'workspace.ndjson');
    const flagLog = path.join(directory, 'flag.ndjson');
    const applied = async (logFile: string): Promise<unknown[]> =>
      (await readEvents(logFile))
        .filter((event) => event['event'] === 'seed.override.applied')
        .map((event) => event['overrides']);

    expect(await runWorkflowCommand(workflowPath, { logFile: workspaceLog }), reported()).toBe(0);
    expect(
      await runWorkflowCommand(workflowPath, { logFile: flagLog, seed: ['greeting="from-the-cli"'] }),
      reported(),
    ).toBe(0);

    expect(await echoedValue(workspaceLog)).toBe('from-the-workspace');
    expect(await applied(workspaceLog)).toEqual([
      [{ key: 'greeting', source: expect.stringContaining('workspace.yaml') }],
    ]);
    expect(await echoedValue(flagLog)).toBe('from-the-cli');
    expect(await applied(flagLog)).toEqual([[{ key: 'greeting', source: 'the --seed flag' }]]);
  }, 120_000);
});

describe('workflow run — failing', () => {
  it('a plugin left missing by --no-setup exits 1 and fills the error log', async () => {
    const { directory, workflowPath } = await makeScenario('no-setup', SLEEP_THEN_HALT);

    expect(await runWorkflowCommand(workflowPath, { setup: false })).toBe(1);

    expect(reported()).not.toContain('Auto-setup');
    expect(linesOf('error')).toEqual([expect.stringContaining(PLUGIN)]);
    await expect(fs.stat(path.join(directory, '.rawbox', 'envs'))).rejects.toThrow();

    // The run had an id by then, so both files exist; the error log mirrors
    // the failure-shaped events of the other.
    const { runId, logDir } = await defaultLogs(directory);
    const errorEventList = await readEvents(path.join(logDir, `${runId}.error.ndjson`));
    expect(errorEventList.length).toBeGreaterThan(0);
    for (const event of errorEventList) {
      expect(event['run_id']).toBe(runId);
      expect(event['event'] === 'bootstrap.error' || event['outcome'] === 'error').toBe(true);
    }
  }, 60_000);

  it('a halt with `fail` exits 1 with its reason — the one signal a supervisor reads', async () => {
    const reason = 'the symbol is ACTIVE with no grid_state';
    const { directory, workflowPath } = await makeScenario(
      'failing-halt',
      workflowYaml(
        ['halt_fail: { seed: true }', `halt_reason: { seed: ${reason} }`],
        [step('control-flow/halt', 'label: refuse, inputs: { reason: halt_reason, fail: halt_fail }')],
      ),
    );

    expect(await runWorkflowCommand(workflowPath)).toBe(1);

    expect(linesOf('error')).toEqual([expect.stringContaining(reason)]);
    expect((await defaultLogs(directory)).eventList.at(-1)).toMatchObject({
      event: 'run.end',
      outcome: 'error',
      error: { message: reason },
    });
  }, 60_000);

  it('a --seed for a key the workflow does not seed is refused, naming the flag', async () => {
    const { workflowPath } = await makeScenario('seed-undeclared', echoYaml());

    expect(await runWorkflowCommand(workflowPath, { seed: ['nonexistent_key=1'] })).toBe(1);

    const [message] = linesOf('error');
    expect(message).toContain('Seed override for storage key "nonexistent_key"');
    expect(message).toContain('RESET that key on every run');
    expect(message).toContain('the --seed flag');
    expect(message).toContain('--seed.nonexistent_key');
  }, 60_000);

  it('a workflow with no steps fails in the run, past an auto-setup that had nothing to do', async () => {
    const { directory, workflowPath } = await makeScenario('no-steps', workflowYaml([], []));

    expect(await runWorkflowCommand(workflowPath)).toBe(1);

    expect(linesOf('error')).toEqual([expect.stringContaining('stepList')]);
    expect(reported()).not.toContain('Auto-setup');
    await expect(fs.stat(path.join(directory, '.rawbox', 'envs'))).rejects.toThrow();
  }, 60_000);
});

// ---------------------------------------------------------------------------
// One env per `(plugin, specifier)`
// ---------------------------------------------------------------------------

describe('workflow run — per-dependency envs', () => {
  it("a sibling workflow's invalid declaration does not block running a valid one", async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario('fault-isolation', SLEEP_THEN_HALT);
    await fs.appendFile(workspacePath, '  - ./workflows/broken.yaml\n', 'utf-8');
    await fs.writeFile(
      path.join(directory, 'workflows', 'broken.yaml'),
      workflowYaml([], ['{ plugin: missing-pkg, specifier: "@@invalid@@", operation: noop/op }']),
      'utf-8',
    );

    expect(await runWorkflowCommand(workflowPath), reported()).toBe(0);

    expect(reported()).not.toContain('missing-pkg');
    expect(await fs.readdir(path.join(directory, '.rawbox', 'envs'))).toEqual([
      path.basename(envDirOf(directory)),
    ]);
  }, 120_000);

  it('a specifier bump installs and runs the new version, even with the old one resolvable by name', async () => {
    const { directory, workflowPath } = await makeScenario('version-bump', echoYaml('file:./v1'));
    await clonePlugin(path.join(directory, 'v1'), PLUGIN, 'v1');
    await clonePlugin(path.join(directory, 'v2'), PLUGIN, 'v2');

    const firstLog = path.join(directory, 'first.ndjson');
    expect(await runWorkflowCommand(workflowPath, { logFile: firstLog }), reported()).toBe(0);
    expect(await echoedValue(firstLog)).toBe('v1:hello');

    // The stale-install hazard: the name now also resolves from the target
    // folder's own `node_modules` (still v1), on every walk up from the new
    // env. Name resolution alone would call the bumped env ready.
    const hoisted = path.join(directory, '.rawbox', 'node_modules');
    await fs.mkdir(hoisted, { recursive: true });
    await fs.symlink(path.join(directory, 'v1'), path.join(hoisted, PLUGIN), 'dir');
    await fs.writeFile(workflowPath, echoYaml('file:./v2'), 'utf-8');
    clearTranscript();

    const secondLog = path.join(directory, 'second.ndjson');
    expect(await runWorkflowCommand(workflowPath, { logFile: secondLog }), reported()).toBe(0);

    const envDir = envDirOf(directory, 'file:./v2');
    expect(envDir).not.toBe(envDirOf(directory, 'file:./v1'));
    expect(reported()).toContain(`installing into ${envDir}`);
    expect((await fs.stat(path.join(envDir, DEPENDENCY_ENV_READY_FILENAME))).isFile()).toBe(true);
    expect(await echoedValue(secondLog)).toBe('v2:hello');
  }, 180_000);
});

// ---------------------------------------------------------------------------
// `--workspace-name` (rawbox-runner README, "Implicit (workspace-less) workspaces")
// ---------------------------------------------------------------------------

describe('workflow run — without a workspace document', () => {
  async function makeLoneWorkflow(name: string): Promise<{ directory: string; workflowPath: string }> {
    const directory = path.join(rootDir, name);
    const workflowPath = path.join(directory, 'main.yaml');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(workflowPath, SLEEP_THEN_HALT, 'utf-8');
    return { directory, workflowPath };
  }

  it('runs beside the workflow file, installing into one env and writing no document', async () => {
    const { directory, workflowPath } = await makeLoneWorkflow('scratch');

    expect(await runWorkflowCommand(workflowPath, { workspaceName: 'scratch-a' }), reported()).toBe(0);

    const envDir = envDirOf(directory);
    expect(linesOf('info')).toEqual([
      'state persisted under workspace "scratch-a" — reruns with the same name share it.',
      expect.stringContaining(`installing into ${envDir}`),
      expect.stringContaining(`installed into ${envDir}`),
    ]);
    expect((await fs.readdir(directory)).sort()).toEqual(['.rawbox', 'main.yaml']);
    // The same per-env path a disk workspace takes: nothing is installed into
    // the target folder itself.
    expect((await fs.readdir(path.join(directory, '.rawbox'))).sort()).toEqual([
      'data',
      'envs',
      'logs',
      'runs',
    ]);
    expect(await fs.readdir(path.join(directory, '.rawbox', 'envs'))).toEqual([path.basename(envDir)]);
    expect((await fs.stat(path.join(envDir, 'node_modules', PLUGIN, 'package.json'))).isFile()).toBe(true);
  }, 120_000);

  it('shares state between runs of one name, isolates another, and --fresh wipes only its own', async () => {
    const { directory, workflowPath } = await makeLoneWorkflow('scratch-state');
    const dataDir = path.join(directory, '.rawbox', 'data');
    const run = async (workspaceName: string, fresh = false): Promise<void> => {
      expect(await runWorkflowCommand(workflowPath, { workspaceName, fresh }), reported()).toBe(0);
    };
    /** Survives for as long as the store's own directory does. */
    const marker = (name: string): string => path.join(dataDir, name, 'marker');

    await run('a');
    await run('b');
    expect((await fs.readdir(dataDir)).sort()).toEqual(['a', 'b']);
    await fs.writeFile(marker('a'), '', 'utf-8');
    await fs.writeFile(marker('b'), '', 'utf-8');

    await run('a');
    expect((await fs.stat(marker('a'))).isFile()).toBe(true);

    await run('a', true);
    await expect(fs.stat(marker('a'))).rejects.toThrow('ENOENT');
    expect(await fs.readdir(path.join(dataDir, 'a'))).not.toEqual([]);
    expect((await fs.stat(marker('b'))).isFile()).toBe(true);
  }, 180_000);
});
