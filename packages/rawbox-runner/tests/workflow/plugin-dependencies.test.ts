import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractRegistryCache } from '@rawbox/plugin/core';
import {
  findUnresolvedPlugins,
  loadPluginDependencies,
} from '../../src/workflow/plugin-dependencies.js';
import { resolveDependencyEnvDir } from '../../src/workflow/dependency-env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** The plugin every fixture below runs against; a real, built workspace package. */
const DEFAULT_PLUGIN = '@rawbox/rawbox-plugin-default';

/**
 * Writes a fake node_modules entry inside `root` that is genuinely importable:
 * a package.json with a `./contract-registry` export plus a real ESM module
 * behind it, so `loadPluginDependencies` can resolve *and*
 * import it. `marker` lands in `contractRecord` so a test can tell which
 * installation of the package actually got loaded.
 */
async function writeFakeRegistryPackage(
  root: string,
  name: string,
  marker: string,
  version = '1.0.0',
): Promise<void> {
  const dir = path.join(root, 'node_modules', ...name.split('/'));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name,
        version,
        keywords: ['rawbox-plugin'],
        exports: {
          './contract-registry': {
            types: './contract-registry.d.ts',
            default: './contract-registry.mjs',
          },
        },
      },
      null,
      2,
    ),
  );
  await fs.writeFile(
    path.join(dir, 'contract-registry.mjs'),
    [
      'export default {',
      `  contractRecord: { '${marker}': { type: 'marker' } },`,
      `  contractRegistryPath: '${name}/contract-registry',`,
      "  rawboxPluginVersion: '1.0.0',",
      '};',
      '',
    ].join('\n'),
  );
}

/** Loads one plugin the way a run does: its bases in order, then the bare specifier. */
async function loadOne(
  plugin: string,
  cache: ContractRegistryCache,
  resolveFrom: readonly string[],
) {
  const result = await loadPluginDependencies([{ plugin, specifier: '*' }], cache, {
    resolveFromFor: () => resolveFrom,
    bareSpecifierFallback: true,
  });
  const ref = result.registryHashByDependency[plugin]?.['*'];
  return {
    ...result,
    ref,
    registry: ref && cache.getContractRegistry(ref.registryHash),
  };
}

describe('loadPluginDependencies', () => {
  let root: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-load-deps-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('returns hashes that resolve in the cache it filled', async () => {
    const result = await loadOne(DEFAULT_PLUGIN, new ContractRegistryCache(), [
      path.resolve(__dirname, '..'),
    ]);

    expect(result.skipped).toEqual([]);
    expect(result.loaded).toEqual([{ plugin: DEFAULT_PLUGIN, specifier: '*' }]);
    expect(result.ref?.registryHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.registry).toBeDefined();
  });

  it('records an unloadable package in `skipped` instead of failing the batch', async () => {
    const missing = { plugin: '@rawbox/rawbox-plugin-does-not-exist', specifier: '*' };
    const present = { plugin: DEFAULT_PLUGIN, specifier: '*' };
    const result = await loadPluginDependencies([missing, present], new ContractRegistryCache(), {
      resolveFromFor: () => [path.resolve(__dirname, '..')],
      bareSpecifierFallback: true,
    });

    expect(result.loaded).toEqual([present]);
    expect(result.registryHashByDependency[missing.plugin]).toBeUndefined();
    expect(result.skipped).toEqual([
      { ...missing, reason: expect.stringContaining(missing.plugin) },
    ]);
  });

  it('uses the first base directory when it can resolve the package', async () => {
    const pluginName = 'rawbox-plugin-resolve-first';
    const baseA = path.join(root, 'base-a-wins');
    const baseB = path.join(root, 'base-b-loses');
    await writeFakeRegistryPackage(baseA, pluginName, 'from-base-a');
    await writeFakeRegistryPackage(baseB, pluginName, 'from-base-b');

    const { registry } = await loadOne(pluginName, new ContractRegistryCache(), [baseA, baseB]);

    expect(registry?.contractRecord).toHaveProperty('from-base-a');
    expect(registry?.contractRecord).not.toHaveProperty('from-base-b');
  });

  it('falls through to a later base when an earlier one cannot resolve the package', async () => {
    const pluginName = 'rawbox-plugin-resolve-later';
    const baseEmpty = path.join(root, 'base-empty');
    const baseB = path.join(root, 'base-b-wins');
    await fs.mkdir(baseEmpty, { recursive: true });
    await writeFakeRegistryPackage(baseB, pluginName, 'from-base-b');

    const { registry } = await loadOne(pluginName, new ContractRegistryCache(), [baseEmpty, baseB]);

    expect(registry?.contractRecord).toHaveProperty('from-base-b');
  });

  it('prefers the env copy at `<targetFolder>/envs/<hash>/node_modules` over `<targetFolder>/node_modules`', async () => {
    // The base order `runWorkflowInstance` uses: the workflow's env first,
    // then its target folder. The env sits *inside* the target folder, so
    // Node's upward walk from it would reach the target's copy too — what
    // matters is that the env's own `node_modules` is checked first.
    const pluginName = 'rawbox-plugin-resolve-env-first';
    const targetFolder = path.join(root, 'env-precedence-target');
    const envDir = resolveDependencyEnvDir(targetFolder, {
      plugin: pluginName,
      specifier: '^2.0.0',
    });
    expect(envDir).toBe(path.join(targetFolder, 'envs', path.basename(envDir)));
    await writeFakeRegistryPackage(envDir, pluginName, 'from-env');
    await writeFakeRegistryPackage(targetFolder, pluginName, 'from-target-node-modules');

    const { registry } = await loadOne(pluginName, new ContractRegistryCache(), [
      envDir,
      targetFolder,
    ]);

    expect(registry?.contractRecord).toHaveProperty('from-env');
    expect(registry?.contractRecord).not.toHaveProperty('from-target-node-modules');
  });

  it('falls back to the bare specifier when no supplied base can resolve it', async () => {
    // Neither base has the package, so only the runner's own module graph,
    // which holds the workspace-linked default plugin, can have supplied it.
    const result = await loadOne(DEFAULT_PLUGIN, new ContractRegistryCache(), [
      path.join(root, 'bare-fallback-a'),
      path.join(root, 'bare-fallback-b'),
    ]);

    expect(result.ref?.registryHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.ref?.registryPath).toBe(
      createRequire(import.meta.url).resolve(`${DEFAULT_PLUGIN}/contract-registry`),
    );
  });

  it('loads distinct (plugin, specifier) entries from separate env directories', async () => {
    const targetFolder = path.join(root, 'target');
    const pluginName = 'rawbox-plugin-dep-versions';
    const depV1 = { plugin: pluginName, specifier: '^1.0.0' };
    const depV2 = { plugin: pluginName, specifier: '^2.0.0' };
    const envV1 = resolveDependencyEnvDir(targetFolder, depV1);
    const envV2 = resolveDependencyEnvDir(targetFolder, depV2);

    await writeFakeRegistryPackage(envV1, pluginName, 'op-v1', '1.0.0');
    await writeFakeRegistryPackage(envV2, pluginName, 'op-v2', '2.0.0');

    const cache = new ContractRegistryCache();
    const result = await loadPluginDependencies(
      [depV1, depV2],
      cache,
      {
        resolveFromFor: (dep) => [resolveDependencyEnvDir(targetFolder, dep), targetFolder],
        envDirFor: (dep) => resolveDependencyEnvDir(targetFolder, dep),
      },
    );

    expect(result.skipped).toEqual([]);
    expect(result.loaded).toEqual([depV1, depV2]);
    const refV1 = result.registryHashByDependency[pluginName]?.['^1.0.0'];
    const refV2 = result.registryHashByDependency[pluginName]?.['^2.0.0'];
    expect(refV1).toBeDefined();
    expect(refV2).toBeDefined();
    expect(refV1?.registryHash).not.toBe(refV2?.registryHash);
    expect(refV1?.registryPath).toContain(envV1);
    expect(refV2?.registryPath).toContain(envV2);
    expect(cache.getContractRegistry(refV1!.registryHash)?.contractRecord).toHaveProperty('op-v1');
    expect(cache.getContractRegistry(refV2!.registryHash)?.contractRecord).toHaveProperty('op-v2');
  });

  it('skips a semver mismatch resolved outside its own env without caching it', async () => {
    const pluginName = 'rawbox-plugin-dep-mismatch';
    const base = path.join(root, 'dep-mismatch-base');
    await writeFakeRegistryPackage(base, pluginName, 'v1', '1.0.0');
    const cache = new ContractRegistryCache();
    const dep = { plugin: pluginName, specifier: '^2.0.0' };

    const result = await loadPluginDependencies([dep], cache, {
      resolveFromFor: () => [base],
      envDirFor: () => path.join(root, 'dep-mismatch-empty-env'),
    });

    expect(result.loaded).toEqual([]);
    expect(result.registryHashByDependency).toEqual({});
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.plugin).toBe(pluginName);
    expect(result.skipped[0]?.specifier).toBe('^2.0.0');
    expect(result.skipped[0]?.reason).toContain('1.0.0');
    expect(result.skipped[0]?.reason).toContain('^2.0.0');
    expect(result.skipped[0]?.reason).toContain(base);
    expect(result.skipped[0]?.reason).toContain('workspace setup');
  });

  it('collects warnings in request order for uncomparable specifiers resolved outside env', async () => {
    const base = path.join(root, 'dep-uncomparable-base');
    await writeFakeRegistryPackage(base, 'rawbox-plugin-warn-a', 'a', '1.0.0');
    await writeFakeRegistryPackage(base, 'rawbox-plugin-warn-b', 'b', '2.0.0');
    const depA = { plugin: 'rawbox-plugin-warn-a', specifier: 'latest' };
    const depB = { plugin: 'rawbox-plugin-warn-b', specifier: 'file:./local-b' };

    const result = await loadPluginDependencies([depA, depB], new ContractRegistryCache(), {
      resolveFromFor: () => [base],
      envDirFor: () => path.join(root, 'dep-uncomparable-empty-env'),
    });

    expect(result.skipped).toEqual([]);
    expect(result.loaded).toEqual([depA, depB]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toMatchObject({
      plugin: depA.plugin,
      specifier: depA.specifier,
      message: expect.stringContaining('latest'),
    });
    expect(result.warnings[1]).toMatchObject({
      plugin: depB.plugin,
      specifier: depB.specifier,
      message: expect.stringContaining('file:./local-b'),
    });
  });
});

// ---------------------------------------------------------------------------
// findUnresolvedPlugins — the import-free pre-check behind `workflow run`'s
// auto-setup decision (rawbox-cli README, "Execute Workflow (`run` /
// `workflow run`)"). It must agree with what `loadPluginDependencies` would do.
// ---------------------------------------------------------------------------

describe('findUnresolvedPlugins', () => {
  let root: string;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-unresolved-'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reports nothing missing when every plugin resolves from a supplied base', async () => {
    const pluginName = 'rawbox-plugin-findunresolved-present';
    const base = path.join(root, 'present-base');
    await fs.mkdir(base, { recursive: true });
    await writeFakeRegistryPackage(base, pluginName, 'marker');

    expect(findUnresolvedPlugins([pluginName], [base])).toEqual([]);
  });

  it('reports a plugin installed nowhere as missing', () => {
    const missing = findUnresolvedPlugins(
      ['rawbox-plugin-findunresolved-nowhere'],
      [path.join(root, 'empty-base')],
    );
    expect(missing).toEqual(['rawbox-plugin-findunresolved-nowhere']);
  });

  it('never flags the runner\'s own sibling workspace package, matching the bare-specifier fallback a run takes', () => {
    // As the bare-specifier test above pins for the real load: this package
    // resolves with no base supplied at all, because it is a sibling workspace package of `@rawbox/runner`. The
    // pre-check must agree, or auto-setup would trigger on every run of the
    // fixtures this monorepo's own tests use.
    expect(
      findUnresolvedPlugins([DEFAULT_PLUGIN], [path.join(root, 'unrelated-empty-base')]),
    ).toEqual([]);
  });

  it('reports only the plugins that are actually missing out of a mixed list', async () => {
    const presentName = 'rawbox-plugin-findunresolved-mixed-present';
    const base = path.join(root, 'mixed-base');
    await fs.mkdir(base, { recursive: true });
    await writeFakeRegistryPackage(base, presentName, 'marker');

    const missing = findUnresolvedPlugins([presentName, 'rawbox-plugin-findunresolved-mixed-absent', DEFAULT_PLUGIN], [base]);
    expect(missing).toEqual(['rawbox-plugin-findunresolved-mixed-absent']);
  });

  it('never imports the plugin module — a package that throws on import still counts as resolvable', async () => {
    // The whole point of the pre-check is to stop short of `import()`. A
    // package that resolves but throws when actually loaded proves the
    // distinction: `findUnresolvedPlugins` must not report it as missing.
    const pluginName = 'rawbox-plugin-findunresolved-throws-on-import';
    const base = path.join(root, 'throws-base');
    const dir = path.join(base, 'node_modules', pluginName);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: pluginName,
        version: '1.0.0',
        keywords: ['rawbox-plugin'],
        exports: {
          './contract-registry': { default: './contract-registry.mjs' },
        },
      }),
    );
    await fs.writeFile(
      path.join(dir, 'contract-registry.mjs'),
      "throw new Error('boom: this module must never actually be imported by the pre-check');\n",
    );

    expect(findUnresolvedPlugins([pluginName], [base])).toEqual([]);

    // Sanity: the real load *does* fail on this fixture, proving the pre-check
    // above genuinely stopped short of importing rather than the fixture being
    // accidentally importable.
    const cache = new ContractRegistryCache();
    const loadResult = await loadOne(pluginName, cache, [base]);
    expect(loadResult.skipped[0]?.reason).toContain('boom');
  });
});
