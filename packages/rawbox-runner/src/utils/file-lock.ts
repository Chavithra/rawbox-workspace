/**
 * An exclusive, cross-process file lock.
 *
 * The lock is a file created atomically (written to a private temp file and
 * hard-linked into place, falling back to `wx` where hard links are
 * unsupported) so readers never observe a half-written file and exactly one
 * process wins creation. Its contents name the owner (`pid`, optional
 * `pid_started_at` when determinable, and a per-acquisition random `token`),
 * so a lock left behind by a dead or recycled pid is recognised as stale and
 * recovered under a `.recover` guard without creating a live-lock gap
 * (`pid-probe.ts`), and a stalled owner never deletes a successor's lock.
 *
 * Users: the dependency-env setup lock (`@rawbox/cli`'s `setup-lock.ts`, and
 * `setupWorkspace`'s default `withEnvLock`) and the `rawbox.lock`
 * read-merge-write in `workflow/lock.ts`.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getErrorCode } from './error.js';
import { isPlainObject } from './guards.js';
import { getProcessStartedAtMs, probeProcess, startTimesMatch, type ProbeFn } from './pid-probe.js';

/** Contents of a lock file — enough to identify, and later verify, its owner. */
export interface FileLockPayload {
  pid: number;
  /** Epoch ms when the owning process started, omitted when indeterminate. */
  pid_started_at?: number | undefined;
  created_at: string;
  /** Per-acquisition random token verified on release so a stalled owner never deletes a successor's lock. */
  token?: string | undefined;
}

/** How long a lock file may go unreadable/unparseable before it is treated as stale outright. */
export const DEFAULT_FILE_LOCK_CORRUPT_STALE_MS = 60_000;

/** Total time a loser waits for the winner to finish before giving up. */
export const DEFAULT_FILE_LOCK_MAX_WAIT_MS = 3 * 60_000;

/** How often a loser re-checks whether the lock has been released. */
export const DEFAULT_FILE_LOCK_POLL_INTERVAL_MS = 200;

/** How old a `.recover` guard file may get before another recoverer considers it abandoned. */
const DEFAULT_RECOVERY_GUARD_STALE_MS = 10_000;

/** Short backoff when another process currently holds the `.recover` guard. */
const RECOVERY_RETRY_DELAY_MS = 10;

/** Bounded retry count when acquiring `.recover` during token-verified release. */
const RELEASE_GUARD_MAX_ATTEMPTS = 50;

/** Filesystem errors indicating hard links are unavailable, allowing a `wx` fallback. */
const HARD_LINK_FALLBACK_CODES = new Set(['EPERM', 'ENOTSUP', 'EXDEV']);

/** Reported when a lock is found stale and removed, so a caller can log it. */
export interface StaleLockRecovery {
  lockPath: string;
  payload: FileLockPayload | undefined;
  reason: string;
}

export interface AcquireFileLockOptions {
  /** Injectable so tests can simulate a dead pid or a recycled one without racing a real process. */
  probe?: ProbeFn;
  /** See {@link DEFAULT_FILE_LOCK_CORRUPT_STALE_MS}. */
  corruptStaleAfterMs?: number;
  /** Called every time a stale lock is found and removed, before the retry. */
  onStaleRecovery?: (info: StaleLockRecovery) => void;
}

export type AcquireFileLockResult =
  | { status: 'acquired'; token: string }
  | { status: 'held'; lockPath: string; payload: FileLockPayload | undefined };

export interface WaitForFileLockOptions {
  maxWaitMs?: number;
  pollIntervalMs?: number;
}

export type WaitForFileLockResult = { status: 'released' } | { status: 'timed-out' };

interface LockSnapshot {
  raw: string | undefined;
  payload: FileLockPayload | undefined;
  /** From the file's `mtime`, so a truncated payload still has an age. */
  ageMs: number;
}

function hasValidOptionalFields(record: Record<string, unknown>): boolean {
  const validStart =
    record.pid_started_at === undefined || typeof record.pid_started_at === 'number';
  const validToken = record.token === undefined || typeof record.token === 'string';
  return validStart && validToken;
}

function toPayload(
  record: Record<string, unknown>,
  mtimeMs: number,
): FileLockPayload | undefined {
  if (typeof record.pid !== 'number' || !hasValidOptionalFields(record)) {
    return undefined;
  }
  return {
    pid: record.pid,
    ...(typeof record.pid_started_at === 'number'
      ? { pid_started_at: record.pid_started_at }
      : {}),
    created_at:
      typeof record.created_at === 'string' ? record.created_at : new Date(mtimeMs).toISOString(),
    ...(typeof record.token === 'string' ? { token: record.token } : {}),
  };
}

function parsePayload(raw: string, mtimeMs: number): FileLockPayload | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? toPayload(parsed, mtimeMs) : undefined;
  } catch {
    return undefined;
  }
}

/** The lock as it is on disk right now, or `undefined` when there is none. */
async function snapshotLock(lockPath: string): Promise<LockSnapshot | undefined> {
  let mtimeMs: number;
  let raw: string | undefined;
  try {
    mtimeMs = (await fs.stat(lockPath)).mtimeMs;
    raw = await fs.readFile(lockPath, 'utf-8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  return { raw, payload: parsePayload(raw, mtimeMs), ageMs: Date.now() - mtimeMs };
}

function isOwnerGone(payload: FileLockPayload, probe: ProbeFn): boolean {
  const result = probe(payload.pid);
  if (!result.alive) return true;
  if (payload.pid_started_at === undefined) return false;
  return !startTimesMatch(payload.pid_started_at, result.startedAtMs);
}

function isSnapshotStale(
  snapshot: LockSnapshot,
  probe: ProbeFn,
  corruptStaleAfterMs: number,
): boolean {
  return snapshot.payload !== undefined
    ? isOwnerGone(snapshot.payload, probe)
    : snapshot.ageMs > corruptStaleAfterMs;
}

function describeStaleReason(snapshot: LockSnapshot, corruptStaleAfterMs: number): string {
  return snapshot.payload === undefined
    ? `its contents were unreadable/corrupt and it is older than ${corruptStaleAfterMs}ms`
    : `pid ${snapshot.payload.pid} is no longer alive, or a different process now holds that pid`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryExclusiveWrite(lockPath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(lockPath, content, { flag: 'wx' });
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') return false;
    throw error;
  }
}

async function tryCreateLockFile(
  lockPath: string,
  content: string,
  token: string,
): Promise<boolean> {
  const tmpPath = `${lockPath}.tmp.${process.pid}.${token}`;
  try {
    await fs.writeFile(tmpPath, content);
    await fs.link(tmpPath, lockPath);
    return true;
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'EEXIST') return false;
    if (code !== undefined && HARD_LINK_FALLBACK_CODES.has(code)) {
      return tryExclusiveWrite(lockPath, content);
    }
    throw error;
  } finally {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function clearExpiredGuard(guardPath: string, guardStaleAfterMs: number): Promise<boolean> {
  const stat = await fs.stat(guardPath).catch((error: unknown) => {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (stat === undefined) return true;
  if (Date.now() - stat.mtimeMs <= guardStaleAfterMs) return false;
  await fs.rm(guardPath, { force: true });
  return true;
}

async function tryAcquireRecoveryGuard(
  guardPath: string,
  guardStaleAfterMs: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(guardPath, String(process.pid), { flag: 'wx' });
      return true;
    } catch (error) {
      if (getErrorCode(error) !== 'EEXIST') throw error;
    }
    if (attempt > 0 || !(await clearExpiredGuard(guardPath, guardStaleAfterMs))) {
      return false;
    }
  }
  return false;
}

async function withRecoveryGuard<T>(
  lockPath: string,
  fn: () => Promise<T>,
  guardStaleAfterMs = DEFAULT_RECOVERY_GUARD_STALE_MS,
): Promise<T | undefined> {
  const guardPath = `${lockPath}.recover`;
  if (!(await tryAcquireRecoveryGuard(guardPath, guardStaleAfterMs))) {
    return undefined;
  }
  try {
    return await fn();
  } finally {
    await fs.rm(guardPath, { force: true });
  }
}

/**
 * Removes the lock under the `.recover` guard only if its contents are
 * unchanged and it is still stale — never opening a window where a live lock
 * disappears from disk.
 */
async function removeStaleLockIfUnchanged(
  lockPath: string,
  judged: LockSnapshot,
  probe: ProbeFn,
  corruptStaleAfterMs: number,
): Promise<boolean> {
  const ran = await withRecoveryGuard(lockPath, async () => {
    const current = await snapshotLock(lockPath);
    if (current === undefined) return true;
    if (current.raw !== judged.raw || !isSnapshotStale(current, probe, corruptStaleAfterMs)) {
      return true;
    }
    await fs.rm(lockPath, { force: true });
    return true;
  });
  return ran !== undefined;
}

function buildLockPayload(token: string): FileLockPayload {
  const startedAt = getProcessStartedAtMs(process.pid);
  return {
    pid: process.pid,
    ...(startedAt === undefined ? {} : { pid_started_at: startedAt }),
    created_at: new Date().toISOString(),
    token,
  };
}

async function handleExistingLock(
  lockPath: string,
  probe: ProbeFn,
  corruptStaleAfterMs: number,
  onStaleRecovery: AcquireFileLockOptions['onStaleRecovery'],
): Promise<AcquireFileLockResult | undefined> {
  const existing = await snapshotLock(lockPath);
  if (existing === undefined) {
    return undefined;
  }
  if (!isSnapshotStale(existing, probe, corruptStaleAfterMs)) {
    return { status: 'held', lockPath, payload: existing.payload };
  }
  onStaleRecovery?.({
    lockPath,
    payload: existing.payload,
    reason: describeStaleReason(existing, corruptStaleAfterMs),
  });
  if (!(await removeStaleLockIfUnchanged(lockPath, existing, probe, corruptStaleAfterMs))) {
    await sleep(RECOVERY_RETRY_DELAY_MS);
  }
  return undefined;
}

/**
 * Attempts to acquire the lock at `lockPath`, recovering a stale one along
 * the way: a dead or recycled owning pid, or a corrupt file old enough that it
 * cannot just be a write still in progress.
 *
 * `'acquired'` means this process holds the lock and must release it
 * ({@link releaseFileLock}, passing the returned `token`) in a `finally`.
 * `'held'` means another, still-live process owns it; wait with
 * {@link waitForFileLockRelease}.
 */
export async function acquireFileLock(
  lockPath: string,
  options: AcquireFileLockOptions = {},
): Promise<AcquireFileLockResult> {
  const probe = options.probe ?? probeProcess;
  const corruptStaleAfterMs = options.corruptStaleAfterMs ?? DEFAULT_FILE_LOCK_CORRUPT_STALE_MS;

  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  for (;;) {
    const token = randomUUID();
    const payload = buildLockPayload(token);

    if (await tryCreateLockFile(lockPath, `${JSON.stringify(payload, null, 2)}\n`, token)) {
      return { status: 'acquired', token };
    }

    const held = await handleExistingLock(
      lockPath,
      probe,
      corruptStaleAfterMs,
      options.onStaleRecovery,
    );
    if (held !== undefined) {
      return held;
    }
  }
}

async function releaseIfTokenMatches(lockPath: string, expectedToken: string): Promise<boolean> {
  try {
    const ran = await withRecoveryGuard(lockPath, async () => {
      const current = await snapshotLock(lockPath);
      if (current === undefined || current.payload?.token !== expectedToken) return true;
      await fs.rm(lockPath, { force: true });
      return true;
    });
    return ran !== undefined;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return true;
    throw error;
  }
}

/**
 * Releases a lock this process holds. When `expectedToken` is provided, the
 * lock is removed only if the on-disk token still matches under the `.recover`
 * guard, so a stalled owner never deletes a successor's lock. Idempotent — an
 * already-missing file (or parent directory) is not an error.
 */
export async function releaseFileLock(lockPath: string, expectedToken?: string): Promise<void> {
  if (expectedToken === undefined) {
    await fs.rm(lockPath, { force: true });
    return;
  }
  for (let attempt = 0; attempt < RELEASE_GUARD_MAX_ATTEMPTS; attempt += 1) {
    if (await releaseIfTokenMatches(lockPath, expectedToken)) return;
    await sleep(RECOVERY_RETRY_DELAY_MS);
  }
}

/**
 * Polls `lockPath` until it no longer exists, bounded by `maxWaitMs`.
 *
 * Existence, not content, is what is waited on: the holder's release is an
 * unconditional `rm`, so "the file is gone" is a sufficient signal.
 */
export async function waitForFileLockRelease(
  lockPath: string,
  options: WaitForFileLockOptions = {},
): Promise<WaitForFileLockResult> {
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_FILE_LOCK_MAX_WAIT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_FILE_LOCK_POLL_INTERVAL_MS;
  const deadline = Date.now() + maxWaitMs;

  for (;;) {
    try {
      await fs.access(lockPath);
    } catch {
      return { status: 'released' };
    }
    if (Date.now() >= deadline) {
      return { status: 'timed-out' };
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

/**
 * Runs `fn` while holding the lock at `lockPath`, waiting for any other holder
 * to release it first. A wait that times out rejects, naming the lock path.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: AcquireFileLockOptions & WaitForFileLockOptions = {},
): Promise<T> {
  for (;;) {
    const acquireResult = await acquireFileLock(lockPath, options);
    if (acquireResult.status === 'acquired') {
      try {
        return await fn();
      } finally {
        await releaseFileLock(lockPath, acquireResult.token);
      }
    }

    const waitResult = await waitForFileLockRelease(acquireResult.lockPath, options);
    if (waitResult.status === 'timed-out') {
      const holderPid = acquireResult.payload?.pid;
      throw new Error(
        `Timed out waiting for the lock at "${acquireResult.lockPath}"` +
          (holderPid !== undefined ? ` (held by pid ${holderPid})` : '') +
          ' to be released. Remove it manually once you have confirmed nothing is really holding it.',
      );
    }
  }
}
