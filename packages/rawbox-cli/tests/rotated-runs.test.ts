import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';

import { segmentPathFor, type ProcessProbe } from '@rawbox/runner';
import {
  listRegistryEntries,
  registryFilePathFor,
  runsDirFor,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';

import { runsTailCommand } from '../src/commands/runs/tail.js';
import { workspaceLogsCommand } from '../src/commands/workspace/logs.js';
import { pruneRuns } from '../src/runs/prune.js';

// The commands that read a run's log must see every rotated segment. The readers
// themselves are tested in `@rawbox/runner`'s `tests/observe/log-segments.test.ts`.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-rotated-runs-test');

let exitCode: number | undefined;

beforeEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  exitCode = undefined;
  vi.spyOn(p.log, 'error').mockImplementation((() => undefined) as never);
  vi.spyOn(p.log, 'info').mockImplementation((() => undefined) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(rootDir, { recursive: true, force: true });
});

/** One NDJSON event line, with the `ts`/`run_id` envelope every reader keys on. */
function line(runId: string, ts: string, rest: Record<string, unknown> = { event: 'log' }): string {
  return JSON.stringify({ ts, run_id: runId, ...rest });
}

/** Writes one segment of `logPath` — segment 0 is `logPath` itself. */
async function writeSegment(logPath: string, segment: number, lineList: string[]): Promise<string> {
  const segmentPath = segmentPathFor(logPath, segment);
  await fs.writeFile(segmentPath, lineList.map((text) => `${text}\n`).join(''), 'utf-8');
  return segmentPath;
}

/**
 * `n` events with a strictly increasing `ts` and a `seq` counter, so a test can
 * assert on order and on "read exactly once" at the same time.
 */
function eventLineList(runId: string, fromSeq: number, count: number): string[] {
  const lineList: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const seq = fromSeq + index;
    lineList.push(
      line(runId, `2026-03-01T00:00:${String(seq).padStart(2, '0')}.000Z`, { event: 'log', seq }),
    );
  }
  return lineList;
}

// ---------------------------------------------------------------------------
// `workspace logs -f`, end to end
// ---------------------------------------------------------------------------

/** A registry entry plus its log directory, under `<root>/<name>/.rawbox`. */
async function makeWorkspace(name: string): Promise<{ workspaceDir: string; targetFolder: string }> {
  const workspaceDir = path.join(rootDir, name);
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(
    path.join(workspaceDir, 'workspace.yaml'),
    `kind: Workspace\nname: ${name}\nworkflowPathList: []\n`,
    'utf-8',
  );
  return { workspaceDir, targetFolder: path.join(workspaceDir, '.rawbox') };
}

async function registerRun(
  targetFolder: string,
  runId: string,
  overrides: Partial<RunRegistryEntry> = {},
): Promise<string> {
  const logPath = path.join(targetFolder, 'logs', 'wf', `${runId}.ndjson`);
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.mkdir(runsDirFor(targetFolder), { recursive: true });
  const entry: RunRegistryEntry = {
    format: RUN_REGISTRY_FORMAT,
    run_id: runId,
    workspace: 'ws',
    workflow: 'wf',
    pid: 999999,
    pid_started_at: 0,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    log_path: logPath,
    error_log_path: path.join(path.dirname(logPath), `${runId}.error.ndjson`),
    status: RUN_STATUS.OK,
    ...overrides,
  };
  await fs.writeFile(registryFilePathFor(targetFolder, runId), JSON.stringify(entry), 'utf-8');
  return logPath;
}

describe('workspace logs — rotated runs', () => {
  it('prints every segment of a rotated run in chronological order', async () => {
    const workspace = await makeWorkspace('logs-rotated');
    const logPath = await registerRun(workspace.targetFolder, 'run-rot');
    await writeSegment(logPath, 0, eventLineList('run-rot', 0, 2));
    await writeSegment(logPath, 1, eventLineList('run-rot', 2, 2));
    await writeSegment(logPath, 2, eventLineList('run-rot', 4, 2));

    const writes: string[] = [];
    exitCode = await workspaceLogsCommand(workspace.workspaceDir, {
      cwd: rootDir,
      output: 'json',
      runIdList: ['run-rot'],
      write: (text) => writes.push(text),
    });

    expect(exitCode).toBe(0);
    const seqList = writes
      .join('')
      .split('\n')
      .filter((text) => text.length > 0)
      .map((text) => (JSON.parse(text) as { seq: number }).seq);
    expect(seqList).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('-f picks up a segment that appears mid-follow, without repeating or skipping an event', async () => {
    const workspace = await makeWorkspace('logs-follow-rotated');
    const logPath = await registerRun(workspace.targetFolder, 'run-follow', {
      status: RUN_STATUS.RUNNING,
    });
    await writeSegment(logPath, 0, eventLineList('run-follow', 0, 1));

    const alive = (): ProcessProbe => ({ alive: true, startedAtMs: 0 });
    const writes: string[] = [];
    const followPromise = workspaceLogsCommand(workspace.workspaceDir, {
      cwd: rootDir,
      output: 'json',
      follow: true,
      probe: alive,
      pollIntervalMs: 10,
      maxPolls: 8,
      write: (text) => writes.push(text),
    });

    // Append to the live segment…
    await new Promise((resolve) => setTimeout(resolve, 25));
    await fs.appendFile(logPath, `${eventLineList('run-follow', 1, 1).join('\n')}\n`, 'utf-8');
    // …then rotate: segment 0 is sealed, segment 1 takes over.
    await new Promise((resolve) => setTimeout(resolve, 25));
    await writeSegment(logPath, 1, eventLineList('run-follow', 2, 1));

    await followPromise;

    const seqList = writes
      .join('')
      .split('\n')
      .filter((text) => text.length > 0)
      .map((text) => (JSON.parse(text) as { seq: number }).seq);
    expect(seqList).toEqual([0, 1, 2]);
  });
});

// ---------------------------------------------------------------------------
// The other readers of `log_path`
// ---------------------------------------------------------------------------

describe('runs tail — rotated runs', () => {
  it('prints the bytes of every segment, oldest first', async () => {
    const workspace = await makeWorkspace('tail-rotated');
    const logPath = await registerRun(workspace.targetFolder, 'run-tail');
    await writeSegment(logPath, 0, eventLineList('run-tail', 0, 1));
    await writeSegment(logPath, 1, eventLineList('run-tail', 1, 1));
    await writeSegment(logPath, 2, eventLineList('run-tail', 2, 1));

    const writes: string[] = [];
    exitCode = await runsTailCommand('run-tail', { cwd: rootDir, write: (text) => writes.push(text) });

    expect(exitCode).toBe(0);
    const combined = writes.join('');
    expect(combined).toContain('"seq":0');
    expect(combined).toContain('"seq":1');
    expect(combined).toContain('"seq":2');
    expect(combined.indexOf('"seq":0')).toBeLessThan(combined.indexOf('"seq":2'));
  });
});

describe('runs prune — measuring a rotated run', () => {
  it('charges every segment to the maxBytes budget, not just segment 0', async () => {
    // Sized so the two answers differ: measuring only segment 0 leaves the
    // older run comfortably inside the budget, while the true size of the
    // rotated run consumes it entirely.
    const workspace = await makeWorkspace('prune-rotated');
    const nowMs = Date.now();

    const newLogPath = await registerRun(workspace.targetFolder, 'run-new', {
      started_at: new Date(nowMs - 5 * 60_000).toISOString(),
    });
    await fs.writeFile(newLogPath, 'x'.repeat(100), 'utf-8');
    await fs.writeFile(segmentPathFor(newLogPath, 1), 'x'.repeat(5000), 'utf-8');

    const oldLogPath = await registerRun(workspace.targetFolder, 'run-old', {
      started_at: new Date(nowMs - 50 * 60_000).toISOString(),
    });
    await fs.writeFile(oldLogPath, 'x'.repeat(100), 'utf-8');

    const deadProbe = (): ProcessProbe => ({ alive: false });
    await pruneRuns(workspace.targetFolder, { maxBytes: 3000 }, deadProbe);

    const survivorList = (await listRegistryEntries(workspace.targetFolder)).map(
      (entry) => entry.run_id,
    );
    expect(survivorList).toEqual(['run-new']);
  });

  it('still measures an unrotated run exactly as before', async () => {
    const workspace = await makeWorkspace('prune-unrotated');
    const nowMs = Date.now();

    const newLogPath = await registerRun(workspace.targetFolder, 'run-new', {
      started_at: new Date(nowMs - 5 * 60_000).toISOString(),
    });
    await fs.writeFile(newLogPath, 'x'.repeat(100), 'utf-8');
    const oldLogPath = await registerRun(workspace.targetFolder, 'run-old', {
      started_at: new Date(nowMs - 50 * 60_000).toISOString(),
    });
    await fs.writeFile(oldLogPath, 'x'.repeat(100), 'utf-8');

    const deadProbe = (): ProcessProbe => ({ alive: false });
    await pruneRuns(workspace.targetFolder, { maxBytes: 3000 }, deadProbe);

    const survivorList = (await listRegistryEntries(workspace.targetFolder))
      .map((entry) => entry.run_id)
      .sort();
    expect(survivorList).toEqual(['run-new', 'run-old']);
  });
});
