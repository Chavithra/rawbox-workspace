import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as p from '@clack/prompts';

import { runsPruneCommand } from '../src/commands/runs/prune.js';
import { storeWatchCommand } from '../src/commands/store/watch.js';
import { workspaceStatusCommand } from '../src/commands/workspace/status.js';

// ---------------------------------------------------------------------------
// Numeric flags are checked where the command starts, before any lookup: a NaN
// poll period would spin a timer at 1ms, and a NaN prune bound would quietly
// disable the bound it names.
// ---------------------------------------------------------------------------

let exitCode: number | undefined;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  exitCode = undefined;
  errorSpy = vi.spyOn(p.log, 'error').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('numeric CLI options', () => {
  it.each([
    [{ keep: Number.NaN }, '--keep'],
    [{ keep: -1 }, '--keep'],
    [{ keep: 1.5 }, '--keep'],
    [{ olderThanDays: -2 }, '--older-than'],
    [{ maxBytes: Number.NaN }, '--max-bytes'],
  ])('runs prune rejects %o', async (options, flag) => {
    exitCode = await runsPruneCommand({ ...options, cwd: '/nonexistent-rawbox-dir' });

    expect(exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(flag));
  });

  it.each([Number.NaN, 0, -100])('store watch rejects --interval %s', async (interval) => {
    const writeList: string[] = [];
    const writeErrList: string[] = [];
    exitCode = await storeWatchCommand('ws', [], {
      interval,
      cwd: '/nonexistent-rawbox-dir',
      write: (text) => writeList.push(text),
      writeErr: (text) => writeErrList.push(text),
    });

    expect(exitCode).toBe(1);
    expect(writeList.join('')).toBe('');
    expect(writeErrList.join('')).toContain('--interval');
  });

  it('workspace status rejects a --watch period that is not a positive integer', async () => {
    exitCode = await workspaceStatusCommand(undefined, {
      watch: true,
      watchIntervalMs: Number.NaN,
      cwd: '/nonexistent-rawbox-dir',
    });

    expect(exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--watch'));
  });
});
