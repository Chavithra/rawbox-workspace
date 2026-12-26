import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result } from 'neverthrow';

import {
  DEPENDENCY_ENV_READY_FILENAME,
  OUTCOME,
  getProcessStartedAtMs,
  resolveDependencyEnvDir,
  runWorkflowInstance,
  setupDependencyEnv,
  type RunConclusion,
} from '@rawbox/runner';

import { setupLockPathFor } from '../src/commands/workflow/setup-lock.js';
import { runWorkflowCommand } from '../src/commands/workflow/run.js';
import { writeRegistryEntrySync } from '../src/runs/registry-io.js';
import {
  readRegistryEntry,
  registryFilePathFor,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';
import { startOtelSdk } from '../src/telemetry/otel.js';
import { clearTranscript, linesOf, reported, transcript } from './clack-transcript.js';
import { FAKE_PLUGIN, installFakePlugin } from './fake-plugin.js';

vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);

vi.mock('@rawbox/runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@rawbox/runner')>()),
  runWorkflowInstance: vi.fn(),
  setupDependencyEnv: vi.fn(),
}));

vi.mock('../src/telemetry/otel.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/telemetry/otel.js')>()),
  startOtelSdk: vi.fn(),
}));

// ---------------------------------------------------------------------------
// What `runWorkflowCommand` decides around a run: which workspace, whether to
// install, which files, what the registry says, which exit code. The run itself
// (`runWorkflowInstance`) and npm (`setupDependencyEnv`) are stand-ins, so none
// of this pays for a store or an install; `run.test.ts` covers the real thing.
// ---------------------------------------------------------------------------

const rootDir = path.join(import.meta.dirname, 'temp-run-command-test');
const DEPENDENCY = { plugin: FAKE_PLUGIN, specifier: '^1.0.0' };

const runInstance = vi.mocked(runWorkflowInstance);
const installEnv = vi.mocked(setupDependencyEnv);
const startOtel = vi.mocked(startOtelSdk);

beforeAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

beforeEach(() => {
  clearTranscript();
  runInstance.mockReset().mockResolvedValue(ok({ outcome: OUTCOME.OK }));
  installEnv.mockReset().mockImplementation(async (targetFolder, dependency, workspaceDir) => {
    const envDir = resolveDependencyEnvDir(targetFolder, dependency, workspaceDir);
    await markInstalled(envDir);
    return ok(envDir);
  });
  startOtel.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Makes `envDir` look finished to the auto-setup pre-check. */
async function markInstalled(envDir: string): Promise<void> {
  await installFakePlugin(envDir);
  await fs.writeFile(path.join(envDir, DEPENDENCY_ENV_READY_FILENAME), '{}', 'utf-8');
}

interface Scenario {
  directory: string;
  workspacePath: string;
  workflowPath: string;
  targetFolder: string;
  envDir: string;
}

const STEPS = `
steps:
  - label: sleep
    plugin: ${FAKE_PLUGIN}
    specifier: "^1.0.0"
    operation: time/sleep
    inputs:
      ms: sleep_ms
`;

async function makeScenario(
  name: string,
  options: { workspace?: string; workflow?: string; steps?: string } = {},
): Promise<Scenario> {
  const directory = path.join(rootDir, name);
  const workspacePath = path.join(directory, 'workspace.yaml');
  const workflowPath = path.join(directory, 'workflows', 'main.yaml');
  await fs.mkdir(path.dirname(workflowPath), { recursive: true });
  await fs.writeFile(
    workspacePath,
    options.workspace ?? `kind: Workspace\nname: ${name}\nworkflowPathList:\n  - ./workflows/main.yaml\n`,
    'utf-8',
  );
  await fs.writeFile(
    workflowPath,
    options.workflow ??
      `
kind: Workflow
formatVersion: "1.0"
name: command-workflow
storage:
  defaultStrategy:
    name: lmdb-kv
    valueSizeMax: 1900
  keys:
    sleep_ms:
      seed: 1
${options.steps ?? STEPS}`.trimStart(),
    'utf-8',
  );
  const targetFolder = path.join(directory, '.rawbox');
  return {
    directory,
    workspacePath,
    workflowPath,
    targetFolder,
    envDir: resolveDependencyEnvDir(targetFolder, DEPENDENCY, directory),
  };
}

/** The one call the command made to the runner. */
function runCall(): {
  source: Parameters<typeof runWorkflowInstance>[0];
  logFile: string;
  errorLogFile: string | undefined;
  options: NonNullable<Parameters<typeof runWorkflowInstance>[4]>;
} {
  expect(runInstance).toHaveBeenCalledTimes(1);
  const [source, , logFile, errorLogFile, options] = runInstance.mock.calls[0]!;
  return { source, logFile, errorLogFile, options: options! };
}

// ---------------------------------------------------------------------------

describe('workflow run — refusals before anything is written', () => {
  it('refuses a malformed --seed before opening any file', async () => {
    const absent = path.join(rootDir, 'absent', 'main.yaml');

    expect(await runWorkflowCommand(absent, { seed: ['greeting=not-json'] })).toBe(1);

    expect(transcript()).toEqual([
      { call: 'error', text: expect.stringContaining('--seed "greeting"="not-json" is not valid JSON') },
    ]);
  });

  it.each(['   ', '../../outside'])('refuses --resume %j, which is not a run id', async (resume) => {
    expect(await runWorkflowCommand(path.join(rootDir, 'absent.yaml'), { resume })).toBe(1);

    expect(transcript()).toEqual([
      {
        call: 'error',
        text:
          'Invalid --resume value: a run id is letters, digits, ".", "_" and "-", ' +
          'starting with a letter or digit.',
      },
    ]);
  });

  it('reports a workflow file that cannot be read', async () => {
    const absent = path.join(rootDir, 'absent.yaml');

    expect(await runWorkflowCommand(absent)).toBe(1);

    expect(linesOf('error')).toEqual([
      expect.stringContaining(`Failed to load workflow "${absent}": ENOENT`),
    ]);
  });

  it('reports a workflow document that is not valid', async () => {
    const { workflowPath } = await makeScenario('invalid-workflow', { workflow: 'name: legacy\n' });

    expect(await runWorkflowCommand(workflowPath)).toBe(1);

    expect(linesOf('error')).toEqual([expect.stringContaining('is not a Rawbox workflow document')]);
    expect(runInstance).not.toHaveBeenCalled();
  });
});

describe('workflow run — the workspace it runs in', () => {
  it('discovers the workspace and says so', async () => {
    const scenario = await makeScenario('discovered');

    expect(await runWorkflowCommand(scenario.workflowPath, { setup: false })).toBe(0);

    expect(linesOf('info')).toEqual([
      `Auto-discovered workspace ${scenario.workspacePath} (kind: Workspace).`,
    ]);
    expect(runCall().source).toBe(scenario.workspacePath);
  });

  it('--workspace skips discovery', async () => {
    const scenario = await makeScenario('explicit');

    expect(
      await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: false }),
    ).toBe(0);

    expect(transcript()).toEqual([]);
    expect(runCall().source).toBe(scenario.workspacePath);
  });

  it('refuses to guess between two workspaces', async () => {
    const scenario = await makeScenario('ambiguous');
    await fs.copyFile(scenario.workspacePath, path.join(scenario.directory, 'staging.yaml'));

    expect(await runWorkflowCommand(scenario.workflowPath)).toBe(1);

    expect(linesOf('error')).toEqual([
      expect.stringMatching(/^Several workspace documents were found[\s\S]*Pass the one to run against/),
    ]);
    expect(runInstance).not.toHaveBeenCalled();
  });

  it('fails naming the directories searched and both ways out when there is none', async () => {
    const scenario = await makeScenario('none');
    await fs.rm(scenario.workspacePath);

    expect(await runWorkflowCommand(scenario.workflowPath)).toBe(1);

    const [message] = linesOf('error');
    expect(message).toContain(`Could not locate a workspace document for "${scenario.workflowPath}"`);
    expect(message).toContain(`  - ${path.dirname(scenario.workflowPath)}`);
    expect(message).toContain('--workspace <workspace file>');
    expect(message).toContain('--workspace-name <name>');
  });

  it('--workspace-name synthesizes one around the workflow file', async () => {
    const scenario = await makeScenario('scratch');

    expect(
      await runWorkflowCommand(scenario.workflowPath, { workspaceName: 'scratch-a', setup: false }),
    ).toBe(0);

    expect(linesOf('info')).toEqual([
      'state persisted under workspace "scratch-a" — reruns with the same name share it.',
    ]);
    const workflowDir = path.dirname(scenario.workflowPath);
    expect(runCall().source).toEqual({
      workspace: { kind: 'Workspace', name: 'scratch-a', workflowPathList: [scenario.workflowPath] },
      dir: workflowDir,
    });
    expect(runCall().logFile.startsWith(path.join(workflowDir, '.rawbox', 'logs'))).toBe(true);
  });

  it('--fresh deletes that scratch name\'s store and leaves the others', async () => {
    const scenario = await makeScenario('scratch-fresh');
    const dataDir = path.join(path.dirname(scenario.workflowPath), '.rawbox', 'data');
    await fs.mkdir(path.join(dataDir, 'mine'), { recursive: true });
    await fs.mkdir(path.join(dataDir, 'other'), { recursive: true });

    await runWorkflowCommand(scenario.workflowPath, { workspaceName: 'mine', fresh: true, setup: false });

    expect(await fs.readdir(dataDir)).toEqual(['other']);
  });

  it('keeps that scratch name\'s store without --fresh', async () => {
    const scenario = await makeScenario('scratch-kept');
    const dataDir = path.join(path.dirname(scenario.workflowPath), '.rawbox', 'data');
    await fs.mkdir(path.join(dataDir, 'mine'), { recursive: true });

    await runWorkflowCommand(scenario.workflowPath, { workspaceName: 'mine', setup: false });

    expect(await fs.readdir(dataDir)).toEqual(['mine']);
  });
});

describe('workflow run — auto-setup', () => {
  it('installs what is missing, before the run', async () => {
    const scenario = await makeScenario('setup-missing');

    expect(await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath })).toBe(0);

    expect(linesOf('info')).toEqual([
      `Auto-setup: plugin ${FAKE_PLUGIN} (^1.0.0) not yet installed — installing into ${scenario.envDir}...`,
      `Auto-setup complete — ${FAKE_PLUGIN}@^1.0.0 installed into ${scenario.envDir}.`,
    ]);
    expect(installEnv).toHaveBeenCalledTimes(1);
    expect(installEnv.mock.invocationCallOrder[0]).toBeLessThan(runInstance.mock.invocationCallOrder[0]!);
  });

  it('says nothing and installs nothing once the env is ready', async () => {
    const scenario = await makeScenario('setup-ready');
    await markInstalled(scenario.envDir);

    expect(await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath })).toBe(0);

    expect(transcript()).toEqual([]);
    expect(installEnv).not.toHaveBeenCalled();
  });

  it('--setup reinstalls a ready env', async () => {
    const scenario = await makeScenario('setup-forced');
    await markInstalled(scenario.envDir);

    await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: true });

    expect(linesOf('info')[0]).toBe(
      `--setup passed: reinstalling ${FAKE_PLUGIN}@^1.0.0 into ${scenario.envDir}...`,
    );
    expect(installEnv).toHaveBeenCalledTimes(1);
  });

  it('--no-setup leaves a missing plugin for the run to report', async () => {
    const scenario = await makeScenario('setup-off');

    await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: false });

    expect(transcript()).toEqual([]);
    expect(installEnv).not.toHaveBeenCalled();
    expect(runInstance).toHaveBeenCalledTimes(1);
    await expect(fs.stat(path.join(scenario.targetFolder, 'envs'))).rejects.toThrow();
  });

  it('has nothing to do for a workflow with no steps', async () => {
    const scenario = await makeScenario('setup-no-steps', { steps: 'steps: []\n' });

    await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: true });

    expect(transcript()).toEqual([]);
    expect(installEnv).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(scenario.targetFolder, 'envs'))).rejects.toThrow();
  });

  it('a failed install fails the command without starting a run', async () => {
    const scenario = await makeScenario('setup-fails');
    installEnv.mockResolvedValue(err('npm exploded'));

    expect(await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath })).toBe(1);

    expect(linesOf('error')).toEqual(['Auto-setup failed: npm exploded']);
    expect(runInstance).not.toHaveBeenCalled();
  });

  it('warns when it takes over a lock its owner abandoned', async () => {
    const scenario = await makeScenario('setup-stale-lock');
    const lockPath = setupLockPathFor(scenario.envDir);
    await fs.mkdir(scenario.envDir, { recursive: true });
    // This process's pid, with a start time that cannot be its own.
    await fs.writeFile(
      lockPath,
      JSON.stringify({ pid: process.pid, pid_started_at: 1, created_at: new Date(0).toISOString() }),
      'utf-8',
    );

    expect(await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath })).toBe(0);

    expect(linesOf('warn')).toEqual([
      expect.stringMatching(/^Recovered a stale auto-setup lock at ".*\.rawbox-setup\.lock" \(.*\) — taking it over\.$/),
    ]);
    expect(linesOf('warn')[0]).toContain(lockPath);
  });

  it('joins an install another process is already doing', async () => {
    const scenario = await makeScenario('setup-joined');
    const lockPath = setupLockPathFor(scenario.envDir);
    await fs.mkdir(scenario.envDir, { recursive: true });
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        pid_started_at: getProcessStartedAtMs(process.pid) ?? Date.now(),
        created_at: new Date().toISOString(),
      }),
      'utf-8',
    );

    const run = runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath });
    await vi.waitFor(() => {
      expect(reported()).toContain(`Auto-setup already in progress (pid ${process.pid})`);
    });
    await markInstalled(scenario.envDir);
    await fs.rm(lockPath);

    expect(await run).toBe(0);
    expect(linesOf('info').at(-1)).toBe(
      `Auto-setup: another concurrent run already installed ${FAKE_PLUGIN}@^1.0.0 into ` +
        `${scenario.envDir} — proceeding without installing again.`,
    );
    expect(installEnv).not.toHaveBeenCalled();
  });
});

describe('workflow run — run id, log files and registry entry', () => {
  /** The registry entry as the runner would find it, read while it "runs". */
  function captureEntryDuringRun(targetFolder: string): { entry?: RunRegistryEntry | undefined } {
    const captured: { entry?: RunRegistryEntry | undefined } = {};
    runInstance.mockImplementation(async (_source, _workflow, _log, _errorLog, options) => {
      captured.entry = await readRegistryEntry(registryFilePathFor(targetFolder, options!.runId!));
      return ok({ outcome: OUTCOME.OK });
    });
    return captured;
  }

  it('names the default files by run id and registers the run as bootstrapping before it starts', async () => {
    const scenario = await makeScenario('registered');
    const captured = captureEntryDuringRun(scenario.targetFolder);

    await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: false });

    const { logFile, errorLogFile, options } = runCall();
    const logDir = path.join(scenario.targetFolder, 'logs', 'command-workflow');
    expect(options.runId).toMatch(/^run-/);
    expect(logFile).toBe(path.join(logDir, `${options.runId}.ndjson`));
    expect(errorLogFile).toBe(path.join(logDir, `${options.runId}.error.ndjson`));
    expect(captured.entry).toEqual({
      format: RUN_REGISTRY_FORMAT,
      run_id: options.runId,
      workspace: 'registered',
      workflow: 'command-workflow',
      pid: process.pid,
      pid_started_at: expect.any(Number),
      started_at: expect.any(String),
      log_path: logFile,
      error_log_path: errorLogFile,
      status: RUN_STATUS.BOOTSTRAPPING,
    });
  });

  it('--log-file and --error-log replace the defaults', async () => {
    const scenario = await makeScenario('log-overrides');

    await runWorkflowCommand(scenario.workflowPath, {
      workspace: scenario.workspacePath,
      setup: false,
      logFile: 'custom/run.txt',
      errorLog: path.join(scenario.directory, 'errors.txt'),
    });

    expect(runCall()).toMatchObject({
      logFile: path.resolve('custom/run.txt'),
      errorLogFile: path.join(scenario.directory, 'errors.txt'),
    });
  });

  it('--resume continues the recorded run: its id, its start time and its files', async () => {
    const scenario = await makeScenario('resumed');
    const earlier: RunRegistryEntry = {
      format: RUN_REGISTRY_FORMAT,
      run_id: 'run-earlier',
      workspace: 'resumed',
      workflow: 'command-workflow',
      pid: 1,
      pid_started_at: 1,
      started_at: '2020-01-01T00:00:00.000Z',
      log_path: path.join(scenario.directory, 'earlier.ndjson'),
      error_log_path: path.join(scenario.directory, 'earlier.error.ndjson'),
      status: RUN_STATUS.ERROR,
    };
    writeRegistryEntrySync(registryFilePathFor(scenario.targetFolder, 'run-earlier'), earlier);
    const captured = captureEntryDuringRun(scenario.targetFolder);

    await runWorkflowCommand(scenario.workflowPath, {
      workspace: scenario.workspacePath,
      setup: false,
      resume: ' run-earlier ',
    });

    const { logFile, errorLogFile, options } = runCall();
    expect(options).toMatchObject({ runId: 'run-earlier', resume: true });
    expect(logFile).toBe(earlier.log_path);
    expect(errorLogFile).toBe(earlier.error_log_path);
    expect(captured.entry).toMatchObject({
      started_at: earlier.started_at,
      pid: process.pid,
      status: RUN_STATUS.BOOTSTRAPPING,
    });
  });

  it('--resume without a recorded run falls back to the default files', async () => {
    const scenario = await makeScenario('resumed-unrecorded');

    await runWorkflowCommand(scenario.workflowPath, {
      workspace: scenario.workspacePath,
      setup: false,
      resume: 'run-gone',
    });

    expect(path.basename(runCall().logFile)).toBe('run-gone.ndjson');
  });

  it('names the workspace after its file when the document does not load', async () => {
    const scenario = await makeScenario('unloadable-workspace', { workspace: 'kind: Workspace\nname: 5\n' });
    const captured = captureEntryDuringRun(scenario.directory);

    expect(await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: false })).toBe(0);

    expect(linesOf('warn')).toEqual([
      expect.stringContaining(`Resolving from "${scenario.directory}": the workspace document could not be loaded`),
    ]);
    expect(captured.entry?.workspace).toBe('workspace');
  });

  it('prunes earlier runs by the workspace\'s own logs.prune:, but never while resuming', async () => {
    const scenario = await makeScenario('pruned', {
      workspace:
        'kind: Workspace\nname: pruned\nworkflowPathList:\n  - ./workflows/main.yaml\n' +
        'logs:\n  prune:\n    keep: 1\n',
    });
    for (const index of [1, 2, 3]) {
      writeRegistryEntrySync(registryFilePathFor(scenario.targetFolder, `run-old-${index}`), {
        format: RUN_REGISTRY_FORMAT,
        run_id: `run-old-${index}`,
        workspace: 'pruned',
        workflow: 'command-workflow',
        pid: 1,
        pid_started_at: 1,
        started_at: `2020-01-0${index}T00:00:00.000Z`,
        log_path: path.join(scenario.directory, `${index}.ndjson`),
        error_log_path: path.join(scenario.directory, `${index}.error.ndjson`),
        status: RUN_STATUS.OK,
      });
    }
    const oldRuns = async (): Promise<string[]> =>
      (await fs.readdir(path.join(scenario.targetFolder, 'runs')))
        .filter((file) => file.startsWith('run-old-'))
        .sort();
    const options = { workspace: scenario.workspacePath, setup: false };

    await runWorkflowCommand(scenario.workflowPath, { ...options, resume: 'run-old-1' });
    expect(await oldRuns()).toEqual(['run-old-1.json', 'run-old-2.json', 'run-old-3.json']);

    await runWorkflowCommand(scenario.workflowPath, options);
    expect(await oldRuns()).not.toContain('run-old-2.json');
  });
});

describe('workflow run — what reaches the runner', () => {
  it('passes the log policy of the document, each flag overriding its own field', async () => {
    const scenario = await makeScenario('log-policy', {
      workspace:
        'kind: Workspace\nname: log-policy\nworkflowPathList:\n  - ./workflows/main.yaml\n' +
        'logs:\n  async: true\n  steps: summary\n  rotate:\n    maxBytes: 1048576\n    maxFiles: 2\n',
    });
    const options = { workspace: scenario.workspacePath, setup: false };

    await runWorkflowCommand(scenario.workflowPath, options);
    expect(runCall().options).toMatchObject({
      logsAsync: true,
      logsSteps: 'summary',
      logsRotate: { maxBytes: 1048576, maxFiles: 2 },
    });

    runInstance.mockClear();
    await runWorkflowCommand(scenario.workflowPath, { ...options, logAsync: false });
    expect(runCall().options).toMatchObject({ logsAsync: false, logsSteps: 'summary' });

    runInstance.mockClear();
    await runWorkflowCommand(scenario.workflowPath, { ...options, logSteps: 'off' });
    expect(runCall().options).toMatchObject({ logsAsync: true, logsSteps: 'off' });
  });

  it('passes the timing flags, 0 included, and the --seed layer', async () => {
    const scenario = await makeScenario('runner-options');

    await runWorkflowCommand(scenario.workflowPath, {
      workspace: scenario.workspacePath,
      setup: false,
      heartbeatMs: 0,
      preflightTimeoutMs: 0,
      seed: ['sleep_ms=7'],
    });

    expect(runCall().options).toMatchObject({
      heartbeatMs: 0,
      preflightTimeoutMs: 0,
      seedOverrideLayerList: [
        { valueRecord: { sleep_ms: 7 }, blockPath: '--seed', source: 'the --seed flag' },
      ],
    });
  });

  it('leaves out what no flag asked for, so the runner\'s own defaults apply', async () => {
    const scenario = await makeScenario('runner-defaults');

    await runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: false });

    const { options } = runCall();
    expect(options).not.toHaveProperty('heartbeatMs');
    expect(options).not.toHaveProperty('preflightTimeoutMs');
    expect(options).not.toHaveProperty('seedOverrideLayerList');
    expect(options).not.toHaveProperty('resume');
    expect(options.sinkList).toHaveLength(2);
  });
});

describe('workflow run — OpenTelemetry', () => {
  it('--otel adds a third sink and flushes the SDK even when the run fails', async () => {
    const scenario = await makeScenario('otel-on');
    const shutdown = vi.fn(async () => {});
    startOtel.mockResolvedValue({ shutdown });
    runInstance.mockResolvedValue(err('it broke'));

    expect(
      await runWorkflowCommand(scenario.workflowPath, {
        workspace: scenario.workspacePath,
        setup: false,
        otel: true,
      }),
    ).toBe(1);

    expect(runCall().options.sinkList).toHaveLength(3);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('--otel shuts down the SDK even when runWorkflowInstance throws', async () => {
    const scenario = await makeScenario('otel-throws');
    const shutdown = vi.fn(async () => {});
    startOtel.mockResolvedValue({ shutdown });
    runInstance.mockRejectedValue(new Error('unexpected crash'));

    await expect(
      runWorkflowCommand(scenario.workflowPath, {
        workspace: scenario.workspacePath,
        setup: false,
        otel: true,
      }),
    ).rejects.toThrow('unexpected crash');

    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it('a telemetry that cannot start is a warning, not a failed run', async () => {
    const scenario = await makeScenario('otel-broken');
    startOtel.mockRejectedValue(new Error('no exporter'));

    expect(
      await runWorkflowCommand(scenario.workflowPath, {
        workspace: scenario.workspacePath,
        setup: false,
        otel: true,
      }),
    ).toBe(0);

    expect(linesOf('warn')).toEqual([
      'OpenTelemetry export could not be started, continuing without it: no exporter',
    ]);
    expect(runCall().options.sinkList).toHaveLength(2);
  });

  it('is never loaded when off', async () => {
    const scenario = await makeScenario('otel-off');

    await runWorkflowCommand(scenario.workflowPath, {
      workspace: scenario.workspacePath,
      setup: false,
      otel: false,
    });

    expect(startOtel).not.toHaveBeenCalled();
  });
});

describe('workflow run — outcome and signals', () => {
  /** Runs the command with a stand-in run that calls `during` while it is in flight. */
  async function runWith(
    name: string,
    during: (signal: AbortSignal) => void,
    result: Result<RunConclusion, string>,
  ): Promise<number> {
    const scenario = await makeScenario(name);
    runInstance.mockImplementation(async (_source, _workflow, _log, _errorLog, options) => {
      during(options!.signal!);
      return result;
    });
    return runWorkflowCommand(scenario.workflowPath, { workspace: scenario.workspacePath, setup: false });
  }

  function captureStderr(): string[] {
    const chunkList: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      chunkList.push(String(chunk));
      return true;
    });
    return chunkList;
  }

  const INTERRUPTED = ok({ outcome: OUTCOME.INTERRUPTED });

  it('reports a failed run and exits 1', async () => {
    expect(await runWith('outcome-error', () => {}, err('step "sleep" failed'))).toBe(1);

    expect(linesOf('error')).toEqual(['Error executing workflow: step "sleep" failed']);
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const)('the first %s aborts the run, which then exits %i', async (signalName, exitCode) => {
    const stderr = captureStderr();
    const listenersBefore = process.listenerCount(signalName);
    let abortedBefore: boolean | undefined;
    let abortedAfter: boolean | undefined;

    const code = await runWith(
      `outcome-${signalName}`,
      (signal) => {
        abortedBefore = signal.aborted;
        process.emit(signalName, signalName);
        abortedAfter = signal.aborted;
      },
      INTERRUPTED,
    );

    expect(code).toBe(exitCode);
    expect([abortedBefore, abortedAfter]).toEqual([false, true]);
    expect(stderr.join('')).toContain(
      `received ${signalName} — writing run.end and flushing logs (repeat to force quit)`,
    );
    // Both listeners are gone once the run has concluded.
    expect(process.listenerCount(signalName)).toBe(listenersBefore);
  });

  it.each([
    ['SIGTERM', 'SIGINT', 130],
    ['SIGINT', 'SIGTERM', 143],
  ] as const)('a second signal quits at once (%s then %s exits %i)', async (first, second, exitCode) => {
    captureStderr();
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit');
    });

    await expect(
      runWith(
        `outcome-${first}-${second}`,
        () => {
          process.emit(first, first);
          expect(exit).not.toHaveBeenCalled();
          process.emit(second, second);
        },
        INTERRUPTED,
      ),
    ).rejects.toThrow('process.exit');

    expect(exit).toHaveBeenCalledExactlyOnceWith(exitCode);
  });

  it('exits 0 when the run finished despite a late signal', async () => {
    captureStderr();

    expect(
      await runWith('outcome-late', () => process.emit('SIGTERM', 'SIGTERM'), ok({ outcome: OUTCOME.OK })),
    ).toBe(0);
  });

  it('an interruption with no signal of its own exits 143', async () => {
    expect(await runWith('outcome-unsignalled', () => {}, INTERRUPTED)).toBe(143);
  });
});
