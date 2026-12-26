import { describe, it, expect } from 'vitest';

import type { RawboxLock } from '@rawbox/runner';

import {
  describeMissingWorkspace,
  describePlugins,
  type DependencyResolution,
  type LockState,
} from '../src/commands/plugin/info-plan.js';
import { FAKE_PLUGIN } from './fake-plugin.js';
import { SLEEP_STEP, fakeStep, textOf, workflowFrom, workflowYaml } from './plan-fixtures.js';

// ---------------------------------------------------------------------------
// What `plugin info` says about plugins that were already looked up, with no
// disk and no install. `plugin-info.test.ts` covers the looking up.
// ---------------------------------------------------------------------------

const RULE = '-'.repeat(70);
const HASH = 'abcdef0123456789'.repeat(4);
const SLEEP_KEY = './time/sleep.definition.js';

function available(
  fields: Partial<Extract<DependencyResolution, { status: 'available' }>> = {},
  specifier = '^1.0.0',
): DependencyResolution {
  return {
    dependency: { plugin: FAKE_PLUGIN, specifier },
    envDir: '/ws/.rawbox/envs/1',
    status: 'available',
    entry: {
      name: FAKE_PLUGIN,
      specifier,
      resolved: '1.4.2',
      registryHash: HASH,
      registryPath: '/r.js',
    },
    contractKeySet: new Set([SLEEP_KEY]),
    ...fields,
  };
}

const UNAVAILABLE: DependencyResolution = {
  dependency: { plugin: FAKE_PLUGIN, specifier: '^1.0.0' },
  envDir: undefined,
  status: 'unavailable',
  reason: 'nothing there',
};

function locked(registryHash: string, specifier = '^1.0.0'): LockState {
  const lock: RawboxLock = {
    version: '1',
    dependencies: { [FAKE_PLUGIN]: { [specifier]: { resolved: '1.4.0', registryHash } } },
  };
  return { kind: 'present', lock };
}

function report(
  resolutionList: DependencyResolution[],
  lockState: LockState = locked(HASH),
  stepList: string[] = [SLEEP_STEP],
): { lineList: string[]; hasProblem: boolean } {
  const { lineList, hasProblem } = describePlugins({
    workflow: workflowFrom(workflowYaml({ stepList })),
    workflowPath: 'main.yaml',
    resolutionList,
    lockState,
    workspaceDirectory: '/ws',
  });
  return { lineList: textOf(lineList), hasProblem };
}

describe('describePlugins', () => {
  it('prints one aligned block for an installed, locked plugin, and nothing else', () => {
    expect(report([available()])).toEqual({
      hasProblem: false,
      lineList: [
        `message: 📦 Required Plugins for workflow "sleep-workflow":\n${RULE}`,
        [
          `message: Package:       ${FAKE_PLUGIN}`,
          'Env:           /ws/.rawbox/envs/1',
          'Specifier:     ^1.0.0            (resolved: 1.4.2)',
          'Status:        ✅ Installed & Compiled',
          'Registry Hash: abcdef012345…     (rawbox.lock: ✅ matches)',
          'Operations:    1 step referenced (time/sleep ✅)',
          RULE,
        ].join('\n'),
      ],
    });
  });

  it('keeps one space before the note of a specifier wider than its column', () => {
    const specifier = 'file:../plugins/a-long-directory';

    expect(report([available({}, specifier)]).lineList[1]).toContain(
      `Specifier:     ${specifier} (resolved: 1.4.2)`,
    );
  });

  it('reports an unavailable plugin, what the lock recorded for it, and how to install it', () => {
    const { lineList, hasProblem } = report([UNAVAILABLE]);

    expect(hasProblem).toBe(true);
    expect(lineList[1]).toBe(
      [
        `message: Package:       ${FAKE_PLUGIN}`,
        'Specifier:     ^1.0.0  (resolved: not installed; rawbox.lock records 1.4.0)',
        'Status:        ❌ Unavailable — see the diagnostic below',
        'Registry Hash: unavailable        (rawbox.lock: entry exists but nothing is installed to compare it with)',
        // Unmarked: with no registry, whether it provides them is unknown.
        'Operations:    1 step referenced (time/sleep)',
        RULE,
      ].join('\n'),
    );
    expect(lineList.slice(2)).toEqual([
      'error: nothing there',
      'error: This workflow will not resolve: 1 plugin(s) unavailable. Install with: ' +
        'npx rawbox-cli workspace setup <workspace file> [target folder].',
    ]);
  });

  it('refuses a lock mismatch, and says to re-lock', () => {
    const { lineList, hasProblem } = report([available()], locked('0'.repeat(64)));

    expect(hasProblem).toBe(true);
    expect(lineList[1]).toContain('(rawbox.lock: ❌ MISMATCH)');
    expect(lineList[2]).toContain(`error: rawbox.lock mismatch for plugin "${FAKE_PLUGIN}"`);
    expect(lineList[3]).toBe(
      'error: This workflow will not resolve: 1 rawbox.lock mismatch(es). Install with: ' +
        'npx rawbox-cli workspace setup <workspace file> [target folder], then re-lock with: ' +
        'npx rawbox-cli workflow lock main.yaml',
    );
  });

  it('refuses each operation the registry lacks, listing the ones it has', () => {
    const { lineList, hasProblem } = report([available()], locked(HASH), [
      SLEEP_STEP,
      fakeStep('time/slep', 'inputs: { ms: sleep_ms }'),
      fakeStep('time/slep', 'inputs: { ms: sleep_ms }'),
    ]);

    expect(hasProblem).toBe(true);
    expect(lineList[1]).toContain(
      'Operations:    3 steps referenced (time/sleep ✅, time/slep ❌ not in registry)',
    );
    expect(lineList.slice(2)).toEqual([
      `error: Plugin "${FAKE_PLUGIN}" (^1.0.0) has no operation "time/slep".\n` +
        '  Looked for contract "./time/slep.definition.js".\n' +
        `  This registry provides:\n    - ${SLEEP_KEY}`,
      expect.stringContaining('1 operation(s) missing from their registry'),
    ]);
  });

  it('counts every kind of problem in one sentence', () => {
    const other = { plugin: 'rawbox-plugin-other', specifier: '^1.0.0' };
    const { lineList } = report(
      [available({ contractKeySet: new Set() }), { ...UNAVAILABLE, dependency: other }],
      locked('0'.repeat(64)),
    );

    expect(lineList.at(-1)).toContain(
      'will not resolve: 1 plugin(s) unavailable, 1 rawbox.lock mismatch(es), ' +
        '1 operation(s) missing from their registry. ',
    );
  });

  it.each<[string, LockState, string]>([
    ['no entry', locked(HASH, '^9.0.0'), 'rawbox.lock: ⚠️ no entry — this package is unlocked'],
    ['no workspace', { kind: 'not-located' }, 'rawbox.lock: not located'],
  ])('treats a lock with %s as unlocked, not as a problem', (_what, lockState, note) => {
    const { lineList, hasProblem } = report([available()], lockState);

    expect(hasProblem).toBe(false);
    expect(lineList[1]).toContain(`(${note})`);
    expect(lineList).toHaveLength(2);
  });

  it('warns that an absent lock guarantees nothing, and how to create one', () => {
    const { lineList, hasProblem } = report([available()], { kind: 'absent' });

    expect(hasProblem).toBe(false);
    expect(lineList[1]).toContain('(rawbox.lock: absent — unlocked, no integrity guarantee)');
    expect(lineList.slice(2)).toEqual([
      'warn: No rawbox.lock in "/ws" — resolving whatever is installed, with no integrity ' +
        'guarantee. Create one with: npx rawbox-cli workflow lock main.yaml',
    ]);
  });

  it('explains a plugin\'s own typebox below its block, without failing', () => {
    const entry = { name: FAKE_PLUGIN, specifier: '^1.0.0', resolved: '1.4.2', registryHash: HASH, registryPath: '/r.js' };
    const { lineList, hasProblem } = report([
      available({ entry: { ...entry, typeboxVersionNote: 'two versions' } }),
    ]);

    expect(hasProblem).toBe(false);
    expect(lineList[1]).toContain('Typebox:       ℹ️ version note — see below');
    expect(lineList.slice(2)).toEqual(['message: two versions']);
  });

  it('renders specifierWarning as a non-failing warning below the block', () => {
    const entry = { name: FAKE_PLUGIN, specifier: 'latest', resolved: '1.4.2', registryHash: HASH, registryPath: '/r.js' };
    const { lineList, hasProblem } = report([
      available({
        dependency: { plugin: FAKE_PLUGIN, specifier: 'latest' },
        entry: { ...entry, specifierWarning: 'cannot check latest' },
      }),
    ]);

    expect(hasProblem).toBe(false);
    expect(lineList[1]).toContain('Warning:       ⚠️ specifier not verified — see below');
    expect(lineList.slice(2)).toEqual(['warn: cannot check latest']);
  });

  it('says a declared plugin no step uses is unused', () => {
    expect(report([available()], locked(HASH), []).lineList[1]).toContain(
      'Operations:    no steps reference this plugin',
    );
  });
});

describe('describeMissingWorkspace', () => {
  it('names where it looked and what goes unchecked', () => {
    const [line] = textOf([
      describeMissingWorkspace({ kind: 'not-found', searchedList: ['/a', '/b'], unreadableList: ['/c'] }),
    ]);

    expect(line).toBe(
      'warn: No "kind: Workspace" document found in:\n  - /a\n  - /b\nCould not read:\n  - /c\n' +
        'Reporting without a workspace context: packages resolve from the current directory and ' +
        'rawbox.lock cannot be located, so integrity is not checked. Pass --workspace <file> to include it.',
    );
  });
});
