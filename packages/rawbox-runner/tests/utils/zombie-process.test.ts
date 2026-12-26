import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireFileLock } from '../../src/utils/file-lock.js';
import { getProcessStartedAtMs, probeProcess } from '../../src/utils/pid-probe.js';

// A killed process stays in the process table until its parent reaps it, and in
// a container whose PID 1 never does, that is forever. `kill(pid, 0)` and the
// start time both still answer for it.

let parent: ChildProcess;
let zombiePid: number;
let startedAtMs: number;

/** A process that has exited under a parent (`exec sleep`) that never reaps it. */
beforeEach(async () => {
  parent = spawn('sh', ['-c', 'sleep 60 & echo $!; exec sleep 60'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const [chunk] = (await once(parent.stdout!, 'data')) as [Buffer];
  zombiePid = Number(chunk.toString());
  startedAtMs = getProcessStartedAtMs(zombiePid)!;
  await vi.waitFor(async () => {
    expect(await fs.readFile(`/proc/${parent.pid}/comm`, 'utf-8')).toBe('sleep\n');
  });
  expect(probeProcess(zombiePid).alive).toBe(true);
  process.kill(zombiePid, 'SIGKILL');
  await vi.waitFor(async () => {
    expect(await fs.readFile(`/proc/${zombiePid}/stat`, 'utf-8')).toContain(') Z ');
  });
});

afterEach(() => {
  parent.kill('SIGKILL');
});

describe.runIf(process.platform === 'linux')('a killed process nobody reaped', () => {
  it('is not alive', () => {
    expect(probeProcess(zombiePid)).toEqual({ alive: false });
  });

  it('does not keep the lock it held', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-zombie-'));
    const lockPath = path.join(directory, 'x.lock');
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: zombiePid,
        pid_started_at: startedAtMs,
        created_at: new Date(startedAtMs).toISOString(),
      }),
    );

    const result = await acquireFileLock(lockPath);
    await fs.rm(directory, { recursive: true, force: true });

    expect(result.status).toBe('acquired');
  });
});
