import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';

import { verifyWorkflow } from '../src/commands/workflow/verify.js';
import { verifyWorkspace } from '../src/commands/workspace/verify.js';
import { clearTranscript, linesOf, reported, transcript } from './clack-transcript.js';
import { FAKE_PLUGIN, installFakePlugin } from './fake-plugin.js';

vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);

// ---------------------------------------------------------------------------
// `workflow verify` and `workspace verify`, end to end: one case per outcome,
// with the exit code and the order the lines are printed in. What each check
// decides is covered without a disk in `workflow-verify-plan.test.ts` and
// `workspace-verify-plan.test.ts`.
// ---------------------------------------------------------------------------

const rootDir = path.join(import.meta.dirname, 'temp-verify-test');

const WORKFLOW_FAILED = { call: 'outro', text: '❌ Workflow verification failed with errors.' };
const WORKSPACE_FAILED = { call: 'outro', text: '❌ Workspace verification failed with errors.' };

/** One transcript entry whose text contains `part`. */
function line(call: string, part: string): { call: string; text: unknown } {
  return { call, text: expect.stringContaining(part) };
}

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

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Scenario {
  directory: string;
  workspacePath: string;
  workflowPath: string;
}

/** `workspace.yaml` listing `./workflows/main.yaml`, plus `extra` appended verbatim. */
function workspaceYaml(extra = ''): string {
  return [
    'kind: Workspace',
    'name: verify-test-workspace',
    'workflowPathList:',
    '  - ./workflows/main.yaml',
    extra,
  ].join('\n');
}

const KV_STRATEGY = 'name: lmdb-kv\n    valueSizeMax: 1900';
const PG_STRATEGY = 'name: pg-kv\n    valueSizeMax: 1900\n    backend: main';

function sleepWorkflowYaml(options: { strategy?: string; seed?: string; operation?: string } = {}): string {
  return `
kind: Workflow
formatVersion: "1.0"
name: sleep-workflow
storage:
  defaultStrategy:
    ${options.strategy ?? KV_STRATEGY}
  keys:
    sleep_ms:
      seed: ${options.seed ?? '500'}
steps:
  - label: sleep
    plugin: ${FAKE_PLUGIN}
    specifier: "^1.0.0"
    operation: ${options.operation ?? 'time/sleep'}
    inputs:
      ms: sleep_ms
    outputs:
      timestamp: slept_at
`.trimStart();
}

/**
 * Builds `<root>/<name>/{workspace.yaml,workflows/main.yaml}` with the fake
 * plugin installed. Every scenario has its own subtree, so the upward walk of
 * one's workspace discovery never reaches another's document.
 */
async function makeScenario(
  name: string,
  options: { workspace?: string | null; workflow?: string; plugin?: string | null } = {},
): Promise<Scenario> {
  const directory = path.join(rootDir, name);
  const workspacePath = path.join(directory, 'workspace.yaml');
  const workflowPath = path.join(directory, 'workflows', 'main.yaml');
  await fs.mkdir(path.dirname(workflowPath), { recursive: true });

  if (options.workspace !== null) {
    await fs.writeFile(workspacePath, options.workspace ?? workspaceYaml(), 'utf-8');
  }
  await fs.writeFile(workflowPath, options.workflow ?? sleepWorkflowYaml(), 'utf-8');
  if (options.plugin !== null) {
    await installFakePlugin(directory, options.plugin);
  }
  return { directory, workspacePath, workflowPath };
}

// ---------------------------------------------------------------------------
// workflow verify
// ---------------------------------------------------------------------------

describe('workflow verify — passing', () => {
  it('reports every stage in order against a discovered workspace, and exits 0', async () => {
    const { workflowPath, workspacePath } = await makeScenario('ok-discovered');
    // Discovery keys on `kind`, so a sibling workflow is no candidate either.
    await fs.copyFile(workflowPath, path.join(path.dirname(workflowPath), 'other.yaml'));

    expect(await verifyWorkflow(workflowPath)).toBe(0);

    // The budget comes before the workspace is even located: it must answer
    // for a workflow whose plugins are not installed yet.
    expect(transcript()).toEqual([
      { call: 'spinner.start', text: `Loading workflow from ${workflowPath}...` },
      { call: 'spinner.stop', text: 'Workflow "sleep-workflow" loaded and schema validated.' },
      line('info', 'Storage budget (a figure to size a volume or container with'),
      line('step', 'Key "sleep_ms" (lmdb-kv, declared)'),
      line('step', 'Key "slept_at" (lmdb-kv, bound by a step)'),
      line('step', '1 of these 2 keys is bound by a step'),
      line('step', 'Workflow "sleep-workflow": dataBytesMax'),
      line('step', 'Workflow "sleep-workflow": recommendedVolumeBytes'),
      { call: 'info', text: `Auto-discovered workspace ${workspacePath} (kind: Workspace).` },
      { call: 'info', text: `Verifying against workspace: ${workspacePath}` },
      { call: 'step', text: expect.stringMatching(/^Plugin rawbox-plugin-fake \(\^1\.0\.0\) → registry [0-9a-f]{12}…$/) },
      { call: 'step', text: 'Step "sleep" verified: rawbox-plugin-fake → time/sleep.' },
      { call: 'step', text: '1 seed value(s) validated against their contract input schemas.' },
      { call: 'outro', text: '✅ Workflow verification complete and successful!' },
    ]);
  });

  it('--workspace skips discovery', async () => {
    const { workflowPath, workspacePath } = await makeScenario('ok-explicit');

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    expect(reported()).not.toContain('Auto-discovered');
    expect(linesOf('info')).toContain(`Verifying against workspace: ${workspacePath}`);
  });

  it('--workspace-name verifies a lone file against a synthesized workspace, writing none', async () => {
    const directory = path.join(rootDir, 'ok-scratch');
    const workflowPath = path.join(directory, 'main.yaml');
    await installFakePlugin(directory);
    await fs.writeFile(workflowPath, sleepWorkflowYaml(), 'utf-8');

    expect(await verifyWorkflow(workflowPath, { workspaceName: 'scratch' })).toBe(0);

    expect(linesOf('info').slice(1)).toEqual([
      'state persisted under workspace "scratch" — reruns with the same name share it.',
      'Verifying against synthesized (workspace-less) workspace: scratch',
    ]);
    // Resolved from the workflow's own directory, which stands in for the
    // workspace's.
    expect(reported()).toContain('Plugin rawbox-plugin-fake (^1.0.0) → registry');
    expect(await fs.readdir(directory)).toEqual(['main.yaml', 'node_modules']);
  });

  it('resolves every backend the workflow names before its plugins', async () => {
    vi.stubEnv('RAWBOX_TEST_STORE_URL', 'postgres://store.internal/rawbox');
    const { workflowPath, workspacePath } = await makeScenario('ok-backend', {
      workflow: sleepWorkflowYaml({ strategy: PG_STRATEGY }),
      workspace: workspaceYaml('backends:\n  main:\n    connection: ${RAWBOX_TEST_STORE_URL}'),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    const stepList = linesOf('step');
    const backendIndex = stepList.indexOf(
      `1 storage backend reference resolved against "${workspacePath}", with every environment variable set.`,
    );
    const pluginIndex = stepList.findIndex((text) => text.startsWith('Plugin '));
    expect(backendIndex).toBeGreaterThan(-1);
    expect(pluginIndex).toBeGreaterThan(backendIndex);
  });

  it('verifies the seeds a run would write: --seed over the workspace over the workflow', async () => {
    const { workflowPath, workspacePath } = await makeScenario('ok-seed-overrides', {
      // Authored with a seed its input refuses, so passing proves the merged
      // workflow is the one checked against the plugin.
      workflow: sleepWorkflowYaml({ seed: 'soon' }),
      workspace: workspaceYaml('seedOverrides:\n  workflows/main.yaml:\n    sleep_ms: 3000'),
    });
    const options = { workspace: workspacePath };

    expect(await verifyWorkflow(workflowPath, options)).toBe(0);
    expect(linesOf('step')).toContain(
      `Seed overrides from ${workspacePath} applied to workflow "sleep-workflow".`,
    );
    expect(reported()).toMatch(/ {2}sleep_ms ← .*workspace\.yaml/);

    clearTranscript();
    expect(await verifyWorkflow(workflowPath, { ...options, seed: ['sleep_ms=2000'] })).toBe(0);
    expect(linesOf('step')).toContain('  sleep_ms ← the --seed flag');
  });

  it('passes with a warning when the workspace does not list the workflow', async () => {
    const { workflowPath, workspacePath } = await makeScenario('ok-unlisted', {
      workspace: 'kind: Workspace\nname: elsewhere\nworkflowPathList:\n  - ./workflows/other.yaml\n',
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    expect(linesOf('warn')).toEqual([
      'Workspace "elsewhere" does not list this workflow in workflowPathList. ' +
        'It will not be installed or run as part of that workspace.',
    ]);
  });

  it('checks against a matching rawbox.lock', async () => {
    const { directory, workflowPath, workspacePath } = await makeScenario('ok-locked');
    await fs.writeFile(
      path.join(directory, 'rawbox.lock'),
      'version: "1"\ndependencies:\n  some-other-plugin:\n    "^1.0.0":\n' +
        `      resolved: "1.0.0"\n      registryHash: "${'0'.repeat(64)}"\n`,
      'utf-8',
    );

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    expect(linesOf('info')).toContain('Checking plugin integrity against rawbox.lock.');
  });
});

describe('workflow verify — failing before the workspace is read', () => {
  it('refuses a malformed --seed before opening the workflow', async () => {
    expect(await verifyWorkflow(path.join(rootDir, 'absent.yaml'), { seed: ['sleep_ms=bare'] })).toBe(1);

    expect(transcript()).toEqual([
      line('error', '--seed "sleep_ms"="bare" is not valid JSON'),
      WORKFLOW_FAILED,
    ]);
  });

  it('reports an unreadable workflow file and exits 1', async () => {
    const workflowPath = path.join(rootDir, 'absent.yaml');

    expect(await verifyWorkflow(workflowPath)).toBe(1);

    expect(transcript()).toEqual([
      { call: 'spinner.start', text: `Loading workflow from ${workflowPath}...` },
      { call: 'spinner.error', text: 'Failed.' },
      line('error', 'Error: ENOENT'),
    ]);
  });

  it('reports a document that does not parse in the parser\'s words', async () => {
    const { workflowPath } = await makeScenario('fail-unparsable', { workflow: 'steps: [' });

    expect(await verifyWorkflow(workflowPath)).toBe(1);

    expect(transcript().slice(1)).toEqual([
      { call: 'spinner.error', text: 'Validation failed.' },
      line('error', `Failed to parse "${workflowPath}" as YAML`),
      WORKFLOW_FAILED,
    ]);
  });

  it('refuses maxAgeMs on a key no step writes, and accepts it on one a step does', async () => {
    const declaring = (key: string) =>
      sleepWorkflowYaml().replace('  keys:\n', `  keys:\n    ${key}: { maxAgeMs: 30000 }\n`);
    const written = await makeScenario('ok-max-age', { workflow: declaring('slept_at') });
    const unwritten = await makeScenario('fail-max-age', { workflow: declaring('market_state') });

    expect(await verifyWorkflow(written.workflowPath)).toBe(0);
    clearTranscript();
    expect(await verifyWorkflow(unwritten.workflowPath)).toBe(1);

    expect(transcript().slice(1)).toEqual([
      { call: 'spinner.error', text: 'Validation failed.' },
      line('error', 'storage.keys.market_state.maxAgeMs expects storage key "market_state"'),
      WORKFLOW_FAILED,
    ]);
  });

  it('follows a schema error with the storage boundary it broke', async () => {
    const { workflowPath } = await makeScenario('fail-boundary', {
      workflow: sleepWorkflowYaml().replace(
        'timestamp: slept_at',
        'timestamp: { key: slept_at, workflow: other }',
      ),
    });

    expect(await verifyWorkflow(workflowPath)).toBe(1);

    expect(transcript().slice(1)).toEqual([
      { call: 'spinner.error', text: 'Validation failed.' },
      line('error', 'Workflow schema is invalid:\n'),
      line('error', 'Storage boundary violation: step "sleep" (steps[0]): outputs "timestamp"'),
      WORKFLOW_FAILED,
    ]);
  });
});

describe('workflow verify — failing on the workspace', () => {
  /** What is printed once the document and its budget are through. */
  function afterBudget(): unknown[] {
    const entryList = transcript();
    const lastBudgetIndex = entryList.findLastIndex(({ text }) =>
      text.includes('": recommendedVolumeBytes'),
    );
    expect(lastBudgetIndex).toBeGreaterThan(-1);
    return entryList.slice(lastBudgetIndex + 1);
  }

  it('fails, naming what went unchecked, when there is no workspace', async () => {
    const { workflowPath } = await makeScenario('fail-no-workspace', { workspace: null });

    expect(await verifyWorkflow(workflowPath)).toBe(1);

    expect(afterBudget()).toEqual([
      line('error', 'Verification could not be completed: no "kind: Workspace" document was found'),
      WORKFLOW_FAILED,
    ]);
    expect(reported()).toContain(path.dirname(workflowPath));
  });

  it('refuses to guess between two workspaces', async () => {
    const { directory, workflowPath } = await makeScenario('fail-ambiguous');
    await fs.writeFile(path.join(directory, 'workspace-staging.yaml'), workspaceYaml(), 'utf-8');

    expect(await verifyWorkflow(workflowPath)).toBe(1);

    expect(afterBudget()).toEqual([
      line('error', 'Several workspace documents were found'),
      WORKFLOW_FAILED,
    ]);
    expect(reported()).toContain('Pass the one to verify against explicitly: --workspace <file>');
  });

  it('reports a workspace file that cannot be read', async () => {
    const { directory, workflowPath } = await makeScenario('fail-workspace-unreadable');

    expect(await verifyWorkflow(workflowPath, { workspace: path.join(directory, 'absent.yaml') })).toBe(1);

    expect(afterBudget()).toEqual([
      { call: 'spinner.error', text: 'Failed.' },
      line('error', 'Error: ENOENT'),
    ]);
  });

  it('reports a workspace document that does not parse', async () => {
    const { workflowPath, workspacePath } = await makeScenario('fail-workspace-unparsable', {
      workspace: 'name: [',
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(afterBudget()).toEqual([
      line('error', `Failed to parse "${workspacePath}" as YAML`),
      WORKFLOW_FAILED,
    ]);
  });

  it('reports --workspace naming a document of another kind', async () => {
    const { workflowPath } = await makeScenario('fail-workspace-kind');

    expect(await verifyWorkflow(workflowPath, { workspace: workflowPath })).toBe(1);

    expect(afterBudget()).toEqual([
      {
        call: 'error',
        text:
          `"${workflowPath}" declares kind "Workflow", but --workspace expects a document ` +
          `of kind "Workspace".`,
      },
      WORKFLOW_FAILED,
    ]);
  });

  it('reports a problem in the workspace document after naming it', async () => {
    vi.stubEnv('RAWBOX_TEST_STORE_URL', undefined);
    const { workflowPath, workspacePath } = await makeScenario('fail-backend-unset', {
      workflow: sleepWorkflowYaml({ strategy: PG_STRATEGY }),
      workspace: workspaceYaml('backends:\n  main:\n    connection: ${RAWBOX_TEST_STORE_URL}'),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(afterBudget()).toEqual([
      { call: 'info', text: `Verifying against workspace: ${workspacePath}` },
      line('error', 'Backend "main" cannot be resolved'),
      WORKFLOW_FAILED,
    ]);
    expect(reported()).toContain('RAWBOX_TEST_STORE_URL');
  });
});

describe('workflow verify — a backend entry with no usable connection', () => {
  const MALFORMED = 'backends:\n  main:\n    connexion: "tcp://h"';

  it('names the entry and the command that checks the workspace document', async () => {
    const { workflowPath, workspacePath } = await makeScenario('fail-backend-malformed', {
      workflow: sleepWorkflowYaml({ strategy: PG_STRATEGY }),
      workspace: workspaceYaml(MALFORMED),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(transcript().slice(-2)).toEqual([
      {
        call: 'error',
        text:
          `Backend "main" is declared in "${workspacePath}" without a "connection:" string, ` +
          `so it cannot be resolved.\n` +
          `  Check that document with: npx rawbox-cli workspace verify ${workspacePath}`,
      },
      WORKFLOW_FAILED,
    ]);
  });

  it('does not matter to a workflow that never names it', async () => {
    const { workflowPath, workspacePath } = await makeScenario('ok-backend-malformed', {
      workspace: workspaceYaml(MALFORMED),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);
  });
});

describe('workflow verify — failing on the plugins', () => {
  it('warns that a plugin is not installed, then fails to resolve it', async () => {
    const { directory, workflowPath, workspacePath } = await makeScenario('fail-not-installed', {
      plugin: null,
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('warn')).toEqual([
      expect.stringContaining(
        'Plugin "rawbox-plugin-fake" (^1.0.0) could not be loaded: not installed — no ' +
          '"rawbox-plugin-fake/contract-registry" resolvable from ',
      ),
    ]);
    // Every directory searched is named, the env first.
    expect(linesOf('warn')[0]).toMatch(
      new RegExp(
        `from "${directory}/\\.rawbox/envs/[0-9a-f]+" or "${directory}/\\.rawbox" or ` +
          `"${directory}" or "${directory}/workflows" or "`,
      ),
    );
    expect(linesOf('error')).toEqual([expect.stringContaining('no contract registry was loaded for it')]);
    expect(transcript().at(-1)).toEqual(WORKFLOW_FAILED);
  });

  it.each([
    [
      'fail-registry-throws',
      'throw new Error("registry exploded");',
      /could not be loaded: its contract registry failed to import: .*registry exploded/,
    ],
    [
      'fail-registry-shapeless',
      'export const unrelated = 1;',
      /could not be loaded: ".*contract-registry\.js" has no default-exported ContractRegistry/,
    ],
  ])('says why an installed registry could not be used (%s)', async (name, registrySource, expected) => {
    const { workflowPath, workspacePath } = await makeScenario(name, { plugin: registrySource });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('warn')).toEqual([expect.stringMatching(expected)]);
  });

  it.each([
    [
      'fail-lock-mismatch',
      `version: "1"\ndependencies:\n  ${FAKE_PLUGIN}:\n    "^1.0.0":\n` +
        `      resolved: "1.0.0"\n      registryHash: "${'0'.repeat(64)}"\n`,
      'rawbox.lock mismatch for plugin "rawbox-plugin-fake"',
    ],
    ['fail-lock-malformed', 'version: "9"\nplugins: {}\n', 'is not a valid rawbox.lock'],
  ])('fails on a lock that cannot vouch for the install (%s)', async (name, lock, expected) => {
    const { directory, workflowPath, workspacePath } = await makeScenario(name);
    await fs.writeFile(path.join(directory, 'rawbox.lock'), lock, 'utf-8');

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('error')).toEqual([expect.stringContaining(expected)]);
    expect(transcript().at(-1)).toEqual(WORKFLOW_FAILED);
  });

  it('fails on a lock it cannot read rather than treating it as absent', async () => {
    const { directory, workflowPath, workspacePath } = await makeScenario('fail-lock-unreadable');
    await fs.mkdir(path.join(directory, 'rawbox.lock'));

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('error')).toEqual([
      expect.stringMatching(/Failed to read ".*rawbox\.lock": .*EISDIR/),
    ]);
  });

  it('fails on a step the installed registry cannot satisfy', async () => {
    const { workflowPath, workspacePath } = await makeScenario('fail-operation', {
      workflow: sleepWorkflowYaml({ operation: 'time/slep' }),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('error')).toEqual([expect.stringContaining('Did you mean "time/sleep"?')]);
    expect(transcript().at(-1)).toEqual(WORKFLOW_FAILED);
  });

  it('fails when a plugin resolved outside its env does not satisfy the declared specifier', async () => {
    const { workflowPath, workspacePath } = await makeScenario('fail-specifier-mismatch', {
      workflow: sleepWorkflowYaml().replace('"^1.0.0"', '"^2.0.0"'),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(1);

    expect(linesOf('warn')).toEqual([
      expect.stringContaining('installed version 1.0.0 does not satisfy declared specifier "^2.0.0"'),
    ]);
    expect(transcript().at(-1)).toEqual(WORKFLOW_FAILED);
  });

  it('warns and passes when an uncomparable specifier resolves outside its env', async () => {
    const { workflowPath, workspacePath } = await makeScenario('warn-specifier-uncomparable', {
      workflow: sleepWorkflowYaml().replace('"^1.0.0"', '"latest"'),
    });

    expect(await verifyWorkflow(workflowPath, { workspace: workspacePath })).toBe(0);

    expect(linesOf('warn')).toEqual([
      expect.stringContaining('cannot be checked against specifier "latest"'),
    ]);
  });
});

// ---------------------------------------------------------------------------
// workspace verify
// ---------------------------------------------------------------------------

describe('workspace verify', () => {
  it('reports every stage in order, and exits 0 without needing the plugins installed', async () => {
    const { workspacePath } = await makeScenario('ws-ok', {
      workspace: workspaceYaml('backends:\n  main:\n    connection: "tcp://h"\n  spare:\n    connection: "tcp://i"'),
      plugin: null,
    });

    expect(await verifyWorkspace(workspacePath)).toBe(0);

    expect(transcript()).toEqual([
      { call: 'spinner.start', text: `Loading workspace config from ${workspacePath}...` },
      { call: 'spinner.stop', text: 'Workspace config for "verify-test-workspace" loaded successfully.' },
      {
        call: 'step',
        text: '2 storage backends declared ("main", "spare"), every environment variable set.',
      },
      { call: 'info', text: 'Verifying workflows...' },
      { call: 'step', text: 'Workflow ./workflows/main.yaml is valid: "sleep-workflow".' },
      line('step', '  Key "sleep_ms" (lmdb-kv, declared)'),
      line('step', '  Key "slept_at" (lmdb-kv, bound by a step)'),
      line('step', '  1 of these 2 keys is bound by a step'),
      line('step', '  Workflow "sleep-workflow": dataBytesMax'),
      line('step', '  Workflow "sleep-workflow": recommendedVolumeBytes'),
      { call: 'info', text: 'Workspace storage budget total:' },
      line('step', 'Workspace "verify-test-workspace": dataBytesMax'),
      line('step', 'Workspace "verify-test-workspace": recommendedVolumeBytes'),
      { call: 'info', text: 'Verifying plugins...' },
      { call: 'step', text: 'Plugin rawbox-plugin-fake → ^1.0.0' },
      { call: 'outro', text: '✅ Workspace structure is valid and verified!' },
    ]);
  });

  it('reports every problem it finds rather than stopping at the first', async () => {
    const { directory, workspacePath } = await makeScenario('ws-many-problems', {
      workspace:
        'kind: Workspace\nname: many\nworkflowPathList:\n' +
        '  - ./workflows/gone.yaml\n  - ./workflows/unparsable.yaml\n  - ./workflows/legacy.yaml\n' +
        '  - ./workflows/main.yaml\n' +
        'seedOverrides:\n  ./workflows/mian.yaml:\n    sleep_ms: 1\n' +
        'logs:\n  rotate:\n    maxFiles: 8\n',
      workflow: sleepWorkflowYaml({ strategy: PG_STRATEGY }).replace('"^1.0.0"', '"file:./absent"'),
    });
    await fs.writeFile(path.join(directory, 'workflows', 'unparsable.yaml'), 'steps: [', 'utf-8');
    await fs.writeFile(path.join(directory, 'workflows', 'legacy.yaml'), 'name: legacy', 'utf-8');

    expect(await verifyWorkspace(workspacePath)).toBe(1);

    expect(linesOf('error')).toEqual([
      expect.stringContaining('Seed overrides are declared for workflow path "./workflows/mian.yaml"'),
      expect.stringContaining('Log rotation is half-configured'),
      'Workflow file not found: ./workflows/gone.yaml',
      expect.stringContaining('Workflow file ./workflows/unparsable.yaml could not be parsed: '),
      expect.stringMatching(
        /^Workflow \.\/workflows\/legacy\.yaml is invalid:\n[\s\S]*is not a Rawbox workflow document[\s\S]*kind: Workflow/,
      ),
      expect.stringContaining('Backend "main" is not declared'),
      expect.stringContaining(`"${path.join(directory, 'absent')}" is not a directory containing a package.json`),
    ]);
    expect(linesOf('warn')).toEqual([
      'Only 1 of 4 declared workflow(s) contributed to this total — the rest failed to load or ' +
        'validate (see errors above) and are excluded rather than estimated.',
    ]);
    expect(transcript().at(-1)).toEqual(WORKSPACE_FAILED);
  });

  it('names the directory a valid `file:` specifier resolves to', async () => {
    const { directory, workspacePath } = await makeScenario('ws-file-specifier', {
      workflow: sleepWorkflowYaml().replace('"^1.0.0"', `"file:./node_modules/${FAKE_PLUGIN}"`),
    });

    expect(await verifyWorkspace(workspacePath)).toBe(0);

    expect(linesOf('step')).toContain(
      `Plugin rawbox-plugin-fake → file:./node_modules/rawbox-plugin-fake ` +
        `(${path.join(directory, 'node_modules', FAKE_PLUGIN)})`,
    );
  });

  it('fails when `file:` names a file rather than a directory', async () => {
    const { directory, workspacePath } = await makeScenario('ws-file-specifier-file', {
      workflow: sleepWorkflowYaml().replace('"^1.0.0"', '"file:./workspace.yaml"'),
    });

    expect(await verifyWorkspace(workspacePath)).toBe(1);

    expect(linesOf('error')).toEqual([
      'Plugin "rawbox-plugin-fake" declares "file:./workspace.yaml", but ' +
        `"${workspacePath}" is not a directory containing a package.json.\n` +
        `A relative \`file:\` specifier resolves against the workspace directory ("${directory}").`,
    ]);
  });

  it.each([
    ['ws-unparsable', 'name: [', 'Failed to parse "'],
    ['ws-kindless', 'name: x\nworkflowPathList: []', 'Valid kinds are: "Workflow", "Workspace".'],
    ['ws-schema', 'kind: Workspace\nname: 5', 'Workspace config schema is invalid:\n'],
  ])('stops at a document that is not a valid workspace (%s)', async (name, workspace, expected) => {
    const { workspacePath } = await makeScenario(name, { workspace });

    expect(await verifyWorkspace(workspacePath)).toBe(1);

    expect(transcript().slice(1)).toEqual([
      { call: 'spinner.error', text: 'Validation failed.' },
      line('error', expected),
    ]);
  });

  it('reports a workspace file that cannot be read', async () => {
    expect(await verifyWorkspace(path.join(rootDir, 'absent.yaml'))).toBe(1);

    expect(transcript().slice(1)).toEqual([
      { call: 'spinner.error', text: 'Failed.' },
      line('error', 'Error verifying workspace: ENOENT'),
    ]);
  });
});
