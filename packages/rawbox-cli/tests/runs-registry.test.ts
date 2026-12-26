import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BOOTSTRAP_STAGE, OUTCOME, RUN_EVENT, type RunEvent } from '@rawbox/runner';

import { createRunRegistrySink } from '../src/runs/registry-sink.js';
import { writeRegistryEntrySync } from '../src/runs/registry-io.js';
import {
  readRegistryEntry,
  runsDirFor,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  isTerminalStatus,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';
import { findRunRegistryFile } from '../src/runs/scan.js';

// ---------------------------------------------------------------------------
// Registry lifecycle — `createRunRegistrySink` following the event stream
// (OBSERVABILITY.md, "Lifecycle and crash detection").
//
// Unit-level rather than a full `runWorkflowCommand` run: the sink's own
// transition logic is what has to get every terminal status right, and
// feeding it a synthetic event sequence exercises that precisely and fast,
// without spinning up a real plugin/workflow per scenario. `runs-lifecycle.
// test.ts` covers the same lifecycle end-to-end through the real CLI wiring.
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-runs-registry-test');

function baseEntry(runId: string): RunRegistryEntry {
  return {
    format: RUN_REGISTRY_FORMAT,
    run_id: runId,
    workspace: 'ws',
    workflow: 'wf',
    pid: 12345,
    pid_started_at: 1_700_000_000_000,
    started_at: '2026-08-09T00:00:00.000Z',
    log_path: '/tmp/does-not-matter.ndjson',
    error_log_path: '/tmp/does-not-matter.error.ndjson',
    status: RUN_STATUS.BOOTSTRAPPING,
  };
}

function runStart(runId: string): RunEvent {
  return {
    ts: '2026-08-09T00:00:01.000Z',
    run_id: runId,
    workspace: 'ws',
    workflow: 'wf',
    event: RUN_EVENT.RUN_START,
    format: 1,
  };
}

function runEnd(runId: string, outcome: (typeof OUTCOME)[keyof typeof OUTCOME]): RunEvent {
  return {
    ts: '2026-08-09T00:00:02.000Z',
    run_id: runId,
    workspace: 'ws',
    workflow: 'wf',
    event: RUN_EVENT.RUN_END,
    outcome,
    duration_ms: 1000,
    steps_total: 2,
    steps_failed: outcome === OUTCOME.ERROR ? 1 : 0,
    ...(outcome === OUTCOME.ERROR ? { error: { message: 'step failed' } } : {}),
  };
}

function bootstrapError(runId: string): RunEvent {
  return {
    ts: '2026-08-09T00:00:01.500Z',
    run_id: runId,
    workspace: 'ws',
    workflow: 'wf',
    event: RUN_EVENT.BOOTSTRAP_ERROR,
    stage: BOOTSTRAP_STAGE.RESOLVE,
    message: 'plugin not found',
    severity: 'error',
  };
}

beforeEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('run registry — lifecycle transitions', () => {
  it('a successful run ends "ok", with duration and step counts recorded', async () => {
    const runId = 'run-ok-1';
    const filePath = path.join(rootDir, `${runId}.json`);
    writeRegistryEntrySync(filePath, baseEntry(runId));

    const sink = createRunRegistrySink(filePath);
    sink.emit(runStart(runId));

    // Between `run.start` and `run.end`, the entry is `running` — this is
    // what makes a crash mid-run distinguishable from one in bootstrap.
    const mid = await readRegistryEntry(filePath);
    expect(mid?.status).toBe(RUN_STATUS.RUNNING);

    sink.emit(runEnd(runId, OUTCOME.OK));

    const final = await readRegistryEntry(filePath);
    expect(final?.status).toBe(RUN_STATUS.OK);
    expect(final?.duration_ms).toBe(1000);
    expect(final?.steps_total).toBe(2);
    expect(final?.steps_failed).toBe(0);
    expect(final?.ended_at).toBeDefined();
    expect(final?.error).toBeUndefined();
  });

  it('a failing run ends "error", with the error message recorded', async () => {
    const runId = 'run-error-1';
    const filePath = path.join(rootDir, `${runId}.json`);
    writeRegistryEntrySync(filePath, baseEntry(runId));

    const sink = createRunRegistrySink(filePath);
    sink.emit(runStart(runId));
    sink.emit(runEnd(runId, OUTCOME.ERROR));

    const final = await readRegistryEntry(filePath);
    expect(final?.status).toBe(RUN_STATUS.ERROR);
    expect(final?.error?.message).toBe('step failed');
    expect(final?.steps_failed).toBe(1);
  });

  it('an interrupted run ends "interrupted" — terminal, with duration and step counts but no error', async () => {
    // A graceful operator stop (SIGTERM/SIGINT): the run still wrote its
    // `run.end`, with `outcome: "interrupted"` (OBSERVABILITY.md,
    // "Event kinds" and "Lifecycle and crash detection"). The registry records it as its own terminal status —
    // ended_at/duration/steps exactly as for ok/error, never an `error`
    // field, because an operator stop is intent, not a failure.
    const runId = 'run-interrupted-1';
    const filePath = path.join(rootDir, `${runId}.json`);
    writeRegistryEntrySync(filePath, baseEntry(runId));

    const sink = createRunRegistrySink(filePath);
    sink.emit(runStart(runId));
    sink.emit(runEnd(runId, OUTCOME.INTERRUPTED));

    const final = await readRegistryEntry(filePath);
    expect(final?.status).toBe(RUN_STATUS.INTERRUPTED);
    expect(final?.ended_at).toBeDefined();
    expect(final?.duration_ms).toBe(1000);
    expect(final?.steps_total).toBe(2);
    expect(final?.steps_failed).toBe(0);
    expect(final?.error).toBeUndefined();

    expect(isTerminalStatus(RUN_STATUS.INTERRUPTED)).toBe(true);
  });

  it('a bootstrap failure ends "bootstrap-failed" even when a `run.end` follows it', async () => {
    // The `lock`/`resolve`/`seed-validation`/`store`/`seed` preflight stages fail
    // *after* `run.start` has already fired, so `RunEventProducer.end` still
    // emits a `run.end` with `outcome: "error"` right behind the
    // `bootstrap.error` (see `event-types.ts`'s `BOOTSTRAP_STAGE` and
    // `producer.ts`'s `end()`). The registry must keep the more specific
    // `bootstrap-failed` status, not let that `run.end` overwrite it with
    // plain `error`.
    const runId = 'run-bootstrap-failed-1';
    const filePath = path.join(rootDir, `${runId}.json`);
    writeRegistryEntrySync(filePath, baseEntry(runId));

    const sink = createRunRegistrySink(filePath);
    sink.emit(runStart(runId));
    sink.emit(bootstrapError(runId));

    const afterBootstrapError = await readRegistryEntry(filePath);
    expect(afterBootstrapError?.status).toBe(RUN_STATUS.BOOTSTRAP_FAILED);

    sink.emit(runEnd(runId, OUTCOME.ERROR));

    const final = await readRegistryEntry(filePath);
    expect(final?.status).toBe(RUN_STATUS.BOOTSTRAP_FAILED);
    expect(final?.error?.message).toBe('plugin not found');
  });

  it('a bootstrap failure with no `run.start` at all (pre-identity) still ends "bootstrap-failed"', async () => {
    const runId = 'run-bootstrap-failed-early';
    const filePath = path.join(rootDir, `${runId}.json`);
    writeRegistryEntrySync(filePath, baseEntry(runId));

    const sink = createRunRegistrySink(filePath);
    sink.emit(bootstrapError(runId));

    const final = await readRegistryEntry(filePath);
    expect(final?.status).toBe(RUN_STATUS.BOOTSTRAP_FAILED);
  });
});

describe('run registry — entries read from disk are untrusted', () => {
  it('finds no registry file for a run id that is not a plain file name', async () => {
    const runsDir = runsDirFor(path.join(rootDir, '.rawbox'));
    await fs.mkdir(runsDir, { recursive: true });
    await fs.writeFile(path.join(rootDir, '.rawbox', 'outside.json'), '{}');

    expect(await findRunRegistryFile('../outside', rootDir)).toBeUndefined();
  });

  it('leaves no temporary file behind after a lifecycle update', async () => {
    const runsDir = runsDirFor(rootDir);
    const filePath = path.join(runsDir, 'run-atomic.json');
    writeRegistryEntrySync(filePath, baseEntry('run-atomic'));
    createRunRegistrySink(filePath).emit(runStart('run-atomic'));

    expect(await fs.readdir(runsDir)).toEqual(['run-atomic.json']);
    expect((await readRegistryEntry(filePath))?.status).toBe(RUN_STATUS.RUNNING);
  });
});
