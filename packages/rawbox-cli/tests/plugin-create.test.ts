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
import { spawnSync } from 'node:child_process';
import * as p from '@clack/prompts';

import { createWorkspace } from '../src/commands/workspace/create.js';
import { createPlugin } from '../src/commands/plugin/create.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: vi.fn(() => ({ status: 1 })),
}));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = path.join(__dirname, 'temp-plugin-create-test');
const originalCwd = process.cwd();

let exitCode: number | undefined;

beforeEach(() => {
  exitCode = undefined;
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
    exitCode = await createWorkspace({ name: 'ws-with-plugin', skills: false });

    const wsDir = path.join(tempDir, 'ws-with-plugin');
    process.chdir(wsDir);
    exitCode = await createPlugin({ name: 'rawbox-plugin-custom', install: false });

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
    exitCode = await createWorkspace({
      name: 'ws-with-registry',
      registry: 'http://localhost:4873',
      skills: false,
    });

    const wsDir = path.join(tempDir, 'ws-with-registry');
    process.chdir(wsDir);
    exitCode = await createPlugin({ name: 'rawbox-plugin-reg', install: false });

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
    exitCode = await createWorkspace({
      name: 'ws-multi-plugin',
      registry: 'http://localhost:4873',
      skills: false,
    });

    const wsDir = path.join(tempDir, 'ws-multi-plugin');
    process.chdir(wsDir);
    exitCode = await createPlugin({ name: 'rawbox-plugin-first', install: false });

    const pluginsPkgPath = path.join(wsDir, 'plugins', 'package.json');
    const customizedPkg = JSON.parse(await fs.readFile(pluginsPkgPath, 'utf-8'));
    customizedPkg.scripts.custom = 'echo keep-me';
    await fs.writeFile(pluginsPkgPath, `${JSON.stringify(customizedPkg, null, 2)}\n`, 'utf-8');

    const updatedNpmrc = '# updated registry\n@rawbox:registry=https://registry.example.com\n';
    await fs.writeFile(path.join(wsDir, '.npmrc'), updatedNpmrc, 'utf-8');

    exitCode = await createPlugin({ name: '@acme/rawbox-plugin-extra', install: false });

    await expect(
      fs.access(path.join(wsDir, 'plugins', '@acme', 'rawbox-plugin-extra', 'package.json')),
    ).resolves.toBeUndefined();
    expect(JSON.parse(await fs.readFile(pluginsPkgPath, 'utf-8')).scripts.custom).toBe('echo keep-me');
    expect(await fs.readFile(path.join(wsDir, 'plugins', '.npmrc'), 'utf-8')).toBe(updatedNpmrc);
  });

  it('initializes `plugins/package.json`, syncs `../.npmrc`, and scaffolds into `./<name>/` when run inside `<workspace>/plugins/`', async () => {
    process.chdir(tempDir);
    exitCode = await createWorkspace({
      name: 'ws-from-plugins-dir',
      registry: 'http://localhost:4873',
      skills: false,
    });

    const wsDir = path.join(tempDir, 'ws-from-plugins-dir');
    const pluginsDir = path.join(wsDir, 'plugins');
    process.chdir(pluginsDir);
    exitCode = await createPlugin({ name: 'rawbox-plugin-nested', install: false });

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

    exitCode = await createPlugin({ name: 'rawbox-plugin-standalone', install: false });

    await expect(
      fs.access(path.join(standaloneRoot, 'rawbox-plugin-standalone', 'package.json')),
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(standaloneRoot, 'plugins')),
    ).rejects.toThrow();
  });

  it('exits 1 without claiming completion when npm install fails', async () => {
    const installRoot = path.join(tempDir, 'install-fails-root');
    await fs.mkdir(installRoot, { recursive: true });
    process.chdir(installRoot);

    exitCode = await createPlugin({ name: 'rawbox-plugin-install-fails', install: true });

    expect(exitCode).toBe(1);
  });

  it('rejects invalid plugin names without creating a directory', async () => {
    const badRoot = path.join(tempDir, 'bad-name-root');
    await fs.mkdir(badRoot, { recursive: true });
    process.chdir(badRoot);

    exitCode = await createPlugin({ name: 'not-a-rawbox-plugin', install: false });

    expect(exitCode).toBe(1);
    await expect(
      fs.access(path.join(badRoot, 'not-a-rawbox-plugin')),
    ).rejects.toThrow();
  });
});

describe('plugin create — where npm install runs', () => {
  function installCalls(): Array<{ command: unknown; args: unknown; cwd: unknown }> {
    return vi.mocked(spawnSync).mock.calls.map(([command, args, options]) => ({
      command,
      args,
      cwd: (options as { cwd?: unknown } | undefined)?.cwd,
    }));
  }

  it('installs in the new plugin directory outside a workspace and a monorepo, and succeeds', async () => {
    const root = path.join(tempDir, 'install-standalone');
    await fs.mkdir(root, { recursive: true });
    process.chdir(root);
    vi.mocked(spawnSync).mockClear();
    vi.mocked(spawnSync).mockReturnValueOnce({ status: 0 } as never);

    exitCode = await createPlugin({ name: 'rawbox-plugin-standalone-install', install: true });

    expect(exitCode).toBe(0);
    expect(installCalls()).toEqual([
      { command: 'npm', args: ['install'], cwd: path.join(await fs.realpath(root), 'rawbox-plugin-standalone-install') },
    ]);
  });

  it('installs once at the npm monorepo root when run there', async () => {
    const root = path.join(tempDir, 'install-monorepo');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
    process.chdir(root);
    vi.mocked(spawnSync).mockClear();
    vi.mocked(spawnSync).mockReturnValueOnce({ status: 0 } as never);

    exitCode = await createPlugin({ name: 'rawbox-plugin-mono-install', install: true });

    expect(exitCode).toBe(0);
    expect(installCalls().map((call) => call.cwd)).toEqual([await fs.realpath(root)]);
  });

  it('installs in the workspace\'s plugins/ directory inside a workspace, and prints the build hint', async () => {
    const root = path.join(tempDir, 'install-workspace');
    await fs.mkdir(root, { recursive: true });
    process.chdir(root);
    await createWorkspace({ name: 'ws-for-install' });
    process.chdir(path.join(root, 'ws-for-install'));
    vi.mocked(spawnSync).mockClear();
    vi.mocked(spawnSync).mockReturnValueOnce({ status: 0 } as never);

    exitCode = await createPlugin({ name: '@acme/rawbox-plugin-scoped', install: true });

    expect(exitCode).toBe(0);
    expect(installCalls().map((call) => call.cwd)).toEqual([path.join(await fs.realpath(root), 'ws-for-install', 'plugins')]);
    expect(p.log.info).toHaveBeenLastCalledWith(expect.stringContaining('specifier: "file:./plugins/@acme/rawbox-plugin-scoped"'));
  });

  it('does not run npm install when install is false', async () => {
    const root = path.join(tempDir, 'install-skipped');
    await fs.mkdir(root, { recursive: true });
    process.chdir(root);
    vi.mocked(spawnSync).mockClear();

    exitCode = await createPlugin({ name: 'rawbox-plugin-no-install', install: false });

    expect(exitCode).toBe(0);
    expect(installCalls()).toEqual([]);
  });
});
