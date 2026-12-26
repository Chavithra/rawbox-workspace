import { describe, it, expect, afterAll, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';
import { ContractRegistryCache } from '@rawbox/plugin/core';

import {
  lockWorkspacePlugins,
  rawboxLockPath,
  readRawboxLock,
  resolvePluginLockEntries,
  verifyRawboxLock,
  writeRawboxLock,
  type PluginLockResolveTarget,
  type ResolvedPluginLockEntry,
} from '../../src/workflow/lock.js';
import type { LoadedPluginRef, RegistryHashByDependency } from '../../src/workflow/resolver.js';
import {
  RAWBOX_LOCK_FILENAME,
  RAWBOX_LOCK_VERSION,
  type RawboxLock,
} from '../../src/workflow/lock-types.js';
import {
  resolveDependencyEnvDir,
  type PluginDependency,
} from '../../src/workflow/dependency-env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const sandboxRoot = path.join(
  __dirname,
  'sandbox',
  `lock-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
);

const CLI_ENTRY = path.resolve(__dirname, '..', '..', '..', 'rawbox-cli', 'dist', 'index.js');

afterAll(async () => {
  await fs.rm(sandboxRoot, { recursive: true, force: true }).catch(() => {});
});

interface FakePlugin {
  name: string;
  version: string;
  /** Distinguishes one registry's contents from another's, hence its hash. */
  operation: string;
}

const SLEEP_PLUGIN: FakePlugin = {
  name: '@fixture/rawbox-plugin-alpha',
  version: '1.2.3',
  operation: 'time/sleep',
};

const QUEUE_PLUGIN: FakePlugin = {
  name: '@fixture/rawbox-plugin-beta',
  version: '0.4.0',
  operation: 'queue/drain',
};

function contractRecordFor(operation: string): Record<string, unknown> {
  return {
    [`./${operation}.definition.js`]: {
      type: 'operation',
      description: `Fixture contract for ${operation}`,
      inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
      outputSchema: { type: 'object', properties: { at: { type: 'number' } } },
      errorSchema: { type: 'object', properties: { message: { type: 'string' } } },
      version: '1.0.0',
    },
  };
}

/** Installs a fake plugin into `<rootDir>/node_modules/<name>`. */
async function installFakePlugin(
  rootDir: string,
  plugin: FakePlugin,
): Promise<string> {
  const dir = path.join(rootDir, 'node_modules', ...plugin.name.split('/'));
  await fs.mkdir(dir, { recursive: true });

  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: plugin.name,
        version: plugin.version,
        type: 'module',
        keywords: ['rawbox-plugin'],
        exports: { './contract-registry': './contract-registry.js' },
      },
      null,
      2,
    ),
  );

  const registryPath = path.join(dir, 'contract-registry.js');
  const record = contractRecordFor(plugin.operation);
  await fs.writeFile(
    registryPath,
    `export default ${JSON.stringify(
      {
        contractRecord: record,
        contractRegistryPath: registryPath,
      },
      null,
      2,
    )};\n`,
  );
  return registryPath;
}

/** The hash `resolvePluginLockEntries` must produce for a given fake plugin. */
function expectedHash(plugin: FakePlugin): string {
  return ContractRegistryCache.computeHash({
    contractRecord: contractRecordFor(plugin.operation),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
}

function workflowYaml(
  name: string,
  plugins: ReadonlyArray<{ plugin: FakePlugin; specifier?: string }>,
): string {
  const stepLines = plugins
    .map(
      ({ plugin, specifier = '^1.0.0' }, index) =>
        [
          `  - label: step-${index}`,
          `    plugin: "${plugin.name}"`,
          `    specifier: "${specifier}"`,
          `    operation: ${plugin.operation}`,
          '    inputs:',
          '      ms: sleep_ms',
          '    outputs:',
          '      at: sleep_done_at',
          '    errors:',
          '      message: sleep_error',
        ].join('\n'),
    )
    .join('\n');

  return [
    'kind: Workflow',
    'formatVersion: "1.0"',
    `name: ${name}`,
    '',
    'storage:',
    '  defaultStrategy:',
    '    name: lmdb-kv',
    '    valueSizeMax: 1900',
    '  keys:',
    '    sleep_ms:',
    '      seed: 500',
    '',
    'steps:',
    stepLines,
    '',
  ].join('\n');
}

function dependenciesFor(
  plugins: readonly FakePlugin[],
  specifier = '^1.0.0',
): PluginDependency[] {
  return plugins.map((plugin) => ({ plugin: plugin.name, specifier }));
}

function envDirFor(workspaceDir: string, dependency: PluginDependency): string {
  return resolveDependencyEnvDir(
    path.join(workspaceDir, '.rawbox'),
    dependency,
    workspaceDir,
  );
}

function targetsFor(
  workspaceDir: string,
  dependencies: readonly PluginDependency[],
): PluginLockResolveTarget[] {
  return dependencies.map((dep) => {
    const envDir = envDirFor(workspaceDir, dep);
    return {
      plugin: dep.plugin,
      specifier: dep.specifier,
      resolveFrom: envDir,
      envDir,
    };
  });
}

interface Fixture {
  workspaceDir: string;
  workspaceFile: string;
  workflowFile: string;
  packageNames: string[];
  dependencies: PluginDependency[];
  targets: PluginLockResolveTarget[];
  envDirs: string[];
}

let fixtureCounter = 0;

async function makeFixture(
  label: string,
  plugins: readonly FakePlugin[] = [SLEEP_PLUGIN],
): Promise<Fixture> {
  const unique = `${label}-${fixtureCounter++}`;
  const workspaceDir = path.join(sandboxRoot, unique, 'workspaces', unique);
  const workflowsDir = path.join(workspaceDir, 'workflows');
  await fs.mkdir(workflowsDir, { recursive: true });

  const workflowFile = path.join(workflowsDir, `${unique}.workflow.yaml`);
  await fs.writeFile(
    workflowFile,
    workflowYaml(
      unique,
      plugins.map((plugin) => ({ plugin })),
    ),
    'utf-8',
  );

  const workspaceFile = path.join(workspaceDir, 'workspace.yaml');
  await fs.writeFile(
    workspaceFile,
    YAML.stringify({
      kind: 'Workspace',
      name: unique,
      workflowPathList: [`./workflows/${unique}.workflow.yaml`],
    }),
    'utf-8',
  );

  const dependencies = dependenciesFor(plugins);
  const envDirs: string[] = [];
  for (let i = 0; i < plugins.length; i++) {
    const dep = dependencies[i]!;
    const envDir = envDirFor(workspaceDir, dep);
    envDirs.push(envDir);
    await installFakePlugin(envDir, plugins[i]!);
  }

  return {
    workspaceDir,
    workspaceFile,
    workflowFile,
    packageNames: plugins.map((plugin) => plugin.name),
    dependencies,
    targets: targetsFor(workspaceDir, dependencies),
    envDirs,
  };
}

async function sha256OfFile(filePath: string): Promise<string> {
  const bytes = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function exists(filePath: string): Promise<boolean> {
  return fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);
}

describe('resolvePluginLockEntries', () => {
  it('resolves each declared `(plugin, specifier)` from its own env', async () => {
    const fixture = await makeFixture('resolve', [SLEEP_PLUGIN, QUEUE_PLUGIN]);

    const result = await resolvePluginLockEntries(fixture.targets);

    const entries = result._unsafeUnwrap();
    expect(entries.map((entry) => entry.name)).toEqual(fixture.packageNames);
    expect(entries[0]?.resolved).toBe(SLEEP_PLUGIN.version);
    expect(entries[0]?.registryHash).toBe(expectedHash(SLEEP_PLUGIN));
    expect(entries[1]?.resolved).toBe(QUEUE_PLUGIN.version);
    expect(entries[1]?.registryHash).toBe(expectedHash(QUEUE_PLUGIN));

    expect(entries[0]?.registryHash).not.toBe(entries[1]?.registryHash);
  });

  it('resolves against the workspace, not against @rawbox/runner', async () => {
    const fixture = await makeFixture('scoped-resolution');

    const fromWorkspace = await resolvePluginLockEntries(fixture.targets);
    expect(fromWorkspace.isOk()).toBe(true);

    const strangerDir = path.join(sandboxRoot, 'stranger');
    await fs.mkdir(strangerDir, { recursive: true });
    const fromElsewhere = await resolvePluginLockEntries([
      { plugin: SLEEP_PLUGIN.name, specifier: '^1.0.0', resolveFrom: strangerDir },
    ]);
    expect(fromElsewhere.isErr()).toBe(true);
  });

  it('names the package and the remedy when a plugin is not installed', async () => {
    const fixture = await makeFixture('missing');

    const result = await resolvePluginLockEntries([
      {
        plugin: '@fixture/rawbox-plugin-absent',
        specifier: '^1.0.0',
        resolveFrom: fixture.envDirs[0]!,
      },
    ]);

    const message = result._unsafeUnwrapErr();
    expect(message).toContain('@fixture/rawbox-plugin-absent');
    expect(message).toContain('workspace setup');
  });

  it('populates a supplied ContractRegistryCache with what it loaded', async () => {
    const fixture = await makeFixture('cache');
    const cache = new ContractRegistryCache();

    const entries = (
      await resolvePluginLockEntries(fixture.targets, cache)
    )._unsafeUnwrap();

    const hash = entries[0]?.registryHash as string;
    expect(cache.getContractRegistry(hash)).toBeDefined();
  });
});

/** Resolved entries as the `installed` map `verifyRawboxLock` compares against. */
function installedMap(entries: readonly ResolvedPluginLockEntry[]): RegistryHashByDependency {
  const map: Record<string, Record<string, LoadedPluginRef>> = {};
  for (const { name, specifier, registryHash, registryPath } of entries) {
    (map[name] ??= {})[specifier] = { registryHash, registryPath };
  }
  return map;
}

describe('rawbox.lock round-trip', () => {
  it('writes, reads back, and verifies against what is installed', async () => {
    const fixture = await makeFixture('round-trip', [SLEEP_PLUGIN, QUEUE_PLUGIN]);

    const locked = (
      await lockWorkspacePlugins({
        workspaceDir: fixture.workspaceDir,
        dependencies: fixture.dependencies,
      })
    )._unsafeUnwrap();

    expect(locked.lockPath).toBe(rawboxLockPath(fixture.workspaceDir));
    expect(path.basename(locked.lockPath)).toBe(RAWBOX_LOCK_FILENAME);
    expect(locked.changed.sort()).toEqual([...fixture.packageNames].sort());

    const readBack = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(readBack).toBeDefined();
    expect(readBack).toEqual(locked.lock);
    expect(readBack?.version).toBe(RAWBOX_LOCK_VERSION);
    expect(readBack?.dependencies[SLEEP_PLUGIN.name]?.['^1.0.0']).toEqual({
      resolved: SLEEP_PLUGIN.version,
      registryHash: expectedHash(SLEEP_PLUGIN),
    });

    const installed = installedMap(
      (await resolvePluginLockEntries(fixture.targets))._unsafeUnwrap(),
    );
    expect(verifyRawboxLock(readBack, installed, fixture.dependencies).isOk()).toBe(true);
  });

  it('is written as a commented, key-sorted YAML document', async () => {
    const fixture = await makeFixture('format', [QUEUE_PLUGIN, SLEEP_PLUGIN]);

    await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: fixture.dependencies,
    });

    const raw = await fs.readFile(rawboxLockPath(fixture.workspaceDir), 'utf-8');
    expect(raw).toContain('Do not hand-edit');

    const keys = Object.keys(YAML.parse(raw).dependencies);
    expect(keys).toEqual([...keys].sort());
  });

  it('re-locking an unchanged workspace is byte-for-byte idempotent', async () => {
    const fixture = await makeFixture('idempotent');
    const lockPath = rawboxLockPath(fixture.workspaceDir);

    await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: fixture.dependencies,
    });
    const first = await sha256OfFile(lockPath);

    const second = await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: fixture.dependencies,
    });

    expect(await sha256OfFile(lockPath)).toBe(first);
    expect(second._unsafeUnwrap().changed).toEqual([]);
  });

  it('merges into the existing lock instead of replacing it', async () => {
    const fixture = await makeFixture('merge', [SLEEP_PLUGIN, QUEUE_PLUGIN]);

    await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: dependenciesFor([QUEUE_PLUGIN]),
    });
    await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: dependenciesFor([SLEEP_PLUGIN]),
    });

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(Object.keys(lock?.dependencies ?? {}).sort()).toEqual(
      [SLEEP_PLUGIN.name, QUEUE_PLUGIN.name].sort(),
    );
  });

  it('keeps every entry when sibling workflows are locked concurrently', async () => {
    const fixture = await makeFixture('concurrent', [SLEEP_PLUGIN, QUEUE_PLUGIN]);

    const results = await Promise.all([
      lockWorkspacePlugins({
        workspaceDir: fixture.workspaceDir,
        dependencies: dependenciesFor([QUEUE_PLUGIN]),
      }),
      lockWorkspacePlugins({
        workspaceDir: fixture.workspaceDir,
        dependencies: dependenciesFor([SLEEP_PLUGIN]),
      }),
    ]);
    for (const result of results) {
      expect(result.isOk(), result.isErr() ? result.error : '').toBe(true);
    }

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(Object.keys(lock?.dependencies ?? {}).sort()).toEqual(
      [SLEEP_PLUGIN.name, QUEUE_PLUGIN.name].sort(),
    );
    expect((await fs.readdir(fixture.workspaceDir)).filter((f) => f.includes('rawbox.lock'))).toEqual([
      'rawbox.lock',
    ]);
  });
});

describe('rawbox.lock per-specifier entries', () => {
  const SLEEP_V2: FakePlugin = { ...SLEEP_PLUGIN, version: '2.0.0', operation: 'time/sleep-v2' };

  async function lockAt(fixture: Fixture, plugin: FakePlugin, specifier: string) {
    const dependencies = dependenciesFor([plugin], specifier);
    await installFakePlugin(envDirFor(fixture.workspaceDir, dependencies[0]!), plugin);
    return (
      await lockWorkspacePlugins({ workspaceDir: fixture.workspaceDir, dependencies })
    )._unsafeUnwrap();
  }

  it('keeps one entry per specifier when two sets pin one package differently', async () => {
    const fixture = await makeFixture('two-specifiers');

    const first = await lockAt(fixture, SLEEP_PLUGIN, '^1.0.0');
    const second = await lockAt(fixture, SLEEP_V2, '^2.0.0');
    expect(first.envDirList).not.toEqual(second.envDirList);
    expect(second.entries[0]?.specifier).toBe('^2.0.0');

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(lock?.version).toBe(RAWBOX_LOCK_VERSION);
    expect(lock?.dependencies[SLEEP_PLUGIN.name]).toEqual({
      '^1.0.0': { resolved: SLEEP_PLUGIN.version, registryHash: expectedHash(SLEEP_PLUGIN) },
      '^2.0.0': { resolved: SLEEP_V2.version, registryHash: expectedHash(SLEEP_V2) },
    });
  });

  it('locks multiple specifiers of the same plugin from one workflow', async () => {
    const fixture = await makeFixture('multi-spec-same-workflow');
    const depV1: PluginDependency = { plugin: SLEEP_PLUGIN.name, specifier: '^1.0.0' };
    const depV2: PluginDependency = { plugin: SLEEP_PLUGIN.name, specifier: '^2.0.0' };
    await installFakePlugin(envDirFor(fixture.workspaceDir, depV1), SLEEP_PLUGIN);
    await installFakePlugin(envDirFor(fixture.workspaceDir, depV2), SLEEP_V2);

    await fs.writeFile(
      fixture.workflowFile,
      workflowYaml('multi-spec', [
        { plugin: SLEEP_PLUGIN, specifier: '^1.0.0' },
        { plugin: SLEEP_V2, specifier: '^2.0.0' },
      ]),
      'utf-8',
    );

    execFileSync(
      process.execPath,
      [CLI_ENTRY, 'workflow', 'lock', fixture.workflowFile, '--workspace', fixture.workspaceFile],
      { cwd: fixture.workspaceDir, encoding: 'utf-8', stdio: 'pipe' },
    );

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(lock?.dependencies[SLEEP_PLUGIN.name]).toEqual({
      '^1.0.0': { resolved: SLEEP_PLUGIN.version, registryHash: expectedHash(SLEEP_PLUGIN) },
      '^2.0.0': { resolved: SLEEP_V2.version, registryHash: expectedHash(SLEEP_V2) },
    });
  });

  it('re-locking one specifier leaves sibling specifiers and packages untouched', async () => {
    const fixture = await makeFixture('sibling-entries');
    const sibling = { resolved: '9.9.9', registryHash: 'sibling-hash' };
    await writeRawboxLock(fixture.workspaceDir, {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [SLEEP_PLUGIN.name]: { '^0.1.0': sibling },
        [QUEUE_PLUGIN.name]: { '^0.4.0': sibling },
      },
    });

    const result = await lockAt(fixture, SLEEP_PLUGIN, '^1.0.0');
    expect(result.changed).toEqual([SLEEP_PLUGIN.name]);

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(lock?.dependencies[SLEEP_PLUGIN.name]?.['^0.1.0']).toEqual(sibling);
    expect(lock?.dependencies[SLEEP_PLUGIN.name]?.['^1.0.0']?.registryHash).toBe(
      expectedHash(SLEEP_PLUGIN),
    );
    expect(lock?.dependencies[QUEUE_PLUGIN.name]).toEqual({ '^0.4.0': sibling });
  });

  it('sorts package names, then specifiers, so the file is byte-stable', async () => {
    const fixture = await makeFixture('sorted');
    const entry = { resolved: '1.0.0', registryHash: 'h' };
    const unsorted: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        'zeta-plugin': { '^2.0.0': entry, '^1.0.0': entry },
        'alpha-plugin': { 'file:b': entry, 'file:a': entry, '^3.0.0': entry },
      },
    };
    const reordered: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        'alpha-plugin': { '^3.0.0': entry, 'file:a': entry, 'file:b': entry },
        'zeta-plugin': { '^1.0.0': entry, '^2.0.0': entry },
      },
    };

    const lockPath = rawboxLockPath(fixture.workspaceDir);
    await writeRawboxLock(fixture.workspaceDir, unsorted);
    const first = await fs.readFile(lockPath, 'utf-8');
    await writeRawboxLock(fixture.workspaceDir, reordered);
    expect(await fs.readFile(lockPath, 'utf-8')).toBe(first);

    const parsed = YAML.parse(first) as RawboxLock;
    expect(Object.keys(parsed.dependencies)).toEqual(['alpha-plugin', 'zeta-plugin']);
    expect(Object.keys(parsed.dependencies['alpha-plugin'] ?? {})).toEqual([
      '^3.0.0',
      'file:a',
      'file:b',
    ]);
    expect(Object.keys(parsed.dependencies['zeta-plugin'] ?? {})).toEqual(['^1.0.0', '^2.0.0']);
  });

  it('verifies against the entry matching the declared specifier only', () => {
    const lock: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [SLEEP_PLUGIN.name]: {
          '^1.0.0': { resolved: '1.2.3', registryHash: 'hash-v1' },
          '^2.0.0': { resolved: '2.0.0', registryHash: 'hash-v2' },
        },
      },
    };

    const installed = {
      [SLEEP_PLUGIN.name]: {
        '^1.0.0': { registryHash: 'hash-v2' },
        '^2.0.0': { registryHash: 'hash-v2' },
        '^3.0.0': { registryHash: 'hash-v2' },
      },
    };
    expect(
      verifyRawboxLock(lock, installed, [{ plugin: SLEEP_PLUGIN.name, specifier: '^2.0.0' }]).isOk(),
    ).toBe(true);

    const mismatch = verifyRawboxLock(lock, installed, [
      { plugin: SLEEP_PLUGIN.name, specifier: '^1.0.0' },
    ]);
    expect(mismatch._unsafeUnwrapErr()).toContain('hash-v1');

    expect(
      verifyRawboxLock(lock, installed, [{ plugin: SLEEP_PLUGIN.name, specifier: '^3.0.0' }]).isOk(),
    ).toBe(true);
  });

  it('looks `file:` specifiers up by their canonical, relative form', () => {
    const lock: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [SLEEP_PLUGIN.name]: { 'file:plugins/alpha': { resolved: '1.0.0', registryHash: 'locked' } },
      },
    };

    const result = verifyRawboxLock(
      lock,
      { [SLEEP_PLUGIN.name]: { 'file:plugins/alpha': { registryHash: 'different' } } },
      [{ plugin: SLEEP_PLUGIN.name, specifier: 'file:./plugins/alpha/' }],
    );
    expect(result._unsafeUnwrapErr()).toContain('specifier: file:plugins/alpha');
  });
});

describe('readRawboxLock', () => {
  it('treats an absent lock as "resolve whatever is installed"', async () => {
    const fixture = await makeFixture('absent-lock');
    expect(await exists(rawboxLockPath(fixture.workspaceDir))).toBe(false);

    const result = await readRawboxLock(fixture.workspaceDir);
    expect(result._unsafeUnwrap()).toBeUndefined();
  });

  it('rejects a lock that exists but does not validate', async () => {
    const fixture = await makeFixture('corrupt-lock');
    await fs.writeFile(
      rawboxLockPath(fixture.workspaceDir),
      YAML.stringify({ version: '99', dependencies: {} }),
      'utf-8',
    );

    const message = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrapErr();
    expect(message).toContain(RAWBOX_LOCK_FILENAME);
    expect(message).toContain('workflow lock');
  });

  it('accepts a JSON lock as well as a YAML one', async () => {
    const fixture = await makeFixture('json-lock');
    const lock: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [SLEEP_PLUGIN.name]: { '^1.0.0': { resolved: '1.0.0', registryHash: 'abc' } },
      },
    };
    await fs.writeFile(
      rawboxLockPath(fixture.workspaceDir),
      JSON.stringify(lock, null, 2),
      'utf-8',
    );

    expect((await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap()).toEqual(lock);
  });

  it('round-trips a lock written directly with writeRawboxLock', async () => {
    const fixture = await makeFixture('direct-write');
    const lock: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [QUEUE_PLUGIN.name]: { '^0.4.0': { resolved: '0.4.0', registryHash: 'ffff' } },
        [SLEEP_PLUGIN.name]: { '^1.2.0': { resolved: '1.2.3', registryHash: 'aaaa' } },
      },
    };

    const written = (await writeRawboxLock(fixture.workspaceDir, lock))._unsafeUnwrap();
    expect(written).toBe(rawboxLockPath(fixture.workspaceDir));
    expect((await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap()).toEqual(lock);
  });
});

describe('verifyRawboxLock', () => {
  it('is a hard error naming the package and the remedy when a hash moved', async () => {
    const before = await makeFixture('mismatch-before', [SLEEP_PLUGIN]);
    const after = await makeFixture('mismatch-after', [
      { ...SLEEP_PLUGIN, version: '2.0.0', operation: 'time/sleep-v2' },
    ]);

    const lock = (
      await lockWorkspacePlugins({
        workspaceDir: before.workspaceDir,
        dependencies: before.dependencies,
      })
    )._unsafeUnwrap().lock;

    const installed = installedMap(
      (await resolvePluginLockEntries(after.targets))._unsafeUnwrap(),
    );

    const result = verifyRawboxLock(lock, installed, after.dependencies);
    expect(result.isErr()).toBe(true);

    const message = result._unsafeUnwrapErr();
    expect(message).toContain(SLEEP_PLUGIN.name);
    expect(message).toContain(expectedHash(SLEEP_PLUGIN));
    expect(message).toContain(installed[SLEEP_PLUGIN.name]!['^1.0.0']!.registryHash);
    expect(message).toContain('npx rawbox-cli workflow lock');
  });

  it('reports every mismatched package, not just the first', () => {
    const lock: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [SLEEP_PLUGIN.name]: { '^1.0.0': { resolved: '1.0.0', registryHash: 'aaaa' } },
        [QUEUE_PLUGIN.name]: { '^1.0.0': { resolved: '1.0.0', registryHash: 'bbbb' } },
      },
    };

    const message = verifyRawboxLock(
      lock,
      {
        [SLEEP_PLUGIN.name]: { '^1.0.0': { registryHash: 'zzzz' } },
        [QUEUE_PLUGIN.name]: { '^1.0.0': { registryHash: 'yyyy' } },
      },
      dependenciesFor([SLEEP_PLUGIN, QUEUE_PLUGIN]),
    )._unsafeUnwrapErr();

    expect(message).toContain(SLEEP_PLUGIN.name);
    expect(message).toContain(QUEUE_PLUGIN.name);
  });

  it('treats an absent lock, and an absent entry, as unlocked', () => {
    expect(
      verifyRawboxLock(
        undefined,
        { [SLEEP_PLUGIN.name]: { '^1.0.0': { registryHash: 'aaaa' } } },
        dependenciesFor([SLEEP_PLUGIN]),
      ).isOk(),
    ).toBe(true);

    const partial: RawboxLock = {
      version: RAWBOX_LOCK_VERSION,
      dependencies: {
        [SLEEP_PLUGIN.name]: { '^1.0.0': { resolved: '1.0.0', registryHash: 'aaaa' } },
      },
    };
    expect(
      verifyRawboxLock(
        partial,
        {
          [SLEEP_PLUGIN.name]: { '^1.0.0': { registryHash: 'aaaa' } },
          [QUEUE_PLUGIN.name]: { '^1.0.0': { registryHash: 'anything' } },
        },
        dependenciesFor([SLEEP_PLUGIN, QUEUE_PLUGIN]),
      ).isOk(),
    ).toBe(true);
  });
});

describe('locking never touches the workflow file', () => {
  it('leaves the workflow byte-identical across a full lock run', async () => {
    const fixture = await makeFixture('untouched', [SLEEP_PLUGIN, QUEUE_PLUGIN]);

    const before = await fs.readFile(fixture.workflowFile);
    const beforeHash = await sha256OfFile(fixture.workflowFile);
    const beforeStat = await fs.stat(fixture.workflowFile);

    const result = await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: fixture.dependencies,
    });
    expect(result.isOk()).toBe(true);

    const after = await fs.readFile(fixture.workflowFile);
    expect(await sha256OfFile(fixture.workflowFile)).toBe(beforeHash);
    expect(after.equals(before)).toBe(true);
    expect((await fs.stat(fixture.workflowFile)).mtimeMs).toBe(beforeStat.mtimeMs);

    expect(await exists(rawboxLockPath(fixture.workspaceDir))).toBe(true);
  });

  it('leaves the workflow byte-identical after `rawbox-cli workflow lock`', async () => {
    expect(
      await exists(CLI_ENTRY),
      `${CLI_ENTRY} is not built — run \`npm run build:all\` before \`test:all\`.`,
    ).toBe(true);

    const fixture = await makeFixture('cli-untouched', [SLEEP_PLUGIN, QUEUE_PLUGIN]);
    const beforeHash = await sha256OfFile(fixture.workflowFile);
    const beforeStat = await fs.stat(fixture.workflowFile);

    execFileSync(
      process.execPath,
      [
        CLI_ENTRY,
        'workflow',
        'lock',
        fixture.workflowFile,
        '--workspace',
        fixture.workspaceFile,
      ],
      { cwd: fixture.workspaceDir, encoding: 'utf-8', stdio: 'pipe' },
    );

    expect(await sha256OfFile(fixture.workflowFile)).toBe(beforeHash);
    expect((await fs.stat(fixture.workflowFile)).mtimeMs).toBe(beforeStat.mtimeMs);

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(lock?.dependencies[SLEEP_PLUGIN.name]?.['^1.0.0']?.registryHash).toBe(expectedHash(SLEEP_PLUGIN));
    expect(lock?.dependencies[QUEUE_PLUGIN.name]?.['^1.0.0']?.registryHash).toBe(expectedHash(QUEUE_PLUGIN));
  });

  it('discovers the workspace without --workspace', async () => {
    expect(
      await exists(CLI_ENTRY),
      `${CLI_ENTRY} is not built — run \`npm run build:all\` before \`test:all\`.`,
    ).toBe(true);

    const fixture = await makeFixture('cli-discovery');

    execFileSync(
      process.execPath,
      [CLI_ENTRY, 'workflow', 'lock', fixture.workflowFile],
      { cwd: sandboxRoot, encoding: 'utf-8', stdio: 'pipe' },
    );

    const lock = (await readRawboxLock(fixture.workspaceDir))._unsafeUnwrap();
    expect(lock?.dependencies[SLEEP_PLUGIN.name]?.['^1.0.0']?.registryHash).toBe(expectedHash(SLEEP_PLUGIN));
  });

  it('refuses to lock a mismatched version found by walking up out of an empty envDir', async () => {
    const fixture = await makeFixture('walkup-mismatch');
    // Install version 1.2.3 directly in workspaceDir/node_modules, NOT in the env.
    await installFakePlugin(fixture.workspaceDir, SLEEP_PLUGIN);
    const dependencies = dependenciesFor([SLEEP_PLUGIN], '^2.0.0');

    const result = await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies,
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toContain(SLEEP_PLUGIN.version);
    expect(result._unsafeUnwrapErr()).toContain('^2.0.0');
    expect(await exists(rawboxLockPath(fixture.workspaceDir))).toBe(false);
  });

  it('attaches specifierWarning when resolvePluginLockEntries resolves an uncomparable specifier outside envDir', async () => {
    const fixture = await makeFixture('lock-uncomparable-warning');
    await installFakePlugin(fixture.workspaceDir, SLEEP_PLUGIN);

    const result = await resolvePluginLockEntries([
      {
        plugin: SLEEP_PLUGIN.name,
        specifier: 'latest',
        resolveFrom: [fixture.workspaceDir],
        envDir: path.join(fixture.workspaceDir, 'empty-env'),
      },
    ]);

    expect(result.isOk()).toBe(true);
    const [entry] = result._unsafeUnwrap();
    expect(entry?.specifierWarning).toContain(SLEEP_PLUGIN.name);
    expect(entry?.specifierWarning).toContain('latest');
    expect(entry?.specifierWarning).toContain(SLEEP_PLUGIN.version);
  });

  it('returns err instead of rejecting when acquiring the lock file fails', async () => {
    const fixture = await makeFixture('lock-fs-error');
    const mutexPath = `${rawboxLockPath(fixture.workspaceDir)}.mutex`;
    // A directory at the mutex path makes snapshotLock throw EISDIR inside withFileLock.
    await fs.mkdir(mutexPath, { recursive: true });

    const result = await lockWorkspacePlugins({
      workspaceDir: fixture.workspaceDir,
      dependencies: fixture.dependencies,
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr()).toMatch(/EISDIR|illegal operation/i);
  });

  it('returns err instead of rejecting when waiting for the lock times out', async () => {
    const fixture = await makeFixture('lock-timeout');

    vi.resetModules();
    vi.doMock('../../src/utils/file-lock.js', () => ({
      withFileLock: async () => {
        throw new Error('Timed out waiting for the lock at "rawbox.lock.mutex"');
      },
    }));

    try {
      const { lockWorkspacePlugins: lockWithTimeout } = await import('../../src/workflow/lock.js');
      const result = await lockWithTimeout({
        workspaceDir: fixture.workspaceDir,
        dependencies: fixture.dependencies,
      });

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr()).toContain('Timed out waiting for the lock');
    } finally {
      vi.doUnmock('../../src/utils/file-lock.js');
      vi.resetModules();
    }
  });
});
