import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';

import {
  registryFilePathFor,
  runsDirFor,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';

// Spawns the built CLI and really closes its stdout, as `| head -1` does.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(__dirname, '..', 'dist', 'index.js');
const RUN_ID = 'run-pipe';
let workspaceDir = '';
let logPath = '';

const logLine = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', run_id: RUN_ID, event: 'run.start' })}\n`;

beforeEach(async () => {
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-closed-pipe-'));
  await fs.writeFile(path.join(workspaceDir, 'workspace.yaml'), 'kind: Workspace\nname: pipe\nworkflowPathList: []\n');

  const targetFolder = path.join(workspaceDir, '.rawbox');
  logPath = path.join(targetFolder, 'logs', `${RUN_ID}.ndjson`);
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.writeFile(logPath, logLine);
  const entry: RunRegistryEntry = {
    format: RUN_REGISTRY_FORMAT,
    run_id: RUN_ID,
    workspace: 'pipe',
    workflow: 'wf',
    pid: 999999,
    pid_started_at: 0,
    started_at: new Date().toISOString(),
    log_path: logPath,
    error_log_path: logPath,
    status: RUN_STATUS.OK,
  };
  await fs.mkdir(runsDirFor(targetFolder), { recursive: true });
  await fs.writeFile(registryFilePathFor(targetFolder, RUN_ID), JSON.stringify(entry));
});

afterEach(async () => {
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

/**
 * Runs the CLI, closes the read end at its first output, and waits for it to
 * exit on its own. `produce` keeps new output coming: a follower only learns
 * the pipe is gone when it next writes.
 */
async function runAndClosePipe(
  args: readonly string[],
  produce?: () => void | Promise<void>,
): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd: workspaceDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdout.once('data', () => child.stdout.destroy());

  let producing = Promise.resolve();
  const timer = setInterval(() => {
    producing = producing.then(produce);
  }, 50);
  // A command that never notices is killed, and reports a `null` code.
  const killer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    return { code, stderr };
  } finally {
    clearInterval(timer);
    clearTimeout(killer);
    await producing;
  }
}

const appendLogLine = (): Promise<void> => fs.appendFile(logPath, logLine);

describe('closed stdout pipe', () => {
  it('`runs tail` exits 0 without crashing', async () => {
    // Far more than the pipe buffers, so the write is still pending at close.
    await fs.writeFile(logPath, logLine.repeat(20_000));

    expect(await runAndClosePipe(['runs', 'tail', RUN_ID])).toEqual({ code: 0, stderr: '' });
  }, 20_000);

  it('`runs tail --follow` stops and exits 0', async () => {
    const result = await runAndClosePipe(['runs', 'tail', RUN_ID, '--follow'], appendLogLine);

    expect(result).toEqual({ code: 0, stderr: '' });
  }, 20_000);

  it('`workspace logs --follow` stops and exits 0', async () => {
    const result = await runAndClosePipe(['workspace', 'logs', '.', '--run', RUN_ID, '--follow'], appendLogLine);

    expect(result).toEqual({ code: 0, stderr: '' });
  }, 20_000);

  it('`workspace status --watch` stops and exits 0', async () => {
    expect(await runAndClosePipe(['workspace', 'status', '.', '--watch', '50'])).toEqual({ code: 0, stderr: '' });
  }, 20_000);

  it('`store watch` stops and exits 0', async () => {
    const dataUrl = pathToFileURL(`${path.join(workspaceDir, '.rawbox', 'data')}/`);
    const store = BoxStoreLmdb.create('pipe', dataUrl)._unsafeUnwrap();
    let sequence = 0;
    const put = (): void => {
      sequence += 1;
      store.putSync({
        content: { sequence },
        location: { workspace: 'pipe', workflow: 'wf', key: 'k', strategy: { name: 'lmdb-kv', valueSizeMax: 8192 } },
      });
    };
    put();

    try {
      const result = await runAndClosePipe(['store', 'watch', '.', '--interval', '20'], put);

      expect(result).toEqual({ code: 0, stderr: '' });
    } finally {
      await store.dbiCache.env.close();
    }
  }, 20_000);
});
