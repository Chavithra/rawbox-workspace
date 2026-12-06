import { describe, it, expect } from 'vitest';
import path from 'node:path';

import {
  DEPENDENCY_ENVS_DIRNAME,
  DEPENDENCY_ENV_HASH_PATTERN,
  canonicalLockSpecifier,
  collectWorkflowDependencies,
  dependencyEnvHash,
  groupDependencyEnvs,
  normalizeDependencySpecifier,
  resolveDependencyEnvDir,
} from '../../src/workflow/dependency-env.js';
import type { Workflow } from '../../src/workflow/workflow-types.js';

const WORKSPACE_DIR = path.resolve('/ws/project');
const TARGET_FOLDER = path.join(WORKSPACE_DIR, '.rawbox');

function makeStep(plugin: string, specifier: string): Workflow['steps'][number] {
  return {
    plugin,
    specifier,
    operation: 'time/sleep',
  };
}

describe('normalizeDependencySpecifier', () => {
  it('resolves a relative `file:` specifier against the base directory', () => {
    expect(normalizeDependencySpecifier('file:../plugins/a', WORKSPACE_DIR)).toBe(
      `file:${path.resolve(WORKSPACE_DIR, '../plugins/a')}`,
    );
  });

  it('trims, and passes every non-`file:` form through', () => {
    expect(normalizeDependencySpecifier('  ^1.2.0 ', WORKSPACE_DIR)).toBe('^1.2.0');
    expect(normalizeDependencySpecifier('git+https://example.com/a.git', WORKSPACE_DIR)).toBe(
      'git+https://example.com/a.git',
    );
  });

  it('never re-resolves an absolute `file:` specifier', () => {
    const absolute = path.resolve('/elsewhere/plugin');
    expect(normalizeDependencySpecifier(`file:${absolute}`, WORKSPACE_DIR)).toBe(
      `file:${absolute}`,
    );
  });
});

describe('canonicalLockSpecifier', () => {
  it('keeps relative `file:` paths relative, slash-normalized', () => {
    expect(canonicalLockSpecifier('file:./plugins/a/')).toBe('file:plugins/a');
    expect(canonicalLockSpecifier('file:plugins/a')).toBe('file:plugins/a');
    expect(canonicalLockSpecifier('file:plugins\\a')).toBe('file:plugins/a');
    expect(canonicalLockSpecifier('file:../x/')).toBe('file:../x');
    expect(canonicalLockSpecifier(' ^1.0.0 ')).toBe('^1.0.0');
  });

  it('is the same key whatever directory the workspace is checked out in', () => {
    const specifier = 'file:./plugins/a';
    const lockKey = canonicalLockSpecifier(specifier);
    expect(canonicalLockSpecifier(specifier)).toBe(lockKey);
    expect(lockKey).not.toContain(WORKSPACE_DIR);
    expect(normalizeDependencySpecifier(specifier, '/checkout/one')).not.toBe(
      normalizeDependencySpecifier(specifier, '/checkout/two'),
    );
  });
});

describe('collectWorkflowDependencies', () => {
  it('deduplicates identical `(plugin, canonicalSpecifier)` pairs in first-seen order', () => {
    const collected = collectWorkflowDependencies({
      steps: [
        makeStep('plugin-a', ' ^1.0.0 '),
        makeStep('plugin-b', 'file:./local/'),
        makeStep('plugin-a', '^1.0.0'),
        makeStep('plugin-b', 'file:local'),
        makeStep('plugin-a', '^2.0.0'),
      ],
    });

    expect(collected).toEqual([
      { plugin: 'plugin-a', specifier: '^1.0.0' },
      { plugin: 'plugin-b', specifier: 'file:./local/' },
      { plugin: 'plugin-a', specifier: '^2.0.0' },
    ]);
  });

  it('returns an empty list for a workflow with no steps', () => {
    expect(collectWorkflowDependencies({ steps: [] })).toEqual([]);
  });
});

describe('dependencyEnvHash', () => {
  it('is 16 lower-case hex characters', () => {
    expect(dependencyEnvHash({ plugin: 'a', specifier: '^1.0.0' })).toMatch(
      DEPENDENCY_ENV_HASH_PATTERN,
    );
  });

  it('gives equivalent `file:` specifiers one hash', () => {
    const forms = ['file:./a/', 'file:a', `file:${path.join(WORKSPACE_DIR, 'a')}`];
    const hashes = new Set(
      forms.map((specifier) => dependencyEnvHash({ plugin: 'p', specifier }, WORKSPACE_DIR)),
    );
    expect(hashes.size).toBe(1);
  });

  it('changes when specifier or package changes', () => {
    const base = dependencyEnvHash({ plugin: 'a', specifier: '^1.0.0' });
    expect(dependencyEnvHash({ plugin: 'a', specifier: '^2.0.0' })).not.toBe(base);
    expect(dependencyEnvHash({ plugin: 'b', specifier: '^1.0.0' })).not.toBe(base);
  });
});

describe('resolveDependencyEnvDir', () => {
  it('returns `<targetFolder>/envs/<16 hex>`', () => {
    const dep = { plugin: 'a', specifier: '^1.0.0' };
    const envDir = resolveDependencyEnvDir(TARGET_FOLDER, dep);
    expect(path.dirname(envDir)).toBe(path.join(TARGET_FOLDER, DEPENDENCY_ENVS_DIRNAME));
    expect(path.basename(envDir)).toMatch(DEPENDENCY_ENV_HASH_PATTERN);
    expect(path.basename(envDir)).toBe(dependencyEnvHash(dep));
  });
});

describe('groupDependencyEnvs', () => {
  it('merges identical `(plugin, specifier)` pairs across workflows and splits different ones', () => {
    const groups = groupDependencyEnvs(
      TARGET_FOLDER,
      [
        {
          path: './a.yaml',
          dependencies: [
            { plugin: 'x', specifier: '^0.1.0' },
            { plugin: 'y', specifier: '^1.0.0' },
          ],
        },
        {
          path: './b.yaml',
          dependencies: [
            { plugin: 'x', specifier: ' ^0.1.0' },
            { plugin: 'x', specifier: '^0.1.0' },
          ],
        },
        {
          path: './c.yaml',
          dependencies: [{ plugin: 'x', specifier: '^0.2.0' }],
        },
      ],
      WORKSPACE_DIR,
    );

    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({
      plugin: 'x',
      specifier: '^0.1.0',
      workflowPathList: ['./a.yaml', './b.yaml'],
    });
    expect(groups[1]).toMatchObject({
      plugin: 'y',
      specifier: '^1.0.0',
      workflowPathList: ['./a.yaml'],
    });
    expect(groups[2]).toMatchObject({
      plugin: 'x',
      specifier: '^0.2.0',
      workflowPathList: ['./c.yaml'],
    });
    expect(groups[0]?.hash).not.toBe(groups[2]?.hash);
    expect(groups[2]?.envDir).toBe(
      resolveDependencyEnvDir(TARGET_FOLDER, { plugin: 'x', specifier: '^0.2.0' }, WORKSPACE_DIR),
    );
  });

  it('skips workflows with no dependencies', () => {
    expect(
      groupDependencyEnvs(TARGET_FOLDER, [{ path: './empty.yaml', dependencies: [] }]),
    ).toEqual([]);
  });
});
