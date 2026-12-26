import { describe, it, expect, afterAll } from 'vitest';
import { execSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadAndValidateWorkflows,
  loadAndValidateWorkspace,
  resolveWorkspaceTargetFolder,
  setupDependencyEnv,
  setupWorkspace,
} from '../../src/tool/setup-workspace.js';
import {
  DEPENDENCY_ENV_READY_FILENAME,
  DEPENDENCY_ENV_SETUP_LOCK_FILENAME,
  PLUGINS_SETUP_LOCK_DIRNAME,
  dependencyEnvHash,
  resolveDependencyEnvDir,
  type PluginDependency,
} from '../../src/workflow/dependency-env.js';
import { acquireFileLock, releaseFileLock } from '../../src/utils/file-lock.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sandboxRoot = path.join(
  __dirname,
  'sandbox',
  `setup-workspace-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
);

function uniqueDir(label: string): string {
  return path.join(sandboxRoot, `${label}-${Math.floor(Math.random() * 1e6)}`);
}

async function mkdir(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

/** Writes a minimal, installable local plugin package.json into `dir`. */
async function writeFakePlugin(
  dir: string,
  name = 'fake-plugin-package',
  version = '1.0.0',
  extra: Record<string, unknown> = {},
): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, version, ...extra }, null, 2),
  );
}

/** Writes a fake package into a fresh directory and `npm pack`s it, returning the tarball path. */
async function packFakePackage(
  label: string,
  name: string,
  version: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const dir = await mkdir(uniqueDir(label));
  await writeFakePlugin(dir, name, version, extra);
  const tarballName = execSync('npm pack --quiet', { cwd: dir, encoding: 'utf-8' })
    .trim()
    .split(/\r?\n/)
    .pop()!;
  return path.join(dir, tarballName);
}

/** Resolves what `node_modules/<key>` points at after an npm install, or `undefined` if absent. */
async function realpathOfInstalled(rootDir: string, key: string): Promise<string | undefined> {
  try {
    return await fs.realpath(path.join(rootDir, 'node_modules', key));
  } catch {
    return undefined;
  }
}

/** `version` of the package installed at `<rootDir>/node_modules/<key>`. */
async function installedVersion(rootDir: string, key: string): Promise<string | undefined> {
  return fs
    .readFile(path.join(rootDir, 'node_modules', ...key.split('/'), 'package.json'), 'utf-8')
    .then((content) => (JSON.parse(content) as { version?: string }).version)
    .catch(() => undefined);
}

/** The env `setupDependencyEnv` installs `dependency` into. */
function envDirOf(
  targetDir: string,
  dependency: PluginDependency,
  workspaceDir: string,
): string {
  return resolveDependencyEnvDir(targetDir, dependency, workspaceDir);
}

/**
 * Writes `<workspaceDir>/workspace.json` plus one workflow per entry of
 * `workflows` under `<workspaceDir>/workflows/`, returning the workspace path.
 */
async function writeWorkspace(
  workspaceDir: string,
  workflows: Record<string, readonly PluginDependency[]>,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const workflowsDir = await mkdir(path.join(workspaceDir, 'workflows'));
  const workflowPathList: string[] = [];

  for (const [name, deps] of Object.entries(workflows)) {
    await fs.writeFile(
      path.join(workflowsDir, `${name}.workflow.json`),
      JSON.stringify(
        {
          kind: 'Workflow',
          formatVersion: '1.0',
          name,
          storage: { defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900 } },
          steps: deps.map((dep, index) => ({
            label: `step-${index}`,
            plugin: dep.plugin,
            specifier: dep.specifier,
            operation: 'op/test',
          })),
        },
        null,
        2,
      ),
    );
    workflowPathList.push(`./workflows/${name}.workflow.json`);
  }

  const workspacePath = path.join(workspaceDir, 'workspace.json');
  await fs.writeFile(
    workspacePath,
    JSON.stringify(
      { kind: 'Workspace', name: path.basename(workspaceDir), workflowPathList, ...extra },
      null,
      2,
    ),
  );
  return workspacePath;
}

afterAll(async () => {
  await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
});

describe('setupDependencyEnv', () => {
  it(
    'passes a non-file: specifier through unchanged and installs it via npm into its own env',
    async () => {
      const targetDir = await mkdir(uniqueDir('tarball-target'));
      const workspaceDir = await mkdir(uniqueDir('tarball-workspace'));

      const tarballPath = await packFakePackage(
        'tarball-plugin',
        '@rawbox/rawbox-plugin-default',
        '0.1.0',
      );

      const dep: PluginDependency = {
        plugin: '@rawbox/rawbox-plugin-default',
        specifier: tarballPath,
      };
      const result = await setupDependencyEnv(targetDir, dep, workspaceDir);
      expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);

      const envDir = envDirOf(targetDir, dep, workspaceDir);
      expect(result._unsafeUnwrap()).toBe(envDir);

      const pkg = JSON.parse(await fs.readFile(path.join(envDir, 'package.json'), 'utf-8'));
      expect(pkg).toEqual({
        name: `rawbox-env-${path.basename(envDir)}`,
        version: '1.0.0',
        type: 'module',
        private: true,
        dependencies: { [dep.plugin]: dep.specifier },
      });

      expect(await installedVersion(envDir, '@rawbox/rawbox-plugin-default')).toBe('0.1.0');
    },
    60_000,
  );

  it('rewrites a relative file: specifier to absolute, resolved against workspaceDir', async () => {
    const workspaceDir = await mkdir(uniqueDir('rel-workspace'));
    const targetDir = await mkdir(uniqueDir('rel-target'));

    const pluginDir = await mkdir(uniqueDir('rel-plugin'));
    await writeFakePlugin(pluginDir, 'local-plugin');

    const relativeSpecPath = path.relative(workspaceDir, pluginDir);
    const dep: PluginDependency = {
      plugin: 'local-plugin',
      specifier: `file:${relativeSpecPath}`,
    };

    const result = await setupDependencyEnv(targetDir, dep, workspaceDir);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const envDir = result._unsafeUnwrap();

    const pkg = JSON.parse(await fs.readFile(path.join(envDir, 'package.json'), 'utf-8'));
    expect(pkg.dependencies['local-plugin']).toBe(`file:${pluginDir}`);

    expect(await realpathOfInstalled(envDir, 'local-plugin')).toBe(await fs.realpath(pluginDir));
  });

  it('passes an absolute file: specifier through unchanged', async () => {
    const workspaceDir = await mkdir(uniqueDir('abs-workspace'));
    const targetDir = await mkdir(uniqueDir('abs-target'));

    const pluginDir = await mkdir(uniqueDir('abs-plugin'));
    await writeFakePlugin(pluginDir, 'local-plugin-abs');

    const absoluteSpec = `file:${pluginDir}`;
    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'local-plugin-abs', specifier: absoluteSpec },
      workspaceDir,
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const envDir = result._unsafeUnwrap();

    const pkg = JSON.parse(await fs.readFile(path.join(envDir, 'package.json'), 'utf-8'));
    expect(pkg.dependencies['local-plugin-abs']).toBe(absoluteSpec);
    expect(await realpathOfInstalled(envDir, 'local-plugin-abs')).toBe(await fs.realpath(pluginDir));
  });

  it('symlinks a file: plugin by default, keeping the local dev loop live', async () => {
    const workspaceDir = await mkdir(uniqueDir('link-workspace'));
    const targetDir = await mkdir(uniqueDir('link-target'));
    const pluginDir = await mkdir(uniqueDir('link-plugin'));
    await writeFakePlugin(pluginDir, 'link-plugin');

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'link-plugin', specifier: `file:${pluginDir}` },
      workspaceDir,
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);

    const installed = path.join(result._unsafeUnwrap(), 'node_modules', 'link-plugin');
    expect((await fs.lstat(installed)).isSymbolicLink()).toBe(true);
  }, 60_000);

  it('copies a file: plugin under --install-links, making the env portable', async () => {
    const workspaceDir = await mkdir(uniqueDir('copy-workspace'));
    const targetDir = await mkdir(uniqueDir('copy-target'));
    const pluginDir = await mkdir(uniqueDir('copy-plugin'));
    await writeFakePlugin(pluginDir, 'copy-plugin');

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'copy-plugin', specifier: `file:${pluginDir}` },
      workspaceDir,
      { installLinks: true },
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);

    const installed = path.join(result._unsafeUnwrap(), 'node_modules', 'copy-plugin');
    expect((await fs.lstat(installed)).isSymbolicLink()).toBe(false);
    expect(await fs.realpath(installed)).not.toBe(await fs.realpath(pluginDir));
  }, 60_000);

  it('never creates or modifies `<targetFolder>/package.json`', async () => {
    const workspaceDir = await mkdir(uniqueDir('untouched-manifest-workspace'));
    const pluginDir = await mkdir(uniqueDir('untouched-manifest-plugin'));
    await writeFakePlugin(pluginDir, 'untouched-plugin');
    const dep: PluginDependency = {
      plugin: 'untouched-plugin',
      specifier: `file:${pluginDir}`,
    };

    const bareTarget = await mkdir(uniqueDir('untouched-manifest-bare'));
    expect((await setupDependencyEnv(bareTarget, dep, workspaceDir)).isOk()).toBe(true);
    expect(await exists(path.join(bareTarget, 'package.json'))).toBe(false);

    const authoredTarget = await mkdir(uniqueDir('untouched-manifest-authored'));
    const authored = `${JSON.stringify(
      {
        name: 'authored-by-hand',
        version: '4.2.0',
        scripts: { test: 'vitest run' },
        dependencies: { 'kept-dependency': '^1.0.0' },
      },
      null,
      4,
    )}\n`;
    await fs.writeFile(path.join(authoredTarget, 'package.json'), authored);

    const result = await setupDependencyEnv(authoredTarget, dep, workspaceDir);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(await fs.readFile(path.join(authoredTarget, 'package.json'), 'utf-8')).toBe(authored);
    expect(await exists(path.join(authoredTarget, 'node_modules'))).toBe(false);
  }, 60_000);

  it('writes the ready marker only after a successful install, and removes a stale one first', async () => {
    const workspaceDir = await mkdir(uniqueDir('ready-workspace'));
    const targetDir = await mkdir(uniqueDir('ready-target'));
    const pluginDir = await mkdir(uniqueDir('ready-plugin'));
    await writeFakePlugin(pluginDir, 'ready-plugin');

    const dep: PluginDependency = {
      plugin: 'ready-plugin',
      specifier: `file:${pluginDir}`,
    };
    const envDir = (await setupDependencyEnv(targetDir, dep, workspaceDir))._unsafeUnwrap();
    const marker = JSON.parse(
      await fs.readFile(path.join(envDir, DEPENDENCY_ENV_READY_FILENAME), 'utf-8'),
    );
    expect(marker).toMatchObject({
      hash: path.basename(envDir),
      plugin: dep.plugin,
      specifier: dep.specifier,
      installLinks: false,
    });
    expect(typeof marker.installedAt).toBe('string');

    const failing: PluginDependency = { plugin: 'missing-plugin', specifier: '@@invalid spec@@' };
    const failingEnvDir = envDirOf(targetDir, failing, workspaceDir);
    await mkdir(failingEnvDir);
    await fs.writeFile(path.join(failingEnvDir, DEPENDENCY_ENV_READY_FILENAME), '{}');

    const failed = await setupDependencyEnv(targetDir, failing, workspaceDir);
    expect(failed.isErr()).toBe(true);
    expect(await exists(path.join(failingEnvDir, DEPENDENCY_ENV_READY_FILENAME))).toBe(false);
  }, 120_000);
});

describe('setupWorkspace', () => {
  it('installs distinct `(plugin, specifier)` pairs into one env each and deduplicates overlaps across workflows', async () => {
    const workspaceDir = await mkdir(uniqueDir('split-workspace'));
    const targetDir = await mkdir(uniqueDir('split-target'));

    const pluginADir = await mkdir(uniqueDir('split-plugin-a'));
    await writeFakePlugin(pluginADir, 'plugin-a');
    const pluginBDir = await mkdir(uniqueDir('split-plugin-b'));
    await writeFakePlugin(pluginBDir, 'plugin-b');

    const depA: PluginDependency = {
      plugin: 'plugin-a',
      specifier: `file:${path.relative(workspaceDir, pluginADir)}`,
    };
    const depB: PluginDependency = {
      plugin: 'plugin-b',
      specifier: `file:${path.relative(workspaceDir, pluginBDir)}`,
    };
    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-a': [depA],
      'workflow-b': [depA, depB],
    });

    const result = await setupWorkspace(workspacePath, targetDir);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const { envs, targetFolder } = result._unsafeUnwrap();

    expect(targetFolder).toBe(path.resolve(targetDir));
    expect(envs.map((env) => env.envDir)).toEqual([
      envDirOf(targetDir, depA, workspaceDir),
      envDirOf(targetDir, depB, workspaceDir),
    ]);
    expect(envs.map((env) => env.workflowPathList)).toEqual([
      ['./workflows/workflow-a.workflow.json', './workflows/workflow-b.workflow.json'],
      ['./workflows/workflow-b.workflow.json'],
    ]);

    expect(await realpathOfInstalled(envs[0]!.envDir, 'plugin-a')).toBe(await fs.realpath(pluginADir));
    expect(await realpathOfInstalled(envs[0]!.envDir, 'plugin-b')).toBeUndefined();
    expect(await realpathOfInstalled(envs[1]!.envDir, 'plugin-b')).toBe(await fs.realpath(pluginBDir));
  }, 60_000);

  it('installs two specifiers of one package side by side, even inside one workflow', async () => {
    const workspaceDir = await mkdir(uniqueDir('two-versions-workspace'));
    const targetDir = await mkdir(uniqueDir('two-versions-target'));

    const v1Dir = await mkdir(path.join(workspaceDir, 'plugins', 'v1'));
    await writeFakePlugin(v1Dir, 'shared-plugin', '1.0.0');
    const v2Dir = await mkdir(path.join(workspaceDir, 'plugins', 'v2'));
    await writeFakePlugin(v2Dir, 'shared-plugin', '2.0.0');

    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-both': [
        { plugin: 'shared-plugin', specifier: 'file:./plugins/v1' },
        { plugin: 'shared-plugin', specifier: 'file:./plugins/v2' },
      ],
    });

    const result = await setupWorkspace(workspacePath, targetDir);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const { envs } = result._unsafeUnwrap();

    expect(envs).toHaveLength(2);
    expect(envs[0]!.hash).not.toBe(envs[1]!.hash);
    expect(await installedVersion(envs[0]!.envDir, 'shared-plugin')).toBe('1.0.0');
    expect(await installedVersion(envs[1]!.envDir, 'shared-plugin')).toBe('2.0.0');
  }, 60_000);

  it('installs once when two workflows declare equivalently spelled `file:` specifiers', async () => {
    const workspaceDir = await mkdir(uniqueDir('identical-spec-workspace'));
    const targetDir = await mkdir(uniqueDir('identical-spec-target'));

    const pluginDir = await mkdir(uniqueDir('identical-spec-plugin'));
    await writeFakePlugin(pluginDir, 'shared-plugin');
    const relPlugin = path.relative(workspaceDir, pluginDir);

    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-a': [{ plugin: 'shared-plugin', specifier: `file:${relPlugin}` }],
      'workflow-b': [{ plugin: 'shared-plugin', specifier: `file:./${relPlugin}/` }],
    });

    const result = await setupWorkspace(workspacePath, targetDir);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const { envs } = result._unsafeUnwrap();

    expect(envs).toHaveLength(1);
    expect(envs[0]!.workflowPathList).toEqual([
      './workflows/workflow-a.workflow.json',
      './workflows/workflow-b.workflow.json',
    ]);
    expect(await fs.readdir(path.join(targetDir, 'envs'))).toEqual([envs[0]!.hash]);
    expect(await realpathOfInstalled(envs[0]!.envDir, 'shared-plugin')).toBe(await fs.realpath(pluginDir));
  }, 60_000);

  it('creates no env for a workflow with empty steps', async () => {
    const workspaceDir = await mkdir(uniqueDir('no-deps-workspace'));
    const targetDir = await mkdir(uniqueDir('no-deps-target'));
    const workspacePath = await writeWorkspace(workspaceDir, { 'workflow-empty': [] });

    const result = await setupWorkspace(workspacePath, targetDir);
    expect(result._unsafeUnwrap().envs).toEqual([]);
    expect(await exists(path.join(targetDir, 'envs'))).toBe(false);
    expect(await exists(path.join(targetDir, 'package.json'))).toBe(false);
  });

  it('installs into `<workspace directory>/.rawbox/envs/` when no target folder is given anywhere', async () => {
    const workspaceDir = await mkdir(uniqueDir('default-target-workspace'));
    const pluginDir = await mkdir(uniqueDir('default-target-plugin'));
    await writeFakePlugin(pluginDir, 'default-target-plugin');

    const dep: PluginDependency = {
      plugin: 'default-target-plugin',
      specifier: `file:${pluginDir}`,
    };
    const workspacePath = await writeWorkspace(workspaceDir, { 'workflow-a': [dep] });

    const result = await setupWorkspace(workspacePath);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const expectedTargetFolder = path.join(workspaceDir, '.rawbox');
    expect(result._unsafeUnwrap().targetFolder).toBe(path.resolve(expectedTargetFolder));

    const envDir = envDirOf(expectedTargetFolder, dep, workspaceDir);
    expect(await realpathOfInstalled(envDir, 'default-target-plugin')).toBe(await fs.realpath(pluginDir));
  }, 60_000);

  it('honours `targetFolder:` from the workspace document, relative to it', async () => {
    const workspaceDir = await mkdir(uniqueDir('declared-target-workspace'));
    const pluginDir = await mkdir(uniqueDir('declared-target-plugin'));
    await writeFakePlugin(pluginDir, 'declared-target-plugin');

    const workspacePath = await writeWorkspace(
      workspaceDir,
      { 'workflow-a': [{ plugin: 'declared-target-plugin', specifier: `file:${pluginDir}` }] },
      { targetFolder: './run-target' },
    );

    const result = await setupWorkspace(workspacePath);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(result._unsafeUnwrap().targetFolder).toBe(path.join(workspaceDir, 'run-target'));

    const overrideDir = uniqueDir('declared-target-override');
    const override = await setupWorkspace(workspacePath, overrideDir);
    expect(override.isOk(), override.isErr() ? override.error : '').toBe(true);
    expect(override._unsafeUnwrap().targetFolder).toBe(path.resolve(overrideDir));
  }, 60_000);

  it('reports a failed install by env hash and the workflows using it, after attempting every env', async () => {
    const workspaceDir = await mkdir(uniqueDir('failing-env-workspace'));
    const targetDir = await mkdir(uniqueDir('failing-env-target'));
    const pluginDir = await mkdir(uniqueDir('failing-env-plugin'));
    await writeFakePlugin(pluginDir, 'good-plugin');

    const good: PluginDependency = { plugin: 'good-plugin', specifier: `file:${pluginDir}` };
    const broken: PluginDependency = { plugin: 'missing-plugin', specifier: '@@invalid spec@@' };
    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-good': [good],
      'workflow-broken': [broken],
      'workflow-broken-too': [broken],
    });

    const result = await setupWorkspace(workspacePath, targetDir);
    const message = result._unsafeUnwrapErr();

    expect(message).toContain(`Env ${dependencyEnvHash(broken, workspaceDir)}`);
    expect(message).toContain(
      'used by ./workflows/workflow-broken.workflow.json, ./workflows/workflow-broken-too.workflow.json',
    );
    expect(message).toContain('EINVALIDTAGNAME');
    expect(message).not.toContain(dependencyEnvHash(good, workspaceDir));

    expect(
      await realpathOfInstalled(envDirOf(targetDir, good, workspaceDir), 'good-plugin'),
    ).toBe(await fs.realpath(pluginDir));
  }, 120_000);

  it('runs every install through `withEnvLock`, bounded by `concurrency`', async () => {
    const workspaceDir = await mkdir(uniqueDir('with-lock-workspace'));
    const targetDir = await mkdir(uniqueDir('with-lock-target'));
    const pluginADir = await mkdir(uniqueDir('with-lock-plugin-a'));
    await writeFakePlugin(pluginADir, 'lock-plugin-a');
    const pluginBDir = await mkdir(uniqueDir('with-lock-plugin-b'));
    await writeFakePlugin(pluginBDir, 'lock-plugin-b');

    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-a': [{ plugin: 'lock-plugin-a', specifier: `file:${pluginADir}` }],
      'workflow-b': [{ plugin: 'lock-plugin-b', specifier: `file:${pluginBDir}` }],
    });

    const lockedEnvDirs: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const result = await setupWorkspace(workspacePath, targetDir, {
      concurrency: 1,
      withEnvLock: async <T>(envDir: string, fn: () => Promise<T>): Promise<T> => {
        lockedEnvDirs.push(envDir);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          return await fn();
        } finally {
          inFlight -= 1;
        }
      },
    });

    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(lockedEnvDirs).toEqual(result._unsafeUnwrap().envs.map((env) => env.envDir));
    expect(maxInFlight).toBe(1);
  }, 60_000);

  it('returns err when `withEnvLock` throws synchronously', async () => {
    const workspaceDir = await mkdir(uniqueDir('with-lock-sync-throw-ws'));
    const targetDir = await mkdir(uniqueDir('with-lock-sync-throw-target'));
    const pluginDir = await mkdir(uniqueDir('with-lock-sync-throw-plugin'));
    await writeFakePlugin(pluginDir, 'lock-sync-plugin');
    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-a': [{ plugin: 'lock-sync-plugin', specifier: `file:${pluginDir}` }],
    });

    const result = await setupWorkspace(workspacePath, targetDir, {
      pruneStaleEnvs: false,
      withEnvLock: () => {
        throw new Error('lock setup failed synchronously');
      },
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toContain('lock setup failed synchronously');
  });

  it('waits for an env lock held elsewhere when no `withEnvLock` is passed', async () => {
    const workspaceDir = await mkdir(uniqueDir('default-lock-workspace'));
    const targetDir = await mkdir(uniqueDir('default-lock-target'));
    const pluginDir = await mkdir(uniqueDir('default-lock-plugin'));
    await writeFakePlugin(pluginDir, 'default-lock-plugin');
    const dependency = { plugin: 'default-lock-plugin', specifier: `file:${pluginDir}` };
    const workspacePath = await writeWorkspace(workspaceDir, { 'workflow-a': [dependency] });
    const lockPath = path.join(envDirOf(targetDir, dependency, workspaceDir), DEPENDENCY_ENV_SETUP_LOCK_FILENAME);
    const lock = await acquireFileLock(lockPath);
    expect(lock.status).toBe('acquired');
    if (lock.status !== 'acquired') throw new Error('Expected lock to be acquired');

    let settled = false;
    const setup = setupWorkspace(workspacePath, targetDir, { pruneStaleEnvs: false }).finally(() => {
      settled = true;
    });
    // An unlocked install of this fake plugin finishes well within this.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const settledWhileHeld = settled;
    await releaseFileLock(lockPath, lock.token);
    const result = await setup;

    expect(settledWhileHeld).toBe(false);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
  }, 60_000);
});

describe('setupWorkspace — pruning unreferenced envs', () => {
  const STALE = 'aaaaaaaaaaaaaaaa';
  const LOCKED = 'bbbbbbbbbbbbbbbb';

  async function workspaceWithStaleEnvs(label: string) {
    const workspaceDir = await mkdir(uniqueDir(`${label}-workspace`));
    const targetDir = await mkdir(uniqueDir(`${label}-target`));
    const pluginDir = await mkdir(uniqueDir(`${label}-plugin`));
    await writeFakePlugin(pluginDir, 'prune-plugin');
    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-a': [{ plugin: 'prune-plugin', specifier: `file:${pluginDir}` }],
    });

    const envsDir = path.join(targetDir, 'envs');
    await mkdir(path.join(envsDir, STALE, 'node_modules'));
    await mkdir(path.join(envsDir, LOCKED));
    await fs.writeFile(path.join(envsDir, LOCKED, DEPENDENCY_ENV_SETUP_LOCK_FILENAME), '{}');
    await mkdir(path.join(envsDir, 'not-an-env'));
    await fs.writeFile(path.join(envsDir, 'cccccccccccccccc'), 'a file, not an env');

    return { workspacePath, targetDir, envsDir };
  }

  it('removes unreferenced hash dirs, skipping locked ones and leaving other entries alone', async () => {
    const { workspacePath, targetDir, envsDir } = await workspaceWithStaleEnvs('prune');

    const result = await setupWorkspace(workspacePath, targetDir);
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const { envs, prunedEnvs } = result._unsafeUnwrap();

    expect(prunedEnvs).toEqual([path.join(envsDir, STALE)]);
    expect((await fs.readdir(envsDir)).sort()).toEqual(
      [envs[0]!.hash, LOCKED, 'cccccccccccccccc', 'not-an-env'].sort(),
    );
  }, 60_000);

  it('keeps every env with `pruneStaleEnvs: false`', async () => {
    const { workspacePath, targetDir, envsDir } = await workspaceWithStaleEnvs('no-prune');

    const result = await setupWorkspace(workspacePath, targetDir, { pruneStaleEnvs: false });
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(result._unsafeUnwrap().prunedEnvs).toEqual([]);
    expect(await exists(path.join(envsDir, STALE))).toBe(true);
  }, 60_000);
});

describe('setupWorkspace — transitive dependency isolation', () => {
  it('installs plugins needing conflicting versions of one dependency cleanly into separate envs', async () => {
    const workspaceDir = await mkdir(uniqueDir('peer-workspace'));
    const targetDir = await mkdir(uniqueDir('peer-target'));

    const depV1 = await packFakePackage('dep-v1', 'shared-dep', '1.0.0');
    const depV2 = await packFakePackage('dep-v2', 'shared-dep', '2.0.0');
    const pluginOld = await packFakePackage('plugin-old', 'plugin-old', '1.0.0', {
      dependencies: { 'shared-dep': `file:${depV1}` },
    });
    const pluginNew = await packFakePackage('plugin-new', 'plugin-new', '1.0.0', {
      dependencies: { 'shared-dep': `file:${depV2}` },
    });

    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-old': [{ plugin: 'plugin-old', specifier: pluginOld }],
      'workflow-new': [{ plugin: 'plugin-new', specifier: pluginNew }],
    });

    const result = await setupWorkspace(workspacePath, targetDir, { pruneStaleEnvs: false });
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    const [oldEnv, newEnv] = result._unsafeUnwrap().envs;

    expect(await installedVersion(oldEnv!.envDir, 'plugin-old')).toBe('1.0.0');
    expect(await installedVersion(oldEnv!.envDir, 'shared-dep')).toBe('1.0.0');
    expect(await installedVersion(newEnv!.envDir, 'plugin-new')).toBe('1.0.0');
    expect(await installedVersion(newEnv!.envDir, 'shared-dep')).toBe('2.0.0');
  }, 120_000);
});

describe('setupDependencyEnv — workspace .npmrc propagation', () => {
  const dependency: PluginDependency = { plugin: 'npmrc-plugin', specifier: '^1.0.0' };

  it('copies the workspace `.npmrc` into the env, overwriting a stale copy', async () => {
    const workspaceDir = await mkdir(uniqueDir('npmrc-workspace'));
    const targetDir = await mkdir(uniqueDir('npmrc-target'));

    const npmrc =
      '# scaffolded by --registry; scoped, so third-party packages still come from npmjs\n' +
      '@rawbox:registry=http://127.0.0.1:9\n' +
      'registry=http://127.0.0.1:9\n' +
      'fetch-retries=0\n';
    await fs.writeFile(path.join(workspaceDir, '.npmrc'), npmrc);
    const envDir = envDirOf(targetDir, dependency, workspaceDir);
    await mkdir(envDir);
    await fs.writeFile(path.join(envDir, '.npmrc'), '@rawbox:registry=http://stale.invalid\n');

    await setupDependencyEnv(targetDir, dependency, workspaceDir);

    expect(await fs.readFile(path.join(envDir, '.npmrc'), 'utf-8')).toBe(npmrc);
    expect(await exists(path.join(targetDir, '.npmrc'))).toBe(false);
  }, 120_000);

  it('writes no env `.npmrc` when the workspace has none', async () => {
    const workspaceDir = await mkdir(uniqueDir('no-npmrc-workspace'));
    const targetDir = await mkdir(uniqueDir('no-npmrc-target'));
    const pluginDir = await mkdir(uniqueDir('no-npmrc-plugin'));
    await writeFakePlugin(pluginDir, 'no-npmrc-plugin');

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'no-npmrc-plugin', specifier: `file:${pluginDir}` },
      workspaceDir,
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(await exists(path.join(result._unsafeUnwrap(), '.npmrc'))).toBe(false);
  });

  it('fails the install when the copied `.npmrc` routes @rawbox to a dead port — proof the setting reached npm', async () => {
    const workspaceDir = await mkdir(uniqueDir('dead-port-workspace'));
    const targetDir = await mkdir(uniqueDir('dead-port-target'));

    await fs.writeFile(
      path.join(workspaceDir, '.npmrc'),
      '@rawbox:registry=http://127.0.0.1:9\n' +
        'fetch-retries=0\n' +
        'fetch-retry-mintimeout=1\n' +
        'fetch-retry-maxtimeout=1\n',
    );

    const failing: PluginDependency = {
      plugin: '@rawbox/rawbox-plugin-nonexistent-zz9',
      specifier: '^1.0.0',
    };
    const result = await setupDependencyEnv(targetDir, failing, workspaceDir);

    expect(result.isErr()).toBe(true);
    const envDir = envDirOf(targetDir, failing, workspaceDir);
    const pkg = JSON.parse(await fs.readFile(path.join(envDir, 'package.json'), 'utf-8'));
    expect(pkg.dependencies).toEqual({ [failing.plugin]: failing.specifier });
    const message = result.isErr() ? result.error : '';

    expect(message).toContain('npm reported:');
    expect(message).toMatch(/127\.0\.0\.1:9|ECONNREFUSED/);
  }, 120_000);
});

describe('setupDependencyEnv — install failure diagnostics', () => {
  it("surfaces npm's own error instead of a bare 'Command failed'", async () => {
    const targetDir = await mkdir(uniqueDir('failing-target'));
    const workspaceDir = await mkdir(uniqueDir('failing-workspace'));

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'missing-plugin', specifier: '@@invalid spec@@' },
      workspaceDir,
    );

    expect(result.isErr()).toBe(true);
    const message = result.isErr() ? result.error : '';

    expect(message).toContain('npm reported:');
    expect(message).toContain('EINVALIDTAGNAME');
    expect(message).toContain(targetDir);
    expect(message.length).toBeGreaterThan(
      'Failed to setup target npm package directory: Command failed: npm install'.length,
    );
  }, 120_000);
});

describe('loadAndValidateWorkspace / loadAndValidateWorkflows', () => {
  async function writeWorkspaceDoc(document: unknown): Promise<string> {
    const workspaceDir = await mkdir(uniqueDir('strict-workspace'));
    const workspacePath = path.join(workspaceDir, 'workspace.json');
    await fs.writeFile(workspacePath, JSON.stringify(document, null, 2));
    return workspacePath;
  }

  it('rejects an unknown field on the workspace document, naming it', async () => {
    const workspacePath = await writeWorkspaceDoc({
      kind: 'Workspace',
      name: 'strict',
      workflowPathList: [],
      metadata: { owner: 'someone' },
    });

    const result = await loadAndValidateWorkspace(workspacePath);

    expect(result.isErr()).toBe(true);
    expect(result.isErr() ? result.error : '').toContain(
      'must not have additional properties: "metadata"',
    );
  });

  it('accepts the same document without it', async () => {
    const workspacePath = await writeWorkspaceDoc({
      kind: 'Workspace',
      name: 'strict',
      workflowPathList: [],
    });

    expect((await loadAndValidateWorkspace(workspacePath)).isOk()).toBe(true);
  });

  it('gives a workflow the full diagnostic, not the bare schema error', async () => {
    const workspaceDir = await mkdir(uniqueDir('strict-workflow'));
    const workflowPath = path.join(workspaceDir, 'a.workflow.json');
    await fs.writeFile(
      workflowPath,
      JSON.stringify({
        kind: 'Workflow',
        formatVersion: '1.0',
        name: 'strict',
        storage: {
          defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900, queueSizeMax: 4 },
        },
        steps: [],
      }),
    );

    const workspacePath = path.join(workspaceDir, 'workspace.json');
    await fs.writeFile(
      workspacePath,
      JSON.stringify({
        kind: 'Workspace',
        name: 'strict',
        workflowPathList: ['./a.workflow.json'],
      }),
    );

    const workspaceResult = await loadAndValidateWorkspace(workspacePath);
    expect(workspaceResult.isOk()).toBe(true);

    const result = await loadAndValidateWorkflows(
      workspacePath,
      workspaceResult._unsafeUnwrap(),
    );

    expect(result.isErr()).toBe(true);
    const message = result.isErr() ? result.error : '';
    expect(message).toContain('Did you mean name: lmdb-fifo?');
    expect(message).not.toContain('anyOf');
  });
});

describe('resolveWorkspaceTargetFolder', () => {
  it('applies a declared targetFolder with no fallback reason', async () => {
    const dir = await mkdir(uniqueDir('target-declared'));
    const workspacePath = path.join(dir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      ['kind: Workspace', 'name: declared', 'targetFolder: custom-target', 'workflowPathList: []', ''].join('\n'),
    );

    const resolved = await resolveWorkspaceTargetFolder(workspacePath);

    expect(resolved.targetFolder).toBe(path.join(dir, 'custom-target'));
    expect(resolved.fallbackReason).toBeUndefined();
  });

  it('falls back to the workspace directory and says why when the document cannot be loaded', async () => {
    const dir = await mkdir(uniqueDir('target-fallback'));
    const workspacePath = path.join(dir, 'workspace.yaml');
    await fs.writeFile(workspacePath, 'kind: Workspace\n\tname: broken\ntargetFolder: custom-target\n');

    const resolved = await resolveWorkspaceTargetFolder(workspacePath);

    expect(resolved.targetFolder).toBe(dir);
    expect(resolved.fallbackReason).toBeDefined();
    expect(resolved.fallbackReason).toContain(workspacePath);
  });
});

describe('local workspace plugin auto-install', () => {
  it('installs missing node_modules and copies .npmrc for plugins under `<workspaceDir>/plugins/`', async () => {
    const workspaceDir = await mkdir(uniqueDir('local-plugin-ws'));
    const targetDir = await mkdir(uniqueDir('local-plugin-target'));

    const depTarball = await packFakePackage('local-plugin-dep', 'fake-local-dep', '1.2.3');
    const pluginDir = path.join(workspaceDir, 'plugins', 'rawbox-plugin-local');
    await writeFakePlugin(pluginDir, 'rawbox-plugin-local', '1.0.0', {
      dependencies: {
        'fake-local-dep': depTarball,
      },
    });
    const npmrcContent = '# custom registry\n@rawbox:registry=http://localhost:4873\n';
    await fs.writeFile(path.join(workspaceDir, '.npmrc'), npmrcContent, 'utf-8');

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-local', specifier: 'file:./plugins/rawbox-plugin-local' },
      workspaceDir,
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);

    expect(await installedVersion(pluginDir, 'fake-local-dep')).toBe('1.2.3');
    expect(await fs.readFile(path.join(pluginDir, '.npmrc'), 'utf-8')).toBe(npmrcContent);
    expect(await realpathOfInstalled(result._unsafeUnwrap(), 'rawbox-plugin-local')).toBe(
      await fs.realpath(pluginDir),
    );
  }, 60_000);

  it('does not auto-install a `file:` plugin outside `<workspaceDir>/plugins/`', async () => {
    const workspaceDir = await mkdir(uniqueDir('external-plugin-ws'));
    const targetDir = await mkdir(uniqueDir('external-plugin-target'));
    const externalPluginDir = await mkdir(uniqueDir('external-plugin-dir'));
    const depTarball = await packFakePackage('external-plugin-dep', 'fake-ext-dep', '1.0.0');
    await writeFakePlugin(externalPluginDir, 'external-plugin', '1.0.0', {
      dependencies: {
        'fake-ext-dep': depTarball,
      },
    });

    const result = await setupDependencyEnv(
      targetDir,
      {
        plugin: 'external-plugin',
        specifier: `file:${path.relative(workspaceDir, externalPluginDir)}`,
      },
      workspaceDir,
    );
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(await exists(path.join(externalPluginDir, 'node_modules'))).toBe(false);
  }, 60_000);

  async function writePluginsWorkspaceManifest(pluginsDir: string): Promise<void> {
    await fs.mkdir(pluginsDir, { recursive: true });
    await fs.writeFile(
      path.join(pluginsDir, 'package.json'),
      JSON.stringify(
        {
          name: 'rawbox-workspace-plugins',
          version: '1.0.0',
          private: true,
          workspaces: ['rawbox-plugin-*', '@*/rawbox-plugin-*'],
        },
        null,
        2,
      ),
    );
  }

  it('installs hoisted deps concurrently for unscoped and scoped plugins under `plugins/package.json`', async () => {
    const workspaceDir = await mkdir(uniqueDir('npm-ws-plugins'));
    const targetDir = await mkdir(uniqueDir('npm-ws-target'));
    const pluginsDir = path.join(workspaceDir, 'plugins');
    await writePluginsWorkspaceManifest(pluginsDir);

    const depATarball = await packFakePackage('npm-ws-dep-a', 'fake-hoisted-dep-a', '1.0.0');
    const depBTarball = await packFakePackage('npm-ws-dep-b', 'fake-hoisted-dep-b', '2.0.0');

    const pluginADir = path.join(pluginsDir, 'rawbox-plugin-a');
    await writeFakePlugin(pluginADir, 'rawbox-plugin-a', '1.0.0', {
      dependencies: { 'fake-hoisted-dep-a': depATarball },
    });

    const pluginBDir = path.join(pluginsDir, '@acme', 'rawbox-plugin-b');
    await writeFakePlugin(pluginBDir, '@acme/rawbox-plugin-b', '1.0.0', {
      dependencies: { 'fake-hoisted-dep-b': depBTarball },
    });

    const npmrcContent = '# custom registry\n@rawbox:registry=http://localhost:4873\n';
    await fs.writeFile(path.join(workspaceDir, '.npmrc'), npmrcContent, 'utf-8');

    const depA: PluginDependency = {
      plugin: 'rawbox-plugin-a',
      specifier: 'file:./plugins/rawbox-plugin-a',
    };
    const depB: PluginDependency = {
      plugin: '@acme/rawbox-plugin-b',
      specifier: 'file:./plugins/@acme/rawbox-plugin-b',
    };
    const workspacePath = await writeWorkspace(workspaceDir, {
      'workflow-a': [depA],
      'workflow-b': [depB],
    });

    const result = await setupWorkspace(workspacePath, targetDir, { concurrency: 2 });
    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);

    expect(await installedVersion(pluginsDir, 'fake-hoisted-dep-a')).toBe('1.0.0');
    expect(await installedVersion(pluginsDir, 'fake-hoisted-dep-b')).toBe('2.0.0');
    expect(await fs.realpath(path.join(pluginsDir, 'node_modules', 'rawbox-plugin-a'))).toBe(
      await fs.realpath(pluginADir),
    );
    expect(await fs.realpath(path.join(pluginsDir, 'node_modules', '@acme', 'rawbox-plugin-b'))).toBe(
      await fs.realpath(pluginBDir),
    );

    expect(await fs.readFile(path.join(pluginsDir, '.npmrc'), 'utf-8')).toBe(npmrcContent);
    expect(await exists(path.join(pluginADir, '.npmrc'))).toBe(false);
    expect(await exists(path.join(pluginBDir, '.npmrc'))).toBe(false);

    expect(await realpathOfInstalled(envDirOf(targetDir, depA, workspaceDir), 'rawbox-plugin-a')).toBe(
      await fs.realpath(pluginADir),
    );
    expect(
      await fs.realpath(
        path.join(envDirOf(targetDir, depB, workspaceDir), 'node_modules', '@acme', 'rawbox-plugin-b'),
      ),
    ).toBe(await fs.realpath(pluginBDir));
  }, 60_000);

  it('installs a newly added workspace plugin even when `plugins/node_modules/` already exists', async () => {
    const workspaceDir = await mkdir(uniqueDir('npm-ws-inc'));
    const targetDir = await mkdir(uniqueDir('npm-ws-inc-target'));
    const pluginsDir = path.join(workspaceDir, 'plugins');
    await writePluginsWorkspaceManifest(pluginsDir);

    const depATarball = await packFakePackage('npm-ws-inc-dep-a', 'fake-inc-dep-a', '1.0.0');
    const pluginADir = path.join(pluginsDir, 'rawbox-plugin-first');
    await writeFakePlugin(pluginADir, 'rawbox-plugin-first', '1.0.0', {
      dependencies: { 'fake-inc-dep-a': depATarball },
    });

    const firstResult = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-first', specifier: 'file:./plugins/rawbox-plugin-first' },
      workspaceDir,
    );
    expect(firstResult.isOk(), firstResult.isErr() ? firstResult.error : '').toBe(true);
    expect(await installedVersion(pluginsDir, 'fake-inc-dep-a')).toBe('1.0.0');

    const depBTarball = await packFakePackage('npm-ws-inc-dep-b', 'fake-inc-dep-b', '2.1.0');
    const pluginBDir = path.join(pluginsDir, 'rawbox-plugin-second');
    await writeFakePlugin(pluginBDir, 'rawbox-plugin-second', '1.0.0', {
      dependencies: { 'fake-inc-dep-b': depBTarball },
    });

    const secondResult = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-second', specifier: 'file:./plugins/rawbox-plugin-second' },
      workspaceDir,
    );
    expect(secondResult.isOk(), secondResult.isErr() ? secondResult.error : '').toBe(true);
    expect(await installedVersion(pluginsDir, 'fake-inc-dep-b')).toBe('2.1.0');
    expect(await fs.realpath(path.join(pluginsDir, 'node_modules', 'rawbox-plugin-second'))).toBe(
      await fs.realpath(pluginBDir),
    );
  }, 60_000);

  it('skips re-locking when plugin link exists and refreshes `plugins/.npmrc` from `<workspaceDir>/.npmrc`', async () => {
    const workspaceDir = await mkdir(uniqueDir('npm-ws-idem'));
    const targetDir = await mkdir(uniqueDir('npm-ws-idem-target'));
    const pluginsDir = path.join(workspaceDir, 'plugins');
    await writePluginsWorkspaceManifest(pluginsDir);

    const depTarball = await packFakePackage('npm-ws-idem-dep', 'fake-idem-dep', '1.0.0');
    const pluginDir = path.join(pluginsDir, 'rawbox-plugin-idem');
    await writeFakePlugin(pluginDir, 'rawbox-plugin-idem', '1.0.0', {
      dependencies: { 'fake-idem-dep': depTarball },
    });

    await fs.writeFile(path.join(workspaceDir, '.npmrc'), '@rawbox:registry=http://localhost:4873\n');

    let lockCalls = 0;
    const first = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-idem', specifier: 'file:./plugins/rawbox-plugin-idem' },
      workspaceDir,
      {
        withPluginsLock: async (_dir, fn) => {
          lockCalls += 1;
          return fn();
        },
      },
    );
    expect(first.isOk(), first.isErr() ? first.error : '').toBe(true);
    expect(lockCalls).toBe(1);

    const updatedNpmrc = '# updated\n@rawbox:registry=https://registry.example.com\n';
    await fs.writeFile(path.join(workspaceDir, '.npmrc'), updatedNpmrc, 'utf-8');

    const second = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-idem', specifier: 'file:./plugins/rawbox-plugin-idem' },
      workspaceDir,
      {
        withPluginsLock: async (_dir, fn) => {
          lockCalls += 1;
          return fn();
        },
      },
    );
    expect(second.isOk(), second.isErr() ? second.error : '').toBe(true);
    expect(lockCalls).toBe(1);
    expect(await fs.readFile(path.join(pluginsDir, '.npmrc'), 'utf-8')).toBe(updatedNpmrc);
  }, 60_000);

  it('passes `<targetFolder>/.plugins-setup` to `withPluginsLock` while keeping `withEnvLock` per-env', async () => {
    const workspaceDir = await mkdir(uniqueDir('npm-ws-locks'));
    const targetDir = await mkdir(uniqueDir('npm-ws-locks-target'));
    const pluginsDir = path.join(workspaceDir, 'plugins');
    await writePluginsWorkspaceManifest(pluginsDir);

    const depTarball = await packFakePackage('npm-ws-locks-dep', 'fake-locks-dep', '1.0.0');
    const pluginDir = path.join(pluginsDir, 'rawbox-plugin-locked');
    await writeFakePlugin(pluginDir, 'rawbox-plugin-locked', '1.0.0', {
      dependencies: { 'fake-locks-dep': depTarball },
    });

    const dep: PluginDependency = {
      plugin: 'rawbox-plugin-locked',
      specifier: 'file:./plugins/rawbox-plugin-locked',
    };
    const workspacePath = await writeWorkspace(workspaceDir, { 'workflow-a': [dep] });

    const envLockDirs: string[] = [];
    const pluginsLockDirs: string[] = [];
    const result = await setupWorkspace(workspacePath, targetDir, {
      withEnvLock: async (envDir, fn) => {
        envLockDirs.push(envDir);
        return fn();
      },
      withPluginsLock: async (lockDir, fn) => {
        pluginsLockDirs.push(lockDir);
        return fn();
      },
    });

    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(envLockDirs).toEqual(result._unsafeUnwrap().envs.map((e) => e.envDir));
    expect(pluginsLockDirs).toEqual([path.join(path.resolve(targetDir), PLUGINS_SETUP_LOCK_DIRNAME)]);
  }, 60_000);

  it('reports a failed install of a legacy local plugin, naming the plugin and what npm said', async () => {
    const workspaceDir = await mkdir(uniqueDir('local-fail-ws'));
    const targetDir = await mkdir(uniqueDir('local-fail-target'));
    const pluginDir = path.join(workspaceDir, 'plugins', 'rawbox-plugin-broken');
    await writeFakePlugin(pluginDir, 'rawbox-plugin-broken', '1.0.0', {
      dependencies: { 'fake-missing-dep': `file:${path.join(workspaceDir, 'no-such-tarball.tgz')}` },
    });

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-broken', specifier: 'file:./plugins/rawbox-plugin-broken' },
      workspaceDir,
    );

    const message = result._unsafeUnwrapErr();
    expect(
      message.startsWith(
        `Failed to install dependencies for local plugin "${pluginDir}" with \`npm install\`.`,
      ),
    ).toBe(true);
    expect(message).toContain('\n\nnpm reported:\n');
    expect(await exists(path.join(pluginDir, 'node_modules'))).toBe(false);
  }, 60_000);

  it('leaves a local plugin that declares no dependencies alone', async () => {
    const workspaceDir = await mkdir(uniqueDir('local-nodeps-ws'));
    const targetDir = await mkdir(uniqueDir('local-nodeps-target'));
    const pluginDir = path.join(workspaceDir, 'plugins', 'rawbox-plugin-plain');
    await writeFakePlugin(pluginDir, 'rawbox-plugin-plain', '1.0.0', { dependencies: {} });
    await fs.writeFile(path.join(workspaceDir, '.npmrc'), '# registry\n', 'utf-8');

    const result = await setupDependencyEnv(
      targetDir,
      { plugin: 'rawbox-plugin-plain', specifier: 'file:./plugins/rawbox-plugin-plain' },
      workspaceDir,
    );

    expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    expect(await exists(path.join(pluginDir, 'node_modules'))).toBe(false);
    expect(await exists(path.join(pluginDir, '.npmrc'))).toBe(false);
  }, 60_000);

  describe('under a plugins/ npm workspace', () => {
    async function pluginsWorkspace(label: string) {
      const workspaceDir = await mkdir(uniqueDir(`${label}-ws`));
      const targetDir = await mkdir(uniqueDir(`${label}-target`));
      const pluginsDir = path.join(workspaceDir, 'plugins');
      await fs.mkdir(pluginsDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginsDir, 'package.json'),
        JSON.stringify({ name: 'plugins-root', version: '1.0.0', private: true, workspaces: ['rawbox-plugin-*'] }),
      );
      const pluginDir = path.join(pluginsDir, 'rawbox-plugin-hoisted');
      await writeFakePlugin(pluginDir, 'rawbox-plugin-hoisted', '1.0.0', {
        dependencies: { 'fake-hoisted-dep': '1.0.0' },
      });
      return { workspaceDir, targetDir, pluginsDir };
    }

    const dependency = {
      plugin: 'rawbox-plugin-hoisted',
      specifier: 'file:./plugins/rawbox-plugin-hoisted',
    };

    it('reports a rejection of the plugins lock as the install error', async () => {
      const { workspaceDir, targetDir } = await pluginsWorkspace('lock-rejects');

      const result = await setupDependencyEnv(targetDir, dependency, workspaceDir, {
        withPluginsLock: async () => {
          throw new Error('lock directory is read-only');
        },
      });

      expect(result._unsafeUnwrapErr()).toBe('lock directory is read-only');
    });

    it('does not run npm when the plugin link appears while waiting for the lock', async () => {
      const { workspaceDir, targetDir, pluginsDir } = await pluginsWorkspace('lock-race');
      await fs.writeFile(path.join(workspaceDir, '.npmrc'), '# synced\n', 'utf-8');

      const result = await setupDependencyEnv(targetDir, dependency, workspaceDir, {
        // Another process finishes its install while this one is queued.
        withPluginsLock: async (_lockDir, fn) => {
          await fs.mkdir(path.join(pluginsDir, 'node_modules', 'rawbox-plugin-hoisted'), {
            recursive: true,
          });
          return fn();
        },
      });

      expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
      // The plugins step stopped at the link check, so it never reached npm and
      // left no lockfile in `plugins/` (an install there writes one).
      expect(await fs.readFile(path.join(pluginsDir, '.npmrc'), 'utf-8')).toBe('# synced\n');
      expect(await exists(path.join(pluginsDir, 'package-lock.json'))).toBe(false);
    }, 60_000);
  });
});
