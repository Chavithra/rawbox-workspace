import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  checkPluginSpecifier,
  isResolvedInsideEnv,
} from '../../src/workflow/specifier-match.js';

describe('checkPluginSpecifier', () => {
  it.each([
    ['1.0.0', '1.0.0'],
    ['v1.0.0', '1.0.0'],
    ['^1.0.0', '1.4.2'],
    ['~1.2.0', '1.2.9'],
    ['>=1.0.0 <2.0.0', '1.9.9'],
    ['*', '0.1.0'],
    ['1.x', '1.5.0'],
    ['^1.0.0-alpha.1', '1.0.0-alpha.2'],
    ['  ^1.0.0  ', '1.0.0'],
  ])('satisfies %s with installed version %s', (declared, installed) => {
    expect(checkPluginSpecifier(declared, installed)).toEqual({
      kind: 'satisfied',
      installedVersion: installed,
    });
  });

  it.each([
    ['^2.0.0', '1.0.0'],
    ['1.2.3', '1.2.4'],
    ['~1.2.0', '1.3.0'],
    ['^1.0.0', undefined],
    ['^1.0.0', 'not-a-semver'],
    ['^1.0.0', ''],
  ])('rejects %s when installed version is %s', (declared, installed) => {
    expect(checkPluginSpecifier(declared, installed)).toEqual({
      kind: 'mismatch',
      declaredSpecifier: declared.trim(),
      installedVersion: installed,
    });
  });

  it.each([
    'file:./plugins/a',
    'file:/abs/a',
    'git+https://github.com/org/repo.git',
    'github:org/repo',
    'https://example.com/a.tgz',
    'latest',
    'next',
    'npm:other@^1.0.0',
    'workspace:*',
    '',
    '   ',
  ])('marks %j as uncomparable', (declared) => {
    expect(checkPluginSpecifier(declared, '1.0.0')).toEqual({
      kind: 'uncomparable',
      declaredSpecifier: declared.trim(),
      installedVersion: '1.0.0',
    });
  });
});

describe('isResolvedInsideEnv', () => {
  let root: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-specifier-env-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('returns false when envDir is undefined', async () => {
    const filePath = path.join(root, 'outside.js');
    await fs.writeFile(filePath, '');
    expect(await isResolvedInsideEnv(undefined, 'some-plugin', filePath)).toBe(false);
  });

  it('returns true for a regular package installed inside envDir', async () => {
    const envDir = path.join(root, 'regular-env');
    const entry = path.join(envDir, 'node_modules', 'some-plugin', 'contract-registry.js');
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, '');

    expect(await isResolvedInsideEnv(envDir, 'some-plugin', entry)).toBe(true);
  });

  it('returns true for a scoped package installed inside envDir', async () => {
    const envDir = path.join(root, 'scoped-env');
    const entry = path.join(envDir, 'node_modules', '@acme', 'plugin', 'dist', 'contract-registry.js');
    await fs.mkdir(path.dirname(entry), { recursive: true });
    await fs.writeFile(entry, '');

    expect(await isResolvedInsideEnv(envDir, '@acme/plugin', entry)).toBe(true);
  });

  it('returns true for a symlinked file: package installed inside envDir', async () => {
    const sourceDir = path.join(root, 'local-plugin-src');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'contract-registry.js'), '');

    const envDir = path.join(root, 'symlink-env');
    const envNodeModules = path.join(envDir, 'node_modules');
    await fs.mkdir(envNodeModules, { recursive: true });
    await fs.symlink(sourceDir, path.join(envNodeModules, 'local-plugin'));

    const resolvedViaSource = path.join(sourceDir, 'contract-registry.js');
    expect(await isResolvedInsideEnv(envDir, 'local-plugin', resolvedViaSource)).toBe(true);
  });

  it('returns false when Node walked up to a parent node_modules', async () => {
    const parent = path.join(root, 'parent-walkup');
    const envDir = path.join(parent, 'envs', '0123456789abcdef');
    await fs.mkdir(envDir, { recursive: true });

    const parentEntry = path.join(parent, 'node_modules', 'hoisted-plugin', 'contract-registry.js');
    await fs.mkdir(path.dirname(parentEntry), { recursive: true });
    await fs.writeFile(parentEntry, '');

    expect(await isResolvedInsideEnv(envDir, 'hoisted-plugin', parentEntry)).toBe(false);
  });

  it('handles sibling and nested names starting with ".." accurately', async () => {
    const envDir = path.join(root, 'dotdot-env');
    const pkgDir = path.join(envDir, 'node_modules', 'dotdot-plugin');
    await fs.mkdir(pkgDir, { recursive: true });

    const insideDotDot = path.join(pkgDir, '..foo');
    await fs.writeFile(insideDotDot, '');
    expect(await isResolvedInsideEnv(envDir, 'dotdot-plugin', insideDotDot)).toBe(true);

    const siblingDir = path.join(envDir, 'node_modules', 'dotdot-plugin-other');
    await fs.mkdir(siblingDir, { recursive: true });
    const outsideSibling = path.join(siblingDir, 'contract-registry.js');
    await fs.writeFile(outsideSibling, '');
    expect(await isResolvedInsideEnv(envDir, 'dotdot-plugin', outsideSibling)).toBe(false);
  });
});
