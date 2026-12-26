import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';

import { workspaceHealthCommand } from '../src/commands/workspace/health.js';
import {
  registryFilePathFor,
  runsDirFor,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';
import type { ProcessProbe } from '@rawbox/runner';

// `workspace health` prints what `readWorkspaceHealth` judged. The rules are
// tested in the runner; these check what a user of the command sees.

const CLI_ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');

let rootDir = '';
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-health-cli-'));
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(p.log, 'error').mockImplementation((() => undefined) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(rootDir, { recursive: true, force: true });
});

const logged = (): string => logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
// eslint-disable-next-line no-control-regex
const loggedText = (): string => logged().replace(/\x1b\[[0-9;]*m/g, '');
const errorText = (): string => String(errorSpy.mock.calls[0]?.[0]);

const workflowDocument = (name: string): string =>
  [
    'kind: Workflow',
    'formatVersion: "1.0"',
    `name: ${name}`,
    'storage:',
    '  defaultStrategy:',
    '    name: lmdb-kv',
    '    valueSizeMax: 1900',
    'steps: []',
    '',
  ].join('\n');

/** A workspace listing `workflowNameList` in order; a name starting `broken` does not load. */
async function writeWorkspace(workflowNameList: readonly string[]): Promise<string> {
  for (const name of workflowNameList) {
    await fs.writeFile(
      path.join(rootDir, `${name}.yaml`),
      name.startsWith('broken') ? 'kind: Workflow\nname: [\n' : workflowDocument(name),
    );
  }
  const list = workflowNameList.map((name) => `\n  - ./${name}.yaml`).join('') || ' []';
  const workspacePath = path.join(rootDir, 'workspace.yaml');
  await fs.writeFile(workspacePath, `kind: Workspace\nname: bot\nworkflowPathList:${list}\n`);
  return workspacePath;
}

/** The latest run of `workflow`, with an empty log. */
async function writeRun(workflow: string, overrides: Partial<RunRegistryEntry> = {}): Promise<void> {
  const targetFolder = path.join(rootDir, '.rawbox');
  const logPath = path.join(targetFolder, 'logs', `${workflow}.ndjson`);
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.writeFile(logPath, '');
  await fs.mkdir(runsDirFor(targetFolder), { recursive: true });
  const entry: RunRegistryEntry = {
    format: RUN_REGISTRY_FORMAT,
    run_id: `run-${workflow}`,
    workspace: 'bot',
    workflow,
    pid: 999999,
    pid_started_at: 0,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    log_path: logPath,
    error_log_path: logPath,
    status: RUN_STATUS.OK,
    ...overrides,
  };
  await fs.writeFile(registryFilePathFor(targetFolder, entry.run_id), JSON.stringify(entry));
}

const failed = (message: string): Partial<RunRegistryEntry> => ({
  status: RUN_STATUS.ERROR,
  error: { message },
});

const ALIVE = (): ProcessProbe => ({ alive: true, startedAtMs: 0 });

const health = (
  pathArg: string | undefined,
  options: Parameters<typeof workspaceHealthCommand>[1] = {},
): Promise<number> => workspaceHealthCommand(pathArg, { cwd: rootDir, probe: ALIVE, ...options });

describe('workspace health — text', () => {
  it('puts the overall verdict first, then unhealthy, unknown and healthy, each in document order', async () => {
    await writeWorkspace(['fine-a', 'bad-a', 'idle-a', 'fine-b', 'bad-b', 'idle-b']);
    await writeRun('fine-a');
    await writeRun('fine-b');
    await writeRun('bad-a', failed('exchange refused'));
    await writeRun('bad-b', failed('no funds'));

    expect(await health(rootDir)).toBe(2);

    expect(loggedText()).toBe(
      [
        'UNHEALTHY  bot',
        '',
        '  unhealthy  bad-a   the run failed: exchange refused',
        '  unhealthy  bad-b   the run failed: no funds',
        '  unknown    idle-a  the workflow has never run',
        '  unknown    idle-b  the workflow has never run',
        '  healthy    fine-a  the run finished',
        '  healthy    fine-b  the run finished',
      ].join('\n'),
    );
  });

  it('exits 0 when healthy and marks a warning under the reasons', async () => {
    await writeWorkspace(['boot']);
    await writeRun('boot', { steps_failed: 1 });

    expect(await health(rootDir)).toBe(0);

    expect(loggedText()).toBe(
      ['HEALTHY  bot', '', '  healthy    boot  the run finished', '                   ! 1 step failed'].join('\n'),
    );
  });

  it('exits 3 when a running workflow cannot be judged', async () => {
    await writeWorkspace(['guard']);
    await writeRun('guard', { status: RUN_STATUS.RUNNING });

    expect(await health(rootDir)).toBe(3);

    expect(loggedText()).toContain('UNKNOWN  bot');
    expect(loggedText()).toContain('  unknown    guard  the run is running, and no key declares maxAgeMs');
  });

  it('says why a workspace with no workflows is unknown', async () => {
    await writeWorkspace([]);

    expect(await health(rootDir)).toBe(3);

    expect(loggedText()).toBe('UNKNOWN  bot\n\n  the workspace lists no workflows');
  });

  it('keeps a multi-line reason indented under its own column', async () => {
    await writeWorkspace(['bad']);
    await writeRun('bad', failed('first line\nsecond line\r\nthird line\n'));

    await health(rootDir);

    expect(loggedText().split('\n').slice(2)).toEqual([
      '  unhealthy  bad  the run failed: first line',
      '                    second line',
      '                    third line',
    ]);
  });

  it('shows a workflow whose document does not load by its path', async () => {
    await writeWorkspace(['broken']);

    expect(await health(rootDir)).toBe(3);

    const lineList = loggedText().split('\n').slice(2);
    expect(lineList[0]).toMatch(/^ {2}unknown {4}\.\/broken\.yaml {2}the workflow document does not load: /);
    const column = lineList[0]!.indexOf('the workflow');
    expect(lineList.slice(1).every((line) => line.startsWith(' '.repeat(column)))).toBe(true);
  });
});

describe('workspace health — json and path', () => {
  it('prints exactly the health object, in document order', async () => {
    await writeWorkspace(['fine', 'bad']);
    await writeRun('fine');
    await writeRun('bad', failed('no funds'));

    expect(await health(rootDir, { output: 'json' })).toBe(2);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(logged());
    expect(Object.keys(printed)).toEqual(['workspace', 'targetFolder', 'generatedAt', 'verdict', 'workflowList']);
    expect(printed.verdict).toBe('unhealthy');
    expect(printed.workflowList.map((w: { workflowName: string }) => w.workflowName)).toEqual(['fine', 'bad']);
  });

  it('accepts the document, its directory or no path', async () => {
    const workspacePath = await writeWorkspace(['fine']);
    await writeRun('fine');

    for (const pathArg of [workspacePath, rootDir, undefined]) {
      logSpy.mockClear();
      expect(await health(pathArg)).toBe(0);
      expect(loggedText()).toContain('HEALTHY  bot');
    }
  });

  it('exits 1 on a bad path', async () => {
    expect(await health('./nope/workspace.yaml')).toBe(1);

    expect(errorText()).toContain('nope');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('exits 1 on a bare name, naming this command', async () => {
    expect(await health('bot')).toBe(1);

    expect(errorText()).toContain('"workspace health" needs to resolve the workspace document');
    expect(errorText()).toContain('not a bare name');
  });

  it('exits 1 when runs is a file, not a folder', async () => {
    await writeWorkspace(['fine']);
    await fs.mkdir(path.join(rootDir, '.rawbox'));
    await fs.writeFile(path.join(rootDir, '.rawbox', 'runs'), '');

    expect(await health(rootDir)).toBe(1);

    expect(errorText()).toContain('Failed to read workspace health');
  });

  it('exits 1 when the run registry cannot be read', async () => {
    await writeWorkspace(['fine']);
    await fs.mkdir(path.join(rootDir, '.rawbox'));
    // A link to itself: unreadable for every user, root included.
    await fs.symlink('runs', path.join(rootDir, '.rawbox', 'runs'));

    expect(await health(rootDir)).toBe(1);

    expect(errorText()).toContain('Failed to read workspace health');
    expect(logSpy).not.toHaveBeenCalled();
  });
});

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The built binary with piped output, read late or closed early. */
async function runCli(
  args: readonly string[],
  { env = {}, reader = 'now' }: { env?: NodeJS.ProcessEnv; reader?: 'now' | 'late' | 'closes' } = {},
): Promise<CliResult> {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd: rootDir,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const read = (): void => {
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  };
  if (reader === 'closes') {
    child.stdout.destroy();
  } else if (reader === 'late') {
    // Long enough for the command to fill the pipe before anyone reads it.
    // Only for output larger than the pipe: Node discards an exited child's unread output.
    setTimeout(read, 1_500);
  } else {
    read();
  }
  return { code: await closed, stdout, stderr };
}

describe('workspace health — the built binary', () => {
  it('exits 0, 3, 2 and 1 for healthy, unknown, unhealthy and failed', async () => {
    await writeWorkspace(['bot-a']);
    await writeRun('bot-a');
    expect((await runCli(['workspace', 'health'])).code).toBe(0);

    await writeRun('bot-a', { status: RUN_STATUS.INTERRUPTED });
    expect((await runCli(['workspace', 'health', '.'])).code).toBe(3);

    await writeRun('bot-a', failed('no funds'));
    expect((await runCli(['workspace', 'health', 'workspace.yaml'])).code).toBe(2);

    const bad = await runCli(['workspace', 'health', './nope/x.yaml', '--output', 'json']);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toContain('nope');
  }, 30_000);

  it('writes all of a large piped JSON before exiting with the verdict code', async () => {
    await writeWorkspace(['bad']);
    await writeRun('bad', failed('x'.repeat(1_000_000)));

    const { code, stdout, stderr } = await runCli(['workspace', 'health', '.', '--output', 'json'], {
      reader: 'late',
    });

    expect(stderr).toBe('');
    expect(JSON.parse(stdout).workflowList[0].latestRun.error).toHaveLength(1_000_000);
    expect(code).toBe(2);
  }, 30_000);

  it.each([
    [2, RUN_STATUS.ERROR],
    // A zero code ends without `process.exit`: a pipe error would surface here.
    [0, RUN_STATUS.OK],
  ])('exits %i and stays quiet when the pipe is closed', async (expected, status) => {
    await writeWorkspace(['bot-a']);
    await writeRun('bot-a', { status, error: { message: 'x'.repeat(1_000_000) } });

    const { code, stderr } = await runCli(['workspace', 'health', '.', '--output', 'json'], {
      reader: 'closes',
    });

    expect({ code, stderr }).toEqual({ code: expected, stderr: '' });
  }, 30_000);

  it('drops colour under NO_COLOR and keeps the verdict words', async () => {
    await writeWorkspace(['bot-a']);
    await writeRun('bot-a');

    const coloured = await runCli(['workspace', 'health'], { env: { FORCE_COLOR: '1', NO_COLOR: '' } });
    const plain = await runCli(['workspace', 'health'], { env: { FORCE_COLOR: '1', NO_COLOR: '1' } });

    expect(coloured.stdout).toContain('\x1b[');
    expect(plain.stdout).not.toContain('\x1b[');
    expect(plain.stdout).toContain('healthy    bot-a');
  }, 30_000);

  it('states the exit codes in --help', async () => {
    const { stdout } = await runCli(['workspace', 'health', '--help']);

    expect(stdout.replace(/\s+/g, ' ')).toContain(
      'Exit code: 0 healthy, 2 unhealthy, 3 unknown, 1 the command itself failed',
    );
  }, 30_000);
});
