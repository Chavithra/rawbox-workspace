import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acquireFileLock,
  releaseFileLock,
  waitForFileLockRelease,
  withFileLock,
  type AcquireFileLockResult,
  type FileLockPayload,
  type StaleLockRecovery,
} from '../../src/utils/file-lock.js';
import * as pidProbe from '../../src/utils/pid-probe.js';
import type { ProbeFn } from '../../src/utils/pid-probe.js';

let directory: string;
let lockPath: string;

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-file-lock-'));
  lockPath = path.join(directory, 'nested', 'x.lock');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

const OTHER_STARTED_AT = 1_700_000_000_000;

function payloadOf(pid: number, startedAt = OTHER_STARTED_AT): FileLockPayload {
  return { pid, pid_started_at: startedAt, created_at: new Date(startedAt).toISOString() };
}

async function writeLock(payload: FileLockPayload | string): Promise<string> {
  const raw = typeof payload === 'string' ? payload : `${JSON.stringify(payload, null, 2)}\n`;
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  await fs.writeFile(lockPath, raw);
  return raw;
}

async function readLock(): Promise<FileLockPayload> {
  return JSON.parse(await fs.readFile(lockPath, 'utf-8')) as FileLockPayload;
}

const aliveProbe: ProbeFn = (pid) => ({ alive: pid > 0, startedAtMs: OTHER_STARTED_AT });
const deadProbe: ProbeFn = () => ({ alive: false });

/** Names of leftover lock sidecar files, which creation/recovery/release must clean up. */
async function sidecarFiles(): Promise<string[]> {
  const entries = await fs.readdir(path.dirname(lockPath)).catch(() => []);
  return entries.filter(
    (name) => name.includes('.recover') || name.includes('.tmp.') || name.includes('.stale.'),
  );
}

async function expectAcquired(result: AcquireFileLockResult): Promise<string> {
  expect(result.status).toBe('acquired');
  if (result.status !== 'acquired') {
    throw new Error(`Expected acquired lock, got ${result.status}`);
  }
  expect(typeof result.token).toBe('string');
  expect(result.token.length).toBeGreaterThan(0);
  expect((await readLock()).token).toBe(result.token);
  return result.token;
}

describe('acquireFileLock', () => {
  it('creates the lock, and its parent directory, recording this process', async () => {
    const token = await expectAcquired(await acquireFileLock(lockPath));

    const payload = await readLock();
    expect(payload.pid).toBe(process.pid);
    expect(typeof payload.pid_started_at).toBe('number');
    expect(new Date(payload.created_at).toISOString()).toBe(payload.created_at);
    expect(payload.token).toBe(token);
    expect(await sidecarFiles()).toEqual([]);
  });

  it('reports a lock held by a live process, with its payload, and leaves it alone', async () => {
    const held = payloadOf(4242);
    const raw = await writeLock(held);

    expect(await acquireFileLock(lockPath, { probe: aliveProbe })).toEqual({
      status: 'held',
      lockPath,
      payload: held,
    });
    expect(await fs.readFile(lockPath, 'utf-8')).toBe(raw);
  });

  it('takes over a lock whose owner is gone, reporting why first', async () => {
    await writeLock(payloadOf(4242));
    const recoveries: StaleLockRecovery[] = [];

    const result = await acquireFileLock(lockPath, {
      probe: deadProbe,
      onStaleRecovery: (info) => recoveries.push(info),
    });

    await expectAcquired(result);
    expect(recoveries).toEqual([
      {
        lockPath,
        payload: payloadOf(4242),
        reason: 'pid 4242 is no longer alive, or a different process now holds that pid',
      },
    ]);
    expect((await readLock()).pid).toBe(process.pid);
    expect(await sidecarFiles()).toEqual([]);
  });

  it('takes over a lock whose pid now belongs to a process that started at another time', async () => {
    await writeLock(payloadOf(4242, OTHER_STARTED_AT));
    const recycled: ProbeFn = () => ({ alive: true, startedAtMs: OTHER_STARTED_AT + 60_000 });

    await expectAcquired(await acquireFileLock(lockPath, { probe: recycled }));
    expect((await readLock()).pid).toBe(process.pid);
  });

  it('trusts the pid alone when the probe could not read a start time', async () => {
    await writeLock(payloadOf(4242));
    const noStartTime: ProbeFn = () => ({ alive: true });

    expect((await acquireFileLock(lockPath, { probe: noStartTime })).status).toBe('held');
  });

  it('leaves a corrupt lock alone while it is young enough to be a write in progress', async () => {
    const raw = await writeLock('{"pid": 12');

    expect(await acquireFileLock(lockPath, { probe: deadProbe })).toEqual({
      status: 'held',
      lockPath,
      payload: undefined,
    });
    expect(await fs.readFile(lockPath, 'utf-8')).toBe(raw);
  });

  it.each([
    ['unparseable JSON', '{"pid": 12'],
    ['a payload without a numeric pid', '{"pid": "x", "pid_started_at": 1}'],
    ['a payload with a non-numeric pid_started_at', '{"pid": 4242, "pid_started_at": "bad"}'],
    ['a payload with a non-string token', '{"pid": 4242, "token": 123}'],
    ['JSON null', 'null'],
  ])('takes over %s once it is older than corruptStaleAfterMs', async (_name, content) => {
    await writeLock(content);
    const old = new Date(Date.now() - 120_000);
    await fs.utimes(lockPath, old, old);
    const recoveries: StaleLockRecovery[] = [];

    const result = await acquireFileLock(lockPath, {
      probe: aliveProbe,
      corruptStaleAfterMs: 60_000,
      onStaleRecovery: (info) => recoveries.push(info),
    });

    await expectAcquired(result);
    expect(recoveries).toEqual([
      {
        lockPath,
        payload: undefined,
        reason: 'its contents were unreadable/corrupt and it is older than 60000ms',
      },
    ]);
  });

  it('falls back to the file mtime for a payload without created_at', async () => {
    await writeLock(`{"pid": 4242, "pid_started_at": ${OTHER_STARTED_AT}}`);

    const result = await acquireFileLock(lockPath, { probe: aliveProbe });

    expect(result).toMatchObject({
      status: 'held',
      payload: { pid: 4242, pid_started_at: OTHER_STARTED_AT, created_at: expect.any(String) },
    });
  });

  it('omits pid_started_at when process start time is indeterminate and does not treat it as stale', async () => {
    vi.spyOn(pidProbe, 'getProcessStartedAtMs').mockReturnValue(undefined);

    await expectAcquired(await acquireFileLock(lockPath));
    const onDisk = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as Record<string, unknown>;
    expect('pid_started_at' in onDisk).toBe(false);

    await releaseFileLock(lockPath);
    const withoutStart: FileLockPayload = {
      pid: 4242,
      created_at: new Date(OTHER_STARTED_AT).toISOString(),
      token: 'no-start-token',
    };
    await writeLock(withoutStart);
    const differentStart: ProbeFn = () => ({ alive: true, startedAtMs: OTHER_STARTED_AT + 999_999 });

    expect(await acquireFileLock(lockPath, { probe: differentStart })).toEqual({
      status: 'held',
      lockPath,
      payload: withoutStart,
    });
  });

  it('falls back to exclusive write when hard links are unsupported', async () => {
    vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('nope'), { code: 'ENOTSUP' }));

    await expectAcquired(await acquireFileLock(lockPath));
    expect((await readLock()).pid).toBe(process.pid);
    expect(await sidecarFiles()).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)(
    'rethrows a failure that is not "already exists"',
    async () => {
      await fs.mkdir(path.dirname(lockPath), { recursive: true });
      await fs.chmod(path.dirname(lockPath), 0o500);
      try {
        await expect(acquireFileLock(lockPath)).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await fs.chmod(path.dirname(lockPath), 0o700);
      }
    },
  );
});

describe('acquireFileLock concurrency and ownership safety', () => {
  it('does not remove a live lock that replaced a dead lock between judging stale and recovery', async () => {
    await writeLock(payloadOf(4242));
    const fresh: FileLockPayload = {
      ...payloadOf(7777, OTHER_STARTED_AT + 1000),
      token: 'fresh-owner-token',
    };
    const freshStartedAt = fresh.pid_started_at;
    const probe: ProbeFn = (pid) =>
      pid === 7777
        ? freshStartedAt === undefined
          ? { alive: true }
          : { alive: true, startedAtMs: freshStartedAt }
        : { alive: false };

    const result = await acquireFileLock(lockPath, {
      probe,
      onStaleRecovery: () => {
        // Simulate another process recovering and replacing the lock before removal runs.
        fsSync.writeFileSync(lockPath, `${JSON.stringify(fresh, null, 2)}\n`);
      },
    });

    expect(result).toEqual({ status: 'held', lockPath, payload: fresh });
    expect(await readLock()).toEqual(fresh);
    expect(await sidecarFiles()).toEqual([]);
  });

  it('grants exactly one winner when multiple callers concurrently recover the same dead lock', async () => {
    await writeLock(payloadOf(4242));
    const selfStartedAt = pidProbe.getProcessStartedAtMs(process.pid);
    const probe: ProbeFn = (pid) =>
      pid === process.pid
        ? selfStartedAt === undefined
          ? { alive: true }
          : { alive: true, startedAtMs: selfStartedAt }
        : { alive: false };

    const results = await Promise.all(
      Array.from({ length: 12 }, () => acquireFileLock(lockPath, { probe })),
    );

    const acquired = results.filter(
      (r): r is Extract<AcquireFileLockResult, { status: 'acquired' }> => r.status === 'acquired',
    );
    const held = results.filter((r) => r.status === 'held');
    expect(acquired).toHaveLength(1);
    expect(held).toHaveLength(11);
    expect((await readLock()).token).toBe(acquired[0]?.token);
    expect(await sidecarFiles()).toEqual([]);
  });

  it('recovers from an aged leftover .recover guard during stale recovery and token-verified release', async () => {
    await writeLock(payloadOf(4242));
    const guardPath = `${lockPath}.recover`;
    const aged = new Date(Date.now() - 20_000);
    await fs.writeFile(guardPath, '99999');
    await fs.utimes(guardPath, aged, aged);

    const token = await expectAcquired(await acquireFileLock(lockPath, { probe: deadProbe }));
    expect(await sidecarFiles()).toEqual([]);

    await fs.writeFile(guardPath, '99999');
    await fs.utimes(guardPath, aged, aged);

    await releaseFileLock(lockPath, token);
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await sidecarFiles()).toEqual([]);
  });

  it('retries when the lock disappears between the failed create and the read', async () => {
    await writeLock(payloadOf(4242));
    const originalStat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementationOnce(async (file) => {
      await fs.rm(String(file));
      return originalStat(file);
    });

    await expectAcquired(await acquireFileLock(lockPath, { probe: aliveProbe }));
  });
});

describe('releaseFileLock', () => {
  it('removes the lock, and is not an error when it is already gone', async () => {
    await acquireFileLock(lockPath);

    await releaseFileLock(lockPath);
    await releaseFileLock(lockPath);

    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a successor lock intact when a stalled owner releases with an outdated token', async () => {
    const tokenA = await expectAcquired(await acquireFileLock(lockPath));
    const successor: FileLockPayload = {
      ...payloadOf(7777, OTHER_STARTED_AT + 5_000),
      token: 'token-b',
    };
    await writeLock(successor);

    await releaseFileLock(lockPath, tokenA);
    expect(await readLock()).toEqual(successor);

    await releaseFileLock(lockPath, 'token-b');
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await sidecarFiles()).toEqual([]);
  });

  it('is a no-op when the parent directory has already been removed', async () => {
    const token = await expectAcquired(await acquireFileLock(lockPath));
    await fs.rm(path.dirname(lockPath), { recursive: true, force: true });

    await expect(releaseFileLock(lockPath, token)).resolves.toBeUndefined();
  });
});

describe('waitForFileLockRelease', () => {
  it('returns released at once when there is no lock', async () => {
    expect(await waitForFileLockRelease(lockPath)).toEqual({ status: 'released' });
  });

  it('returns released when the lock goes away while it polls', async () => {
    await writeLock(payloadOf(1));
    setTimeout(() => void fs.rm(lockPath), 20);

    expect(
      await waitForFileLockRelease(lockPath, { maxWaitMs: 10_000, pollIntervalMs: 5 }),
    ).toEqual({ status: 'released' });
  });

  it('times out when the lock stays', async () => {
    await writeLock(payloadOf(1));

    expect(await waitForFileLockRelease(lockPath, { maxWaitMs: 30, pollIntervalMs: 5 })).toEqual({
      status: 'timed-out',
    });
  });
});

describe('withFileLock', () => {
  it('holds the lock for the duration of fn, returns its value, and releases after', async () => {
    const result = await withFileLock(lockPath, async () => {
      expect((await readLock()).pid).toBe(process.pid);
      return 'value';
    });

    expect(result).toBe('value');
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('releases the lock when fn throws', async () => {
    await expect(
      withFileLock(lockPath, async () => {
        throw new Error('inside');
      }),
    ).rejects.toThrow('inside');

    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('serialises two callers on one lock', async () => {
    const order: string[] = [];
    const options = { pollIntervalMs: 5 };
    let firstHolds!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      firstHolds = resolve;
    });
    const first = withFileLock(
      lockPath,
      async () => {
        order.push('first:start');
        firstHolds();
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push('first:end');
      },
      options,
    );
    // Starts once the first holds the lock, so it must wait for it.
    await firstHeld;
    const second = withFileLock(
      lockPath,
      async () => {
        order.push('second:start');
      },
      options,
    );

    await Promise.all([first, second]);

    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
  });

  it('rejects naming the lock and its holder when the wait times out', async () => {
    await writeLock(payloadOf(process.pid));

    await expect(
      withFileLock(lockPath, async () => 'never', {
        probe: aliveProbe,
        maxWaitMs: 20,
        pollIntervalMs: 5,
      }),
    ).rejects.toThrow(
      `Timed out waiting for the lock at "${lockPath}" (held by pid ${process.pid}) to be released. ` +
        'Remove it manually once you have confirmed nothing is really holding it.',
    );
  });

  it('omits the holder when the lock file has no readable payload', async () => {
    await writeLock('garbage');

    await expect(
      withFileLock(lockPath, async () => 'never', { maxWaitMs: 20, pollIntervalMs: 5 }),
    ).rejects.toThrow(`Timed out waiting for the lock at "${lockPath}" to be released.`);
  });
});
