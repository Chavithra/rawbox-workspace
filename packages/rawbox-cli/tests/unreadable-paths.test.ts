import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveStoreTarget } from '../src/store/target.js';

// A missing path means "nothing here yet"; a path that exists but cannot be
// read is an error the user has to see, not an empty answer.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-unreadable-paths-test');
const lockedDir = path.join(rootDir, 'locked');

const runningAsRoot = process.getuid?.() === 0;

beforeEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(lockedDir, { recursive: true });
});

afterEach(async () => {
  await fs.chmod(lockedDir, 0o755).catch(() => undefined);
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe.skipIf(runningAsRoot)('reads that hit a permission error report it', () => {
  it('resolveStoreTarget fails on a path it cannot stat instead of reading it as a workspace name', async () => {
    await fs.chmod(lockedDir, 0o000);

    const resolved = await resolveStoreTarget(path.join(lockedDir, 'workspace.yaml'), rootDir);

    expect(resolved.isErr()).toBe(true);
    expect(resolved._unsafeUnwrapErr()).toContain('EACCES');
  });
});
