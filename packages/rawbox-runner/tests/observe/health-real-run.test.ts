import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runWorkflowInstance, type RunWorkflowOptions } from '../../src/tool/run-workflow.js';
import { readWorkspaceHealth, type WorkspaceHealth } from '../../src/observe/health.js';
import { registryFilePathFor, runsDirFor } from '../../src/observe/registry-read.js';
import type { RunRegistryEntry } from '../../src/observe/types.js';

// The runner writes the log here, so these fail if its event format drifts from
// what `readWorkspaceHealth` reads. Only the registry entry is written by hand:
// `@rawbox/cli` owns that file.

const PLUGIN = '@rawbox/rawbox-plugin-default';
const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'temp-health-real-run-test');
const RUN_ID = 'run-real';

beforeAll(() => fs.mkdir(rootDir, { recursive: true }));
afterAll(() => fs.rm(rootDir, { recursive: true, force: true }));

function stepOf(operation: string, bindings: object) {
  return { label: operation, plugin: PLUGIN, specifier: '*', operation, ...bindings };
}

/** Runs sleep (writes slept_at), then halt, and reports the health `ageMs` after the run. */
async function runAndCheck(
  name: string,
  ageMs: number,
  { sleptAtMax = 100, ...options }: RunWorkflowOptions & { sleptAtMax?: number } = {},
): Promise<{ isOk: boolean; health: WorkspaceHealth['workflowList'][number]; log: string }> {
  const dir = path.join(rootDir, name);
  await fs.mkdir(runsDirFor(dir), { recursive: true });
  const workspace = { kind: 'Workspace' as const, name, workflowPathList: ['./wf.json'] };
  const strategy = { name: 'lmdb-kv', valueSizeMax: sleptAtMax };
  await fs.writeFile(
    path.join(dir, 'wf.json'),
    JSON.stringify({
      kind: 'Workflow',
      formatVersion: '1.0',
      name: 'wf',
      storage: {
        defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 100 },
        keys: { ms: { seed: 1 }, why: { seed: 'done' }, slept_at: { strategy, maxAgeMs: 60_000 } },
      },
      steps: [
        stepOf('time/sleep', { inputs: { ms: 'ms' }, outputs: { timestamp: 'slept_at' } }),
        stepOf('control-flow/halt', { inputs: { reason: 'why' } }),
      ],
    }),
  );
  const startedAt = new Date().toISOString();
  const logPath = path.join(dir, 'run.ndjson');
  const errorLogPath = path.join(dir, 'run.error.ndjson');
  const result = await runWorkflowInstance(
    { workspace, dir },
    path.join(dir, 'wf.json'),
    logPath,
    errorLogPath,
    { runId: RUN_ID, ...options },
  );
  const entry: RunRegistryEntry = {
    format: 1,
    run_id: RUN_ID,
    workspace: name,
    workflow: 'wf',
    pid: process.pid,
    pid_started_at: 0,
    started_at: startedAt,
    log_path: logPath,
    error_log_path: errorLogPath,
    status: result.isOk() ? 'ok' : 'error',
  };
  await fs.writeFile(registryFilePathFor(dir, RUN_ID), JSON.stringify(entry));

  const nowMs = Date.now() + ageMs;
  const { workflowList } = await readWorkspaceHealth(
    { workspace, workspacePath: path.join(dir, 'workspace.yaml'), targetFolder: dir },
    { now: () => nowMs },
  );
  const log = await fs.readFile(logPath, 'utf-8');
  return { isOk: result.isOk(), health: workflowList[0]!, log };
}

function stepEndTsOf(log: string): string | undefined {
  const eventList = log.trim().split('\n').map((line) => JSON.parse(line));
  return eventList.find(({ event }) => event === 'step.end')?.ts;
}

describe('the health of a workflow the runner really ran', () => {
  it.each(['full', 'summary'] as const)('sees its write with logs.steps: %s', async (logsSteps) => {
    const { isOk, health, log } = await runAndCheck(`fresh-${logsSteps}`, 0, { logsSteps });
    expect(isOk).toBe(true);
    expect(health.verdict).toBe('healthy');
    expect(health.keyList[0]).toMatchObject({ stale: false, lastWriteAt: stepEndTsOf(log) });
  });

  it('is unhealthy once the finished run is too old', async () => {
    const { health } = await runAndCheck('stale', 61_000);
    expect(health.verdict).toBe('unhealthy');
    expect(health.keyList[0]?.lastWriteAt).toBeDefined();
  });

  it('is unknown with logs.steps: off', async () => {
    const { health } = await runAndCheck('off', 0, { logsSteps: 'off' });
    expect(health.verdict).toBe('unknown');
    expect(health.keyList[0]?.missingEvidence).toBe('no-step-events');
  });

  it('does not count a value refused by valueSizeMax, though its step ended ok', async () => {
    const { isOk, health, log } = await runAndCheck('oversized', 0, { sleptAtMax: 2 });
    expect(isOk).toBe(false);
    expect(log).toMatch(/"event":"step.end".*"outcome":"ok"/);
    expect(health.verdict).toBe('unhealthy');
    expect(health.keyList[0]).not.toHaveProperty('lastWriteAt');
  });
});
