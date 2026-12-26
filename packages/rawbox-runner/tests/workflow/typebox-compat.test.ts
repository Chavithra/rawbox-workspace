import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PLUGIN_SDK_PACKAGE_NAME,
  TYPEBOX_PACKAGE_NAME,
  resolveFrameworkPluginVersion,
  resolveFrameworkTypeboxVersion,
  resolvePackageVersionFrom,
  resolveTypeboxVersionFrom,
  resolveTypeboxVersionNote,
  typeboxVersionNote,
} from '../../src/workflow/typebox-compat.js';

let root: string;

/** Installs a fake package `name@version` under `<dir>/node_modules`. */
async function installFake(dir: string, name: string, version: string): Promise<void> {
  const packageDir = path.join(dir, 'node_modules', ...name.split('/'));
  await fs.mkdir(packageDir, { recursive: true });
  await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name, version, main: 'index.js' }));
  await fs.writeFile(path.join(packageDir, 'index.js'), 'module.exports = {};\n');
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-typebox-compat-'));
  await installFake(path.join(root, 'has-typebox'), 'typebox', '0.0.1');
  await installFake(path.join(root, 'has-typebox', 'plugin', 'deep'), 'other', '2.0.0');
  await fs.mkdir(path.join(root, 'bare'), { recursive: true });
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('resolvePackageVersionFrom', () => {
  it('reads the version of the copy the anchor directory resolves, walking up node_modules', async () => {
    const anchor = path.join(root, 'has-typebox', 'plugin', 'deep');

    expect(await resolvePackageVersionFrom(anchor, 'typebox')).toBe('0.0.1');
    expect(await resolvePackageVersionFrom(anchor, 'other')).toBe('2.0.0');
  });

  it('resolves a relative anchor against the cwd', async () => {
    const anchor = path.relative(process.cwd(), path.join(root, 'has-typebox'));

    expect(await resolvePackageVersionFrom(anchor, 'typebox')).toBe('0.0.1');
  });

  it('is undefined, not a throw, for a package its chain does not hold', async () => {
    expect(await resolvePackageVersionFrom(path.join(root, 'bare'), 'no-such-package-xyz')).toBeUndefined();
  });
});

describe('resolveTypeboxVersionFrom', () => {
  it('asks for typebox specifically', async () => {
    expect(TYPEBOX_PACKAGE_NAME).toBe('typebox');
    expect(await resolveTypeboxVersionFrom(path.join(root, 'has-typebox'))).toBe('0.0.1');
  });
});

describe('framework versions', () => {
  it('resolves the framework typebox and plugin SDK from the install, as semver strings', async () => {
    expect(PLUGIN_SDK_PACKAGE_NAME).toBe('@rawbox/plugin');
    expect(await resolveFrameworkTypeboxVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(await resolveFrameworkPluginVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('typeboxVersionNote', () => {
  it('says nothing when the versions agree', () => {
    expect(typeboxVersionNote('acme', '1.3.9', '1.3.9')).toBeUndefined();
  });

  it('states both versions, and only that, when they differ', () => {
    expect(typeboxVersionNote('acme', '0.9.0', '1.3.9')).toBe(
      'plugin "acme" resolves typebox 0.9.0; @rawbox/plugin resolves 1.3.9.',
    );
  });
});

describe('resolveTypeboxVersionNote', () => {
  it('pairs the plugin copy with the framework copy when they differ', async () => {
    const frameworkVersion = (await resolveFrameworkTypeboxVersion())!;

    expect(await resolveTypeboxVersionNote('acme', path.join(root, 'has-typebox'))).toBe(
      `plugin "acme" resolves typebox 0.0.1; @rawbox/plugin resolves ${frameworkVersion}.`,
    );
  });

  it('says nothing for a plugin with no typebox of its own', async () => {
    expect(
      await resolveTypeboxVersionNote('acme', path.join(root, 'bare', 'x')),
    ).toBeUndefined();
  });
});
