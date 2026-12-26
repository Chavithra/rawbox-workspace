import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listLogSegments } from '../../src/observe/log-segments.js';
import { summarizeRunLog } from '../../src/observe/log-summary.js';
import { listRegistryEntries, readRegistryEntry, runsDirFor } from '../../src/observe/registry-read.js';

// A missing path means "nothing here yet"; a path that exists but cannot be
// read is an error the user has to see, not an empty answer.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-unreadable-reads-test');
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
  it('listRegistryEntries rejects on an unreadable runs directory', async () => {
    await fs.mkdir(runsDirFor(lockedDir), { recursive: true });
    await fs.chmod(runsDirFor(lockedDir), 0o000);

    await expect(listRegistryEntries(lockedDir)).rejects.toMatchObject({ code: 'EACCES' });

    await fs.chmod(runsDirFor(lockedDir), 0o755);
  });

  it('readRegistryEntry rejects on an unreadable entry file', async () => {
    const filePath = path.join(lockedDir, 'run-locked.json');
    await fs.writeFile(filePath, '{}');
    await fs.chmod(filePath, 0o000);

    await expect(readRegistryEntry(filePath)).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('listLogSegments rejects when the log directory cannot be searched', async () => {
    await fs.chmod(lockedDir, 0o000);

    await expect(listLogSegments(path.join(lockedDir, 'run.ndjson'))).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('summarizeRunLog rejects on an unreadable error log', async () => {
    const logPath = path.join(rootDir, 'run.ndjson');
    const errorLogPath = path.join(lockedDir, 'run.error.ndjson');
    await fs.writeFile(logPath, '');
    await fs.writeFile(errorLogPath, '{"event":"step.error"}\n');
    await fs.chmod(errorLogPath, 0o000);

    await expect(summarizeRunLog(logPath, errorLogPath)).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('a path of the wrong kind', () => {
  it('listRegistryEntries rejects when runs is a file, not a folder', async () => {
    await fs.writeFile(runsDirFor(rootDir), '');
    await expect(listRegistryEntries(rootDir)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('a missing path is still an empty answer', () => {
  it('listRegistryEntries answers [] with no runs directory', async () => {
    expect(await listRegistryEntries(path.join(rootDir, 'absent'))).toEqual([]);
  });

  it('readRegistryEntry answers undefined with no entry file', async () => {
    expect(await readRegistryEntry(path.join(rootDir, 'absent.json'))).toBeUndefined();
  });

  it('listLogSegments answers the log path itself with no log directory', async () => {
    const logPath = path.join(rootDir, 'absent', 'run.ndjson');
    expect(await listLogSegments(logPath)).toEqual([logPath]);
  });
});
