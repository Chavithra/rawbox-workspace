import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';

import { readRawboxLock } from '@rawbox/runner';

import { lockWorkflow } from '../src/commands/workflow/lock.js';
import { clearTranscript, linesOf, transcript } from './clack-transcript.js';
import { FAKE_PLUGIN, installFakePlugin } from './fake-plugin.js';

vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);

const rootDir = path.join(import.meta.dirname, 'temp-workflow-lock-test');

beforeAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

beforeEach(() => {
  clearTranscript();
});

const STEPS = `
  - plugin: ${FAKE_PLUGIN}
    specifier: "^1.0.0"
    operation: time/sleep
    inputs:
      ms: sleep_ms`;

async function makeScenario(
  name: string,
  steps: string = STEPS,
): Promise<{ directory: string; workspacePath: string; workflowPath: string }> {
  const directory = path.join(rootDir, name);
  const workspacePath = path.join(directory, 'workspace.yaml');
  const workflowPath = path.join(directory, 'workflows', 'main.yaml');
  await fs.mkdir(path.dirname(workflowPath), { recursive: true });
  await fs.writeFile(
    workspacePath,
    'kind: Workspace\nname: lock-test\nworkflowPathList:\n  - ./workflows/main.yaml\n',
    'utf-8',
  );
  await fs.writeFile(
    workflowPath,
    `
kind: Workflow
formatVersion: "1.0"
name: locked-workflow
storage:
  defaultStrategy:
    name: lmdb-kv
    valueSizeMax: 1900
  keys:
    sleep_ms:
      seed: 1
steps:${steps}
`.trimStart(),
    'utf-8',
  );
  return { directory, workspacePath, workflowPath };
}

describe('workflow lock', () => {
  it('writes the lock beside the workspace and leaves the workflow file alone', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario('ok');
    await installFakePlugin(directory);
    const before = await fs.readFile(workflowPath, 'utf-8');

    expect(await lockWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    const lock = (await readRawboxLock(directory))._unsafeUnwrap();
    const entry = lock?.dependencies[FAKE_PLUGIN]?.['^1.0.0'];
    expect(entry).toEqual({ resolved: '1.0.0', registryHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await fs.readFile(workflowPath, 'utf-8')).toBe(before);
    expect(transcript()).toEqual([
      {
        call: 'spinner.start',
        text: `Resolving 1 plugin dependency/dependencies under ${path.join(directory, '.rawbox')}...`,
      },
      { call: 'spinner.stop', text: 'Resolved 1 plugin dependency/dependencies across 1 env(s).' },
      { call: 'step', text: `${FAKE_PLUGIN} (^1.0.0) @ 1.0.0 → ${entry?.registryHash} (updated)` },
      {
        call: 'outro',
        text:
          `✅ Wrote ${path.relative(process.cwd(), path.join(directory, 'rawbox.lock'))}. ` +
          `The workflow file was not modified.`,
      },
    ]);
  });

  it('marks an entry that locking again did not change', async () => {
    const { directory, workflowPath } = await makeScenario('unchanged');
    await installFakePlugin(directory);
    await lockWorkflow(workflowPath);
    clearTranscript();

    expect(await lockWorkflow(workflowPath)).toBe(0);

    expect(linesOf('info')).toEqual([expect.stringContaining('Auto-discovered workspace')]);
    expect(linesOf('step')).toEqual([expect.stringMatching(/ \(unchanged\)$/)]);
  });

  it('has nothing to lock for a workflow with no steps', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario('no-steps', ' []');

    expect(await lockWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    expect(transcript()).toEqual([
      { call: 'warn', text: 'Workflow "locked-workflow" declares no plugins — nothing to lock.' },
    ]);
    expect(await fs.readdir(directory)).not.toContain('rawbox.lock');
  });

  it('writes nothing when a plugin does not resolve', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario('not-installed');

    expect(await lockWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(transcript().slice(1)).toEqual([
      { call: 'spinner.error', text: 'Locking failed.' },
      { call: 'error', text: expect.stringContaining(`Plugin "${FAKE_PLUGIN}" could not be resolved`) },
    ]);
    expect(await fs.readdir(directory)).not.toContain('rawbox.lock');
  });

  it('refuses a document that is not a valid workflow', async () => {
    const { workspacePath } = await makeScenario('not-a-workflow');

    expect(await lockWorkflow(workspacePath)).toBe(1);

    expect(transcript()).toEqual([
      {
        call: 'error',
        text: 'Expected a document of kind "Workflow", but this file declares kind "Workspace".',
      },
    ]);
  });

  it('reports a workflow file that cannot be read', async () => {
    const absent = path.join(rootDir, 'absent.yaml');

    expect(await lockWorkflow(absent)).toBe(1);

    expect(transcript()).toEqual([
      { call: 'error', text: expect.stringContaining(`Failed to lock workflow "${absent}": ENOENT`) },
    ]);
  });

  it('needs a workspace, and says how to name one', async () => {
    const { workspacePath, workflowPath } = await makeScenario('no-workspace');
    await fs.rm(workspacePath);

    expect(await lockWorkflow(workflowPath)).toBe(1);

    const [message] = linesOf('error');
    expect(message).toContain(`Could not locate a workspace document for "${workflowPath}".`);
    expect(message).toContain('rawbox.lock is written per workspace, so one is required.');
    expect(message).toContain(`  - ${path.dirname(workflowPath)}`);
    expect(message).toContain(`npx rawbox-cli workflow lock ${workflowPath} --workspace <workspace file>`);
  });

  it('refuses to guess between two workspaces', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario('ambiguous');
    await fs.copyFile(workspacePath, path.join(directory, 'staging.yaml'));

    expect(await lockWorkflow(workflowPath)).toBe(1);

    expect(linesOf('error')).toEqual([
      expect.stringMatching(/^Several workspace documents were found[\s\S]*Pass the one to lock against/),
    ]);
  });

  it('fails and writes no lock when a mismatched version resolves outside its env', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario(
      'specifier-mismatch',
      STEPS.replace('"^1.0.0"', '"^2.0.0"'),
    );
    await installFakePlugin(directory, undefined, '1.0.0');

    expect(await lockWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('error')).toEqual([
      expect.stringContaining('installed version 1.0.0 does not satisfy declared specifier "^2.0.0"'),
    ]);
    expect(await fs.readdir(directory)).not.toContain('rawbox.lock');
  });

  it('warns and writes the lock when an uncomparable specifier resolves outside its env', async () => {
    const { directory, workspacePath, workflowPath } = await makeScenario(
      'specifier-warn',
      STEPS.replace('"^1.0.0"', '"latest"'),
    );
    await installFakePlugin(directory, undefined, '1.0.0');

    expect(await lockWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    expect(linesOf('warn')).toEqual([
      expect.stringContaining('cannot be checked against specifier "latest"'),
    ]);
    const lock = (await readRawboxLock(directory))._unsafeUnwrap();
    expect(lock?.dependencies[FAKE_PLUGIN]?.['latest']?.resolved).toBe('1.0.0');
  });
});
