import fsSync from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileSyncMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFileSync: execFileSyncMock }));

import {
  START_TIME_TOLERANCE_MS,
  getProcessStartedAtMs,
  isProcessAlive,
  probeProcess,
  startTimesMatch,
} from '../../src/utils/pid-probe.js';

/** A pid that is not this process, so `getProcessStartedAtMs` has no uptime fallback for it. */
const OTHER_PID = process.pid + 1;

afterEach(() => {
  vi.restoreAllMocks();
  execFileSyncMock.mockReset();
});

function withoutProc(): void {
  vi.spyOn(fsSync, 'readFileSync').mockImplementation(() => {
    throw Object.assign(new Error('no /proc'), { code: 'ENOENT' });
  });
}

describe('getProcessStartedAtMs without /proc (the ps mechanism)', () => {
  it('derives the start time from ps elapsed seconds', () => {
    withoutProc();
    execFileSyncMock.mockReturnValue('  120\n');
    const before = Date.now();

    const startedAtMs = getProcessStartedAtMs(OTHER_PID);

    expect(execFileSyncMock).toHaveBeenCalledWith(
      'ps',
      ['-o', 'etimes=', '-p', String(OTHER_PID)],
      { encoding: 'utf-8' },
    );
    expect(startedAtMs).toBeGreaterThanOrEqual(before - 120_000);
    expect(startedAtMs).toBeLessThanOrEqual(Date.now() - 120_000);
  });

  it('is undefined when ps prints nothing numeric', () => {
    withoutProc();
    execFileSyncMock.mockReturnValue('\n');

    expect(getProcessStartedAtMs(OTHER_PID)).toBeUndefined();
  });

  it('is undefined when ps fails, as it does for a pid that is gone', () => {
    withoutProc();
    execFileSyncMock.mockImplementation(() => {
      throw new Error('exit 1');
    });

    expect(getProcessStartedAtMs(OTHER_PID)).toBeUndefined();
  });

  it('uses process uptime for this process, never shelling out', () => {
    withoutProc();

    const startedAtMs = getProcessStartedAtMs(process.pid)!;

    expect(Math.abs(startedAtMs - (Date.now() - process.uptime() * 1000))).toBeLessThan(1000);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});

describe('getProcessStartedAtMs with /proc', () => {
  it('reports this process as started in the past, within its uptime', () => {
    const startedAtMs = getProcessStartedAtMs(process.pid)!;

    expect(startedAtMs).toBeLessThanOrEqual(Date.now());
    expect(Date.now() - startedAtMs).toBeLessThan(24 * 3600_000);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});

describe('probeProcess and isProcessAlive', () => {
  it('sees this process as alive with a start time', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(probeProcess(process.pid)).toEqual({
      alive: true,
      startedAtMs: expect.any(Number),
    });
  });

  it('reports a pid that does not exist as not alive, with no start time', () => {
    const missing = 2 ** 22 + 12345;

    expect(isProcessAlive(missing)).toBe(false);
    expect(probeProcess(missing)).toEqual({ alive: false });
  });

  it('counts a pid it may not signal (EPERM) as alive', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('nope'), { code: 'EPERM' });
    });

    expect(isProcessAlive(1)).toBe(true);
  });

  it('is alive without a start time when neither mechanism can read one', () => {
    withoutProc();
    execFileSyncMock.mockImplementation(() => {
      throw new Error('no ps');
    });
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(probeProcess(OTHER_PID)).toEqual({ alive: true });
  });
});

describe('startTimesMatch', () => {
  it('matches within the tolerance and not beyond it', () => {
    expect(startTimesMatch(10_000, 10_000 + START_TIME_TOLERANCE_MS)).toBe(true);
    expect(startTimesMatch(10_000, 10_000 - START_TIME_TOLERANCE_MS)).toBe(true);
    expect(startTimesMatch(10_000, 10_000 + START_TIME_TOLERANCE_MS + 1)).toBe(false);
  });

  it('trusts the pid when no start time could be probed', () => {
    expect(startTimesMatch(10_000, undefined)).toBe(true);
  });
});
