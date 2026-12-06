import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';

import { createWorkspace } from '../src/commands/workspace/create.js';
import { createPlugin } from '../src/commands/plugin/create.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = path.join(__dirname, 'temp-plugin-create-test');
const originalCwd = process.cwd();

let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  exitSpy = vi
    .spyOn(process, 'exit')
    .mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
  vi.spyOn(p.log, 'info').mockImplementation(() => undefined);
  vi.spyOn(p.log, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
});

beforeAll(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.mkdir(tempDir, { recursive: true });
});

afterAll(async () => {
  process.chdir(originalCwd);
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('plugin create — workspace-aware placement', () => {
  it('scaffolds into ./plugins/<name>/ and initializes `plugins/package.json` when run inside a workspace root', async () => {
    process.chdir(tempDir);
    await createWorkspace({ name: 'ws-with-plugin', skills: false });

    const wsDir = path.join(tempDir, 'ws-with-plugin');
    process.chdir(wsDir);
    await createPlugin({ name: 'rawbox-plugin-custom', install: false });

    const pluginsPkg = JSON.parse(
      await fs.readFile(path.join(wsDir, 'plugins', 'package.json'), 'utf-8'),
    );
    expect(pluginsPkg).toEqual({
      name: 'rawbox-workspace-plugins',
      version: '1.0.0',
      private: true,
      workspaces: ['rawbox-plugin-*', '@*/rawbox-plugin-*'],
      scripts: {
        build: 'npm run build --workspaces --if-present',
        test: 'npm run test --workspaces --if-present',
        'type-check': 'npm run type-check --workspaces --if-present',
        lint: 'npm run lint --workspaces --if-present',
      },
    });

    const pluginDir = path.join(wsDir, 'plugins', 'rawbox-plugin-custom');
    for (const rel of [
      'package.json',
      'tsconfig.json',
      'src/contract-registry.ts',
      'src/operations/hello-world.definition.ts',
      'tests/hello-world.test.ts',
    ]) {
      await expect(fs.access(path.join(pluginDir, rel))).resolves.toBeUndefined();
    }
    await expect(fs.access(path.join(wsDir, 'plugins', '.npmrc'))).rejects.toThrow();
    await expect(fs.access(path.join(pluginDir, '.npmrc'))).rejects.toThrow();
  });

  it('copies workspace .npmrc to `./plugins/.npmrc` (and not into each plugin) when present', async () => {
    process.chdir(tempDir);
    await createWorkspace({
      name: 'ws-with-registry',
      registry: 'http://localhost:4873',
      skills: false,
    });

    const wsDir = path.join(tempDir, 'ws-with-registry');
    process.chdir(wsDir);
    await createPlugin({ name: 'rawbox-plugin-reg', install: false });

    const wsNpmrc = await fs.readFile(path.join(wsDir, '.npmrc'), 'utf-8');
    const pluginsNpmrc = await fs.readFile(
      path.join(wsDir, 'plugins', '.npmrc'),
      'utf-8',
    );
    expect(pluginsNpmrc).toBe(wsNpmrc);
    await expect(
      fs.access(path.join(wsDir, 'plugins', 'rawbox-plugin-reg', '.npmrc')),
    ).rejects.toThrow();
  });

  it('supports scoped plugins, preserves existing `plugins/package.json` edits, and refreshes `plugins/.npmrc`', async () => {
    process.chdir(tempDir);
    await createWorkspace({
      name: 'ws-multi-plugin',
      registry: 'http://localhost:4873',
      skills: false,
    });

    const wsDir = path.join(tempDir, 'ws-multi-plugin');
    process.chdir(wsDir);
    await createPlugin({ name: 'rawbox-plugin-first', install: false });

    const pluginsPkgPath = path.join(wsDir, 'plugins', 'package.json');
    const customizedPkg = JSON.parse(await fs.readFile(pluginsPkgPath, 'utf-8'));
    customizedPkg.scripts.custom = 'echo keep-me';
    await fs.writeFile(pluginsPkgPath, `${JSON.stringify(customizedPkg, null, 2)}\n`, 'utf-8');

    const updatedNpmrc = '# updated registry\n@rawbox:registry=https://registry.example.com\n';
    await fs.writeFile(path.join(wsDir, '.npmrc'), updatedNpmrc, 'utf-8');

    await createPlugin({ name: '@acme/rawbox-plugin-extra', install: false });

    await expect(
      fs.access(path.join(wsDir, 'plugins', '@acme', 'rawbox-plugin-extra', 'package.json')),
    ).resolves.toBeUndefined();
    expect(JSON.parse(await fs.readFile(pluginsPkgPath, 'utf-8')).scripts.custom).toBe('echo keep-me');
    expect(await fs.readFile(path.join(wsDir, 'plugins', '.npmrc'), 'utf-8')).toBe(updatedNpmrc);
  });

  it('initializes `plugins/package.json`, syncs `../.npmrc`, and scaffolds into `./<name>/` when run inside `<workspace>/plugins/`', async () => {
    process.chdir(tempDir);
    await createWorkspace({
      name: 'ws-from-plugins-dir',
      registry: 'http://localhost:4873',
      skills: false,
    });

    const wsDir = path.join(tempDir, 'ws-from-plugins-dir');
    const pluginsDir = path.join(wsDir, 'plugins');
    process.chdir(pluginsDir);
    await createPlugin({ name: 'rawbox-plugin-nested', install: false });

    await expect(fs.access(path.join(pluginsDir, 'package.json'))).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(pluginsDir, 'rawbox-plugin-nested', 'package.json')),
    ).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(pluginsDir, '.npmrc'), 'utf-8')).toBe(
      await fs.readFile(path.join(wsDir, '.npmrc'), 'utf-8'),
    );
  });

  it('scaffolds into ./<name>/ directly without `plugins/package.json` when run outside a workspace', async () => {
    const standaloneRoot = path.join(tempDir, 'standalone-root');
    await fs.mkdir(standaloneRoot, { recursive: true });
    process.chdir(standaloneRoot);

    await createPlugin({ name: 'rawbox-plugin-standalone', install: false });

    await expect(
      fs.access(path.join(standaloneRoot, 'rawbox-plugin-standalone', 'package.json')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(standaloneRoot, 'plugins')),
    ).rejects.toThrow();
  });

  it('rejects invalid plugin names without creating a directory', async () => {
    const badRoot = path.join(tempDir, 'bad-name-root');
    await fs.mkdir(badRoot, { recursive: true });
    process.chdir(badRoot);

    await expect(
      createPlugin({ name: 'not-a-rawbox-plugin', install: false }),
    ).rejects.toThrow('process.exit');

    expect(exitSpy).toHaveBeenCalledWith(1);
    await expect(
      fs.access(path.join(badRoot, 'not-a-rawbox-plugin')),
    ).rejects.toThrow();
  });
});
