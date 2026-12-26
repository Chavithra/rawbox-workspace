import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listRegistryEntries, readRegistryEntry, runsDirFor } from '../../src/observe/registry-read.js';
import { RUN_REGISTRY_FORMAT, RUN_STATUS, type RunRegistryEntry } from '../../src/observe/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-registry-read-test');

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

beforeEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('run registry — entries read from disk are untrusted', () => {
  it('skips an entry that does not match the registry schema', async () => {
    const runsDir = runsDirFor(rootDir);
    await fs.mkdir(runsDir, { recursive: true });
    const filePath = path.join(runsDir, 'run-bad-pid.json');
    await fs.writeFile(filePath, JSON.stringify({ ...baseEntry('run-bad-pid'), pid: 'nope' }));

    expect(await readRegistryEntry(filePath)).toBeUndefined();
    expect(await listRegistryEntries(rootDir)).toEqual([]);
  });

  it('skips an entry whose started_at is not a timestamp', async () => {
    // Read as epoch 0 it would be the oldest run, first in line for pruning.
    const runsDir = runsDirFor(rootDir);
    await fs.mkdir(runsDir, { recursive: true });
    const filePath = path.join(runsDir, 'run-bad-start.json');
    await fs.writeFile(filePath, JSON.stringify({ ...baseEntry('run-bad-start'), started_at: 'yesterday' }));

    expect(await readRegistryEntry(filePath)).toBeUndefined();
  });

  it('skips an entry whose run_id is not its own file name', async () => {
    // `runs prune` builds `runs/<run_id>.json` from this field before deleting.
    const runsDir = runsDirFor(rootDir);
    await fs.mkdir(runsDir, { recursive: true });
    const filePath = path.join(runsDir, 'run-innocent.json');
    await fs.writeFile(filePath, JSON.stringify(baseEntry('../../escape')));

    expect(await readRegistryEntry(filePath)).toBeUndefined();
    expect(await listRegistryEntries(rootDir)).toEqual([]);
  });
});
