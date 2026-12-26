/**
 * The lock making installs into one dependency env directory mutually
 * exclusive.
 *
 * Several `rawbox-cli run` processes for workflows referencing the same
 * `(plugin, specifier)` pair, started concurrently — the documented multi-workflow
 * pattern (see `.agents/skills/rawbox-workflow-creation/SKILL.md`, "Setup and Execution" / "Watching a Run") —
 * each find the same env directory, `<targetFolder>/envs/<hash>/`, not yet
 * installed and would otherwise each invoke `npm install` into it at the same
 * time; npm does not tolerate two concurrent installs sharing one prefix.
 * `workspace setup` installing that env alongside them is the same hazard.
 *
 * The lock is `@rawbox/runner`'s file lock at `<envDir>/.rawbox-setup.lock`;
 * see `auto-setup.ts` for how `workflow run` uses it, and {@link withSetupLock}
 * for `workspace setup`.
 */

import path from 'node:path';

import {
  DEPENDENCY_ENV_SETUP_LOCK_FILENAME,
  acquireFileLock,
  releaseFileLock,
  waitForFileLockRelease,
  withFileLock,
  type AcquireFileLockOptions,
  type AcquireFileLockResult,
  type WaitForFileLockOptions,
  type WaitForFileLockResult,
} from '@rawbox/runner';

export type {
  AcquireFileLockOptions as AcquireSetupLockOptions,
  AcquireFileLockResult as AcquireSetupLockResult,
  StaleLockRecovery,
  WaitForFileLockOptions as WaitForSetupLockOptions,
} from '@rawbox/runner';

/** `<envDir>/.rawbox-setup.lock` — the name the runner's env pruning skips. */
export function setupLockPathFor(envDir: string): string {
  return path.join(envDir, DEPENDENCY_ENV_SETUP_LOCK_FILENAME);
}

export function acquireSetupLock(
  envDir: string,
  options: AcquireFileLockOptions = {},
): Promise<AcquireFileLockResult> {
  return acquireFileLock(setupLockPathFor(envDir), options);
}

export const releaseSetupLock = releaseFileLock;

export function waitForSetupLockRelease(
  lockPath: string,
  options: WaitForFileLockOptions = {},
): Promise<WaitForFileLockResult> {
  return waitForFileLockRelease(lockPath, options);
}

/**
 * Runs `fn` while holding `envDir`'s setup lock — shaped to be
 * `setupWorkspace`'s `withEnvLock`, so `workspace setup` and a concurrent
 * `run`'s auto-setup serialize on the same per-env file.
 */
export function withSetupLock<T>(
  envDir: string,
  fn: () => Promise<T>,
  options: AcquireFileLockOptions & WaitForFileLockOptions = {},
): Promise<T> {
  return withFileLock(setupLockPathFor(envDir), fn, options);
}
