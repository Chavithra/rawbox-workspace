import { describe, it, expect } from 'vitest';

import { classifyDisplayStatus } from '../../src/observe/classify.js';
import {
  DISPLAY_STATUS,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  type RunRegistryEntry,
} from '../../src/observe/types.js';
import { START_TIME_TOLERANCE_MS, type ProcessProbe } from '../../src/utils/pid-probe.js';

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

// ---------------------------------------------------------------------------
// Crash detection (`classifyDisplayStatus`) — dead pid and pid-reuse
// simulations, via an injected fake probe rather than a real process.
// ---------------------------------------------------------------------------

describe('run registry — crash detection', () => {
  it('reports "crashed" for a non-terminal entry whose pid is dead', () => {
    const entry = baseEntry('run-dead-pid');
    const runningEntry: RunRegistryEntry = { ...entry, status: RUN_STATUS.RUNNING };

    const deadProbe = (): ProcessProbe => ({ alive: false });

    expect(classifyDisplayStatus(runningEntry, deadProbe)).toBe(DISPLAY_STATUS.CRASHED);
  });

  it('reports "crashed" for a recycled pid — same number, alive, wrong start time', () => {
    const entry = baseEntry('run-recycled-pid');
    const runningEntry: RunRegistryEntry = {
      ...entry,
      status: RUN_STATUS.RUNNING,
      pid_started_at: 1_700_000_000_000,
    };

    // Alive, but a *different* process now holds this pid: its start time is
    // far outside the tolerance window.
    const recycledProbe = (): ProcessProbe => ({
      alive: true,
      startedAtMs: 1_700_000_000_000 + START_TIME_TOLERANCE_MS * 100,
    });

    expect(classifyDisplayStatus(runningEntry, recycledProbe)).toBe(DISPLAY_STATUS.CRASHED);
  });

  it('reports the true status when the pid is alive and its start time matches within tolerance', () => {
    const entry = baseEntry('run-alive');
    const runningEntry: RunRegistryEntry = {
      ...entry,
      status: RUN_STATUS.RUNNING,
      pid_started_at: 1_700_000_000_000,
    };

    const matchingProbe = (): ProcessProbe => ({
      alive: true,
      startedAtMs: 1_700_000_000_000 + 500, // well within START_TIME_TOLERANCE_MS
    });

    expect(classifyDisplayStatus(runningEntry, matchingProbe)).toBe(RUN_STATUS.RUNNING);
  });

  it('reports "bootstrapping" as-is when its pid is alive and matches', () => {
    const entry = baseEntry('run-still-bootstrapping');
    const matchingProbe = (): ProcessProbe => ({
      alive: true,
      startedAtMs: entry.pid_started_at,
    });

    expect(classifyDisplayStatus(entry, matchingProbe)).toBe(RUN_STATUS.BOOTSTRAPPING);
  });

  it('never probes a terminal status — "ok"/"error"/"interrupted"/"bootstrap-failed" are trusted as-is', () => {
    const deadProbe = (): ProcessProbe => ({ alive: false });

    for (const status of [
      RUN_STATUS.OK,
      RUN_STATUS.ERROR,
      RUN_STATUS.INTERRUPTED,
      RUN_STATUS.BOOTSTRAP_FAILED,
    ] as const) {
      const entry: RunRegistryEntry = { ...baseEntry(`run-${status}`), status };
      expect(classifyDisplayStatus(entry, deadProbe)).toBe(status);
    }
  });

  it('a terminal "interrupted" entry is never reclassified "crashed", even with its pid long gone', () => {
    // The whole point of the distinction (OBSERVABILITY.md, "Lifecycle and crash detection"): a
    // SIGTERMed run wrote its `run.end` and its terminal status — its process
    // being gone is expected, not a crash. SIGKILL, which writes nothing,
    // still leaves a non-terminal entry and still classifies `crashed`.
    const entry: RunRegistryEntry = {
      ...baseEntry('run-interrupted-dead-pid'),
      status: RUN_STATUS.INTERRUPTED,
      ended_at: '2026-08-09T00:00:02.000Z',
      duration_ms: 1000,
      steps_total: 2,
      steps_failed: 0,
    };
    const deadProbe = (): ProcessProbe => ({ alive: false });

    expect(classifyDisplayStatus(entry, deadProbe)).toBe(DISPLAY_STATUS.INTERRUPTED);
    expect(classifyDisplayStatus(entry, deadProbe)).not.toBe(DISPLAY_STATUS.CRASHED);
  });
});
