import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';

import type { WorkspaceStatusSnapshot } from '../src/workspace/status.js';

// The snapshot builder is replaced by a canned one so every shape of the text
// panel and the watch loop can be driven without staging runs on disk.
const snapshotHolder = vi.hoisted(() => ({ next: undefined as unknown, error: undefined as unknown }));
vi.mock('../src/workspace/status.js', () => ({
  buildWorkspaceStatusSnapshot: vi.fn(async () => {
    if (snapshotHolder.error !== undefined) {
      throw snapshotHolder.error;
    }
    return snapshotHolder.next;
  }),
}));

import { workspaceStatusCommand } from '../src/commands/workspace/status.js';
import { buildWorkspaceStatusSnapshot } from '../src/workspace/status.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-status-render-test');

let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
  await fs.writeFile(path.join(rootDir, 'workspace.yaml'), 'kind: Workspace\nname: render-ws\nworkflowPathList: []\n', 'utf-8');
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(p.log, 'error').mockImplementation((() => undefined) as never);
  snapshotHolder.error = undefined;
  vi.mocked(buildWorkspaceStatusSnapshot).mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(rootDir, { recursive: true, force: true });
});

function printed(): string {
  // eslint-disable-next-line no-control-regex
  return logSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}

function snapshot(overrides: Partial<WorkspaceStatusSnapshot>): WorkspaceStatusSnapshot {
  return {
    workspace: 'render-ws',
    targetFolder: '/t/.rawbox',
    generatedAt: '2026-01-01T00:00:00.000Z',
    workflowList: [],
    storage: [],
    ...overrides,
  };
}

describe('workspace status — text panel', () => {
  it('renders every workflow row shape: a run, a heartbeat, never run and an invalid document', async () => {
    snapshotHolder.next = snapshot({
      workflowList: [
        {
          workflowPath: 'a.yaml',
          workflowName: 'alpha',
          nameResolved: true,
          latestRun: {
            runId: 'r1',
            startedAt: '2026-01-01T00:00:00.000Z',
            age: '5m',
            displayStatus: 'error',
            pid: 1,
            lastEvent: { event: 'run.end', ts: '2026-01-01T00:00:05.000Z' },
            steps: { ok: 2, failed: 1 },
            lastError: { message: 'it broke' },
          },
        },
        {
          workflowPath: 'b.yaml',
          workflowName: 'beta',
          nameResolved: true,
          latestRun: {
            runId: 'r2',
            startedAt: '2026-01-01T00:00:00.000Z',
            age: '1m',
            displayStatus: 'running',
            pid: 2,
            lastEvent: { event: 'run.heartbeat', ts: '2026-01-01T00:00:05.000Z' },
            heartbeat: { stepLabel: 'slow-step', inFlightMs: 90_000 },
            steps: { ok: 0, failed: 0 },
          },
        },
        { workflowPath: 'c.yaml', workflowName: 'gamma', nameResolved: true },
        { workflowPath: 'd.yaml', workflowName: 'd', nameResolved: false, loadError: 'bad yaml' },
      ],
    });

    const exitCode = await workspaceStatusCommand(rootDir, { cwd: rootDir });

    expect(exitCode).toBe(0);
    // Column padding is renderTable's business: compare cells, not spaces.
    const cellLines = printed().split('\n').map((line) => line.trim().split(/ {2,}/));
    expect(cellLines).toEqual([
      ['Workspace "render-ws" — /t/.rawbox'],
      ['generated 2026-01-01T00:00:00.000Z'],
      [''],
      ['WORKFLOW', 'STATUS', 'AGE', 'LAST EVENT', 'STEPS', 'LAST ERROR'],
      ['alpha', 'error', '5m', 'run.end @2026-01-01T00:00:05.000Z', '2/3', 'it broke'],
      ['beta', 'running', '1m', 'in slow-step for 1m', '0/0', '-'],
      ['gamma', 'never run', '-', '-', '-', '-'],
      ['d', 'invalid document', '-', '-', '-', 'bad yaml'],
      [''],
      ['STORAGE'],
      ['(no keys written yet)'],
    ]);
  });

  it('renders storage tables per workflow, an empty workflow, and warnings', async () => {
    snapshotHolder.next = snapshot({
      storageWarningList: ['backend "pg" unreachable'],
      storage: [
        {
          workflow: 'alpha',
          keyList: [
            { key: 'counter', strategy: 'lmdb-kv', valueSizeBytes: 12 },
            { key: 'jobs', strategy: 'lmdb-fifo', valueSizeBytes: 40, fifo: { depth: 3 } },
          ],
        },
        { workflow: 'beta', keyList: [] },
      ],
    });

    await workspaceStatusCommand(rootDir, { cwd: rootDir });

    const text = printed();
    expect(text).toContain('STORAGE\n  warning: backend "pg" unreachable\n  alpha:\n');
    const cellLines = text.split('\n').slice(text.split('\n').indexOf('  alpha:')).map((line) => line.trim().split(/ {2,}/));
    expect(cellLines).toEqual([
      ['alpha:'],
      ['KEY', 'STRATEGY', 'SIZE (bytes)', 'DEPTH'],
      ['counter', 'lmdb-kv', '12', '-'],
      ['jobs', 'lmdb-fifo', '40', '3'],
      ['beta:'],
      ['(no keys)'],
    ]);
  });

  it('says why storage is unavailable', async () => {
    snapshotHolder.next = snapshot({ storageUnavailable: 'no data directory' });

    await workspaceStatusCommand(rootDir, { cwd: rootDir });

    expect(printed()).toMatch(/STORAGE\n {2}\(no storage state yet: no data directory\)$/);
  });

  it('prints the snapshot itself with --output json', async () => {
    const canned = snapshot({ storageUnavailable: 'none' });
    snapshotHolder.next = canned;

    await workspaceStatusCommand(rootDir, { cwd: rootDir, output: 'json' });

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify(canned, null, 2));
  });
});

describe('workspace status — refusals and watch', () => {
  it('rejects a non-positive --watch interval before resolving anything', async () => {
    const exitCode = await workspaceStatusCommand(rootDir, { cwd: rootDir, watch: true, watchIntervalMs: 0 });

    expect(exitCode).toBe(1);
    expect(p.log.error).toHaveBeenCalledWith(expect.stringContaining('--watch expects an integer >= 1; got 0'));
    expect(buildWorkspaceStatusSnapshot).not.toHaveBeenCalled();
  });

  it('reports a snapshot failure and exits 1', async () => {
    snapshotHolder.error = new Error('registry unreadable');

    const exitCode = await workspaceStatusCommand(rootDir, { cwd: rootDir });

    expect(exitCode).toBe(1);
    expect(p.log.error).toHaveBeenCalledWith(expect.stringContaining('Failed to build workspace status: registry unreadable'));
  });

  it('--watch renders maxPolls times, clearing the screen between renders unless told not to', async () => {
    snapshotHolder.next = snapshot({});
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const exitCode = await workspaceStatusCommand(rootDir, { cwd: rootDir, watch: true, watchIntervalMs: 1, maxPolls: 3 });

    expect(exitCode).toBe(0);
    expect(buildWorkspaceStatusSnapshot).toHaveBeenCalledTimes(3);
    expect(writeSpy.mock.calls.filter(([chunk]) => chunk === '\x1Bc')).toHaveLength(2);

    writeSpy.mockClear();
    await workspaceStatusCommand(rootDir, { cwd: rootDir, watch: true, watchIntervalMs: 1, maxPolls: 2, clearScreen: false });
    expect(writeSpy.mock.calls.filter(([chunk]) => chunk === '\x1Bc')).toHaveLength(0);
  });

  it('--watch stops at the first failing render', async () => {
    snapshotHolder.error = new Error('gone');

    const exitCode = await workspaceStatusCommand(rootDir, { cwd: rootDir, watch: true, watchIntervalMs: 1, maxPolls: 5 });

    expect(exitCode).toBe(1);
    expect(buildWorkspaceStatusSnapshot).toHaveBeenCalledTimes(1);
  });
});
