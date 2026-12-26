import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const CLI_ENTRY = path.join(repoRoot, 'packages', 'rawbox-cli', 'dist', 'index.js');
const PLUGIN_DIR = path.join(repoRoot, 'packages', 'rawbox-plugin-default');

const tempDir = path.join(__dirname, 'temp-multi-process-template');
const workspaceName = 'mp-live';
const workspaceDir = path.join(tempDir, workspaceName);
const workspaceFile = path.join(workspaceDir, 'workspace.yaml');
const producerFile = path.join(workspaceDir, 'workflows', 'producer.workflow.yaml');
const guardFile = path.join(workspaceDir, 'workflows', 'guard.workflow.yaml');

interface CliResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const activeChildren = new Set<ChildProcess>();

function spawnCli(args: readonly string[], cwd: string): ChildProcess {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeChildren.add(child);
  child.once('exit', () => activeChildren.delete(child));
  return child;
}

async function runCli(args: readonly string[], cwd: string): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawnCli(args, cwd);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Timed out waiting for pid ${child.pid} to exit`));
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil<T>(
  fn: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 15_000,
  intervalMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) {
      return value;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

interface RunRegistryEntry {
  run_id: string;
  workflow: string;
  status: string;
  displayStatus: string;
  pid: number;
}

async function listRuns(): Promise<RunRegistryEntry[]> {
  const res = await runCli(['runs', 'list', workspaceFile, '--output', 'json'], workspaceDir);
  if (res.code !== 0) {
    throw new Error(`runs list failed (${res.code}): ${res.stderr}`);
  }
  return JSON.parse(res.stdout) as RunRegistryEntry[];
}

interface StoreGetEntry {
  value?: unknown;
}

async function readStoreValue(workflow: string, key: string): Promise<StoreGetEntry | undefined> {
  const res = await runCli(
    ['store', 'get', workspaceFile, workflow, key, '--output', 'json'],
    workspaceDir,
  );
  if (res.code !== 0) {
    return undefined;
  }
  const entries = JSON.parse(res.stdout) as StoreGetEntry[];
  return entries[0];
}

describe('multi-process workspace template — live run & observability', () => {
  beforeAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    await fs.mkdir(tempDir, { recursive: true });

    const createRes = await runCli(
      ['workspace', 'create', '--name', workspaceName, '--template', 'multi-process', '--no-skills'],
      tempDir,
    );
    expect(createRes.code, createRes.stderr || createRes.stdout).toBe(0);

    // Point the local copy at the monorepo package so the test needs no registry access.
    for (const file of [producerFile, guardFile]) {
      const content = await fs.readFile(file, 'utf-8');
      await fs.writeFile(
        file,
        content.replaceAll('specifier: "^0.1.0"', `specifier: "file:${PLUGIN_DIR}"`),
        'utf-8',
      );
    }

    const setupRes = await runCli(['workspace', 'setup', workspaceFile], workspaceDir);
    expect(setupRes.code, setupRes.stderr || setupRes.stdout).toBe(0);
  }, 60_000);

  afterAll(async () => {
    for (const child of activeChildren) {
      child.kill('SIGKILL');
    }
    await Promise.allSettled([...activeChildren].map((child) => waitForExit(child, 5_000)));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('runs producer + guard, reports healthy, traces cross-workflow inputs, detects SIGKILL, and resumes', async () => {
    const producer = spawnCli(['run', producerFile, '--output', 'quiet'], workspaceDir);
    let guard: ChildProcess | undefined;
    let resumed: ChildProcess | undefined;

    try {
      // Wait for producer to seed and write `reading` before guard starts reading.
      const producerRun = await pollUntil(async () => {
        const runs = await listRuns();
        const live = runs.find((r) => r.workflow === 'producer' && r.status === 'running');
        if (!live) return undefined;
        return (await readStoreValue('producer', 'reading')) !== undefined ? live : undefined;
      }, 'producer running and reading seeded');

      guard = spawnCli(
        ['run', guardFile, '--output', 'quiet', '--seed', 'threshold=2'],
        workspaceDir,
      );

      // Wait until both workflows are healthy and guard has processed a reading.
      const guardRun = await pollUntil(async () => {
        const runs = await listRuns();
        const liveGuard = runs.find((r) => r.workflow === 'guard' && r.status === 'running');
        if (!liveGuard) return undefined;
        const health = await runCli(['workspace', 'health', workspaceFile, '--output', 'json'], workspaceDir);
        if (health.code !== 0) return undefined;
        const alarm = await readStoreValue('guard', 'alarm_active');
        return alarm?.value === true ? liveGuard : undefined;
      }, 'healthy workspace with alarm_active=true');

      // Cross-workflow causal trace: guard:decide -> producer:reading & guard:threshold
      const explain = await runCli(
        ['runs', 'explain', guardRun.run_id, 'decide', '--depth', '2'],
        workspaceDir,
      );
      expect(explain.code, explain.stderr || explain.stdout).toBe(0);
      expect(explain.stdout).toContain('producer:reading');
      expect(explain.stdout).toContain('guard:threshold');
      expect(explain.stdout).toContain('written by producer');

      // SIGKILL producer and confirm crash + unhealthy detection.
      producer.kill('SIGKILL');
      await waitForExit(producer);

      await pollUntil(async () => {
        const runs = await listRuns();
        return runs.find((r) => r.run_id === producerRun.run_id && r.displayStatus === 'crashed');
      }, 'producer reported as crashed');

      const unhealthy = await pollUntil(async () => {
        const health = await runCli(['workspace', 'health', workspaceFile], workspaceDir);
        return health.code === 2 ? health : undefined;
      }, 'workspace health exits 2 after producer crash', 10_000);
      expect(unhealthy.stdout).toContain('UNHEALTHY');

      // Resume producer from its checkpoint and confirm it runs again without error.
      const beforeResume = await readStoreValue('producer', 'reading');
      expect(typeof beforeResume?.value).toBe('number');
      const beforeValue = beforeResume?.value as number;
      expect(beforeValue).toBeGreaterThan(2);

      resumed = spawnCli(
        ['run', producerFile, '--resume', producerRun.run_id, '--output', 'quiet'],
        workspaceDir,
      );

      await pollUntil(async () => {
        const after = await readStoreValue('producer', 'reading');
        return typeof after?.value === 'number' && after.value > beforeValue ? after : undefined;
      }, 'resumed producer continues incrementing reading');

      const recoveredHealth = await pollUntil(async () => {
        const health = await runCli(['workspace', 'health', workspaceFile], workspaceDir);
        return health.code === 0 ? health : undefined;
      }, 'workspace health returns 0 after resume');
      expect(recoveredHealth.stdout).toContain('HEALTHY');
    } finally {
      for (const proc of [guard, resumed, producer]) {
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          proc.kill('SIGTERM');
        }
      }
      await Promise.allSettled(
        [guard, resumed, producer]
          .filter((p): p is ChildProcess => p !== undefined)
          .map((p) => waitForExit(p, 5_000)),
      );
    }
  }, 60_000);
});
