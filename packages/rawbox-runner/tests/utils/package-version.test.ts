import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { readPackageVersionByWalkUp } from '../../src/utils/package-version.js';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-package-version-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('readPackageVersionByWalkUp', () => {
  it('finds the nearest package.json naming the package, above a dist/ entry', async () => {
    const packageDir = path.join(root, 'node_modules', 'pkg');
    await fs.mkdir(path.join(packageDir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: 'pkg', version: '2.1.0' }));

    expect(await readPackageVersionByWalkUp(path.join(packageDir, 'dist', 'index.js'), 'pkg')).toBe('2.1.0');
  });

  it('declines to answer when a package.json on the way up is malformed', async () => {
    // An outer package.json naming the same package must not stand in for
    // the broken one that actually belongs to the resolved file.
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'pkg', version: '9.9.9' }));
    const packageDir = path.join(root, 'nested');
    await fs.mkdir(path.join(packageDir, 'dist'), { recursive: true });
    await fs.writeFile(path.join(packageDir, 'package.json'), '{oops');

    expect(await readPackageVersionByWalkUp(path.join(packageDir, 'dist', 'index.js'), 'pkg')).toBeUndefined();
  });
});
