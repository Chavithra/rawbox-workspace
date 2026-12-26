import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { ContractRegistryCache } from '@rawbox/plugin/core';

import {
  contractRegistrySpecifier,
  loadPluginContractRegistry,
} from '../../src/workflow/plugin-registry-loader.js';
import { loadPluginDependencies } from '../../src/workflow/plugin-dependencies.js';
import { resolvePluginLockEntries } from '../../src/workflow/lock.js';

// ---------------------------------------------------------------------------
// The shared core behind `loadPluginDependencies`,
// `resolvePluginLockEntries` and `workflow verify`'s `loadPluginRegistries`.
//
// The interesting part of this file is the *asymmetry* the three callers keep:
// only the runner may fall back to the bare specifier. See the second describe
// block — that is the property a naive unification silently destroys, in either
// direction (removing it breaks running a workflow against a workspace-linked
// plugin; leaking it makes locking and verifying record the runner's own
// dependency tree instead of the workspace's).
// ---------------------------------------------------------------------------

/**
 * A package that really is installed for `@rawbox/runner` — it is a sibling
 * workspace package of it — but is *not* installed under any temp directory.
 * That gap is exactly what tells a bare-specifier resolution apart from a
 * base-directory one.
 */
const RUNNER_VISIBLE_PLUGIN = '@rawbox/rawbox-plugin-default';

let sandbox: string;
/** Two bases with no `node_modules` anywhere at or above them. */
let emptyBaseA: string;
let emptyBaseB: string;
/** A base holding a hand-written, importable plugin. */
let installedBase: string;

const FIXTURE_PLUGIN = '@fixture/rawbox-plugin-loader';

/**
 * Writes a build-free plugin into `<base>/node_modules/<name>`: a package.json
 * exporting `./contract-registry` plus a plain ESM module behind it. `body` is
 * the module source, so a test can make it default-export a registry, export
 * something registry-shaped under another name, export nothing usable, or throw
 * on evaluation.
 */
async function installPlugin(
  base: string,
  name: string,
  body: string,
): Promise<string> {
  const dir = path.join(base, 'node_modules', ...name.split('/'));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name,
        version: '3.1.4',
        type: 'module',
        exports: { './contract-registry': './contract-registry.js' },
      },
      null,
      2,
    ),
    'utf-8',
  );
  await fs.writeFile(path.join(dir, 'contract-registry.js'), body, 'utf-8');
  return path.join(dir, 'contract-registry.js');
}

function registrySource(marker: string): string {
  return `export default { contractRecord: { './${marker}.definition.js': { type: 'operation' } } };\n`;
}

beforeAll(async () => {
  // `os.tmpdir()` matters: a directory *inside* this repo would resolve
  // `@rawbox/rawbox-plugin-default` through the ordinary node_modules walk-up
  // to the monorepo root, and every assertion below would pass for the wrong
  // reason.
  sandbox = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-registry-loader-'));
  emptyBaseA = path.join(sandbox, 'empty-a');
  emptyBaseB = path.join(sandbox, 'empty-b');
  installedBase = path.join(sandbox, 'installed');
  await fs.mkdir(emptyBaseA, { recursive: true });
  await fs.mkdir(emptyBaseB, { recursive: true });
  await fs.mkdir(installedBase, { recursive: true });
  await installPlugin(installedBase, FIXTURE_PLUGIN, registrySource('alpha'));
});

afterAll(async () => {
  await fs.rm(sandbox, { recursive: true, force: true }).catch(() => {});
});

describe('loadPluginContractRegistry', () => {
  it('builds the specifier every plugin publishes its registry under', () => {
    expect(contractRegistrySpecifier('@acme/rawbox-plugin-kraken')).toBe(
      '@acme/rawbox-plugin-kraken/contract-registry',
    );
  });

  it('resolves from a base directory and reports the path it imported', async () => {
    const cache = new ContractRegistryCache();
    const result = await loadPluginContractRegistry(FIXTURE_PLUGIN, {
      resolveFrom: [installedBase],
      registryCache: cache,
    });

    const loaded = result._unsafeUnwrap();
    expect(loaded.packageName).toBe(FIXTURE_PLUGIN);
    expect(loaded.registryPath).toBe(
      path.join(installedBase, 'node_modules', ...FIXTURE_PLUGIN.split('/'), 'contract-registry.js'),
    );

    // The single-pass invariant every caller depends on: the hash came from the
    // `addContractRegistry` call that filled this very cache.
    expect(cache.getContractRegistry(loaded.registryHash)).toBeDefined();
    expect(loaded.registryHash).toBe(
      ContractRegistryCache.computeHash(loaded.registry),
    );
  });

  it('hashes without caching when no cache is supplied', async () => {
    const result = await loadPluginContractRegistry(FIXTURE_PLUGIN, {
      resolveFrom: [installedBase],
    });
    expect(result._unsafeUnwrap().registryHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('tries bases in order, taking the first that resolves', async () => {
    const winner = path.join(sandbox, 'ordered-winner');
    const loser = path.join(sandbox, 'ordered-loser');
    await fs.mkdir(winner, { recursive: true });
    await fs.mkdir(loser, { recursive: true });
    await installPlugin(winner, 'rawbox-plugin-ordered', registrySource('winner'));
    await installPlugin(loser, 'rawbox-plugin-ordered', registrySource('loser'));

    const result = await loadPluginContractRegistry('rawbox-plugin-ordered', {
      resolveFrom: [emptyBaseA, winner, loser],
    });

    expect(Object.keys(result._unsafeUnwrap().registry.contractRecord)).toEqual([
      './winner.definition.js',
    ]);
  });

  it('reports every base it searched when nothing resolves', async () => {
    const failure = (
      await loadPluginContractRegistry(FIXTURE_PLUGIN, {
        resolveFrom: [emptyBaseA, emptyBaseB],
      })
    )._unsafeUnwrapErr();

    expect(failure.kind).toBe('unresolved');
    if (failure.kind !== 'unresolved') return;
    expect(failure.specifier).toBe(`${FIXTURE_PLUGIN}/contract-registry`);
    expect(failure.searchedList).toEqual([emptyBaseA, emptyBaseB]);
    // Node's own text is carried through so a single-base caller can quote it
    // verbatim rather than inventing a vaguer sentence.
    expect(failure.cause).toBeDefined();
  });

  it('separates "found but broken" from "not found"', async () => {
    const throwing = path.join(sandbox, 'throwing');
    await fs.mkdir(throwing, { recursive: true });
    const registryPath = await installPlugin(
      throwing,
      'rawbox-plugin-throwing',
      'throw new Error("registry blew up at import time");\n',
    );

    const failure = (
      await loadPluginContractRegistry('rawbox-plugin-throwing', {
        resolveFrom: [throwing],
      })
    )._unsafeUnwrapErr();

    expect(failure.kind).toBe('import-failed');
    if (failure.kind !== 'import-failed') return;
    expect(failure.registryPath).toBe(registryPath);
    expect(failure.cause).toContain('registry blew up at import time');
  });

  it('rejects a module whose default export carries no contractRecord', async () => {
    const notARegistry = path.join(sandbox, 'not-a-registry');
    await fs.mkdir(notARegistry, { recursive: true });
    const registryPath = await installPlugin(
      notARegistry,
      'rawbox-plugin-empty',
      'export default { somethingElse: true };\n',
    );

    const failure = (
      await loadPluginContractRegistry('rawbox-plugin-empty', {
        resolveFrom: [notARegistry],
      })
    )._unsafeUnwrapErr();

    expect(failure.kind).toBe('not-a-registry');
    if (failure.kind !== 'not-a-registry') return;
    expect(failure.registryPath).toBe(registryPath);
  });

  // -------------------------------------------------------------------------
  // Nothing throws across this function's boundary. The registry is
  // third-party data that just crossed `import()`; every caller up to
  // `runWorkflowInstance` declares a `Result` and catches nothing, so a throw
  // here used to become an unhandled rejection in the CLI.
  // -------------------------------------------------------------------------

  it('rejects a contractRecord that is present but null as not-a-registry, never a throw', async () => {
    const nullRecord = path.join(sandbox, 'null-record');
    await fs.mkdir(nullRecord, { recursive: true });
    await installPlugin(
      nullRecord,
      'rawbox-plugin-null-record',
      'export default { contractRecord: null };\n',
    );

    // `'contractRecord' in candidate` is true here; `Object.keys(null)` inside
    // the hash is what used to throw.
    const result = await loadPluginContractRegistry('rawbox-plugin-null-record', {
      resolveFrom: [nullRecord],
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().kind).toBe('not-a-registry');
  });

  it('rejects a contractRecord that is an array as not-a-registry', async () => {
    const arrayRecord = path.join(sandbox, 'array-record');
    await fs.mkdir(arrayRecord, { recursive: true });
    await installPlugin(
      arrayRecord,
      'rawbox-plugin-array-record',
      'export default { contractRecord: [] };\n',
    );

    const result = await loadPluginContractRegistry('rawbox-plugin-array-record', {
      resolveFrom: [arrayRecord],
    });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().kind).toBe('not-a-registry');
  });

  it('reports a contractRecord that cannot be hashed as an Err naming the cause, never a throw', async () => {
    const unhashable = path.join(sandbox, 'unhashable');
    await fs.mkdir(unhashable, { recursive: true });
    await installPlugin(
      unhashable,
      'rawbox-plugin-unhashable',
      // A `BigInt` inside a contract: `JSON.stringify` has no encoding for it
      // and throws from inside `computeHash`.
      "export default { contractRecord: { './big.definition.js': { type: 'operation', limit: 10n } } };\n",
    );

    const result = await loadPluginContractRegistry('rawbox-plugin-unhashable', {
      resolveFrom: [unhashable],
      registryCache: new ContractRegistryCache(),
    });

    expect(result.isErr()).toBe(true);
    const failure = result._unsafeUnwrapErr();
    expect(failure.kind).toBe('not-a-registry');
    if (failure.kind !== 'not-a-registry') return;
    expect(failure.cause).toContain('could not be hashed');
    expect(failure.cause).toContain('BigInt');
  });
});

// ---------------------------------------------------------------------------
// The bare-specifier fallback belongs to exactly one caller
//
// A run's `loadPluginDependencies` falls back to importing the bare specifier from
// the runner's own module graph. That is why a workflow can name
// `@rawbox/rawbox-plugin-default` and have it load inside this monorepo, where
// the plugin is a linked sibling package rather than something installed under
// the workspace.
//
// `resolvePluginLockEntries` and `workflow verify` must NOT inherit it: both
// answer a question about one specific workspace's install, and a fallback would
// turn "not installed here" into a confident wrong answer — a lock recording the
// runner's dependency tree, or a verify that passes for a workspace where the
// plugin is genuinely absent.
//
// Every assertion below runs against the same two empty temp bases, so the only
// variable is whether the fallback is enabled.
// ---------------------------------------------------------------------------

describe('bare-specifier fallback', () => {
  it('is off by default: a runner-visible package does not resolve from an unrelated base', async () => {
    const failure = (
      await loadPluginContractRegistry(RUNNER_VISIBLE_PLUGIN, {
        resolveFrom: [emptyBaseA, emptyBaseB],
      })
    )._unsafeUnwrapErr();

    expect(failure.kind).toBe('unresolved');
  });

  it('resolves that same package once explicitly enabled', async () => {
    const cache = new ContractRegistryCache();
    const loaded = (
      await loadPluginContractRegistry(RUNNER_VISIBLE_PLUGIN, {
        resolveFrom: [emptyBaseA, emptyBaseB],
        registryCache: cache,
        bareSpecifierFallback: true,
      })
    )._unsafeUnwrap();

    expect(loaded.registryHash).toMatch(/^[a-f0-9]{64}$/);
    // Node found it, so the path is the one the registry declares for itself.
    expect(loaded.registryPath).toBe(
      createRequire(import.meta.url).resolve(`${RUNNER_VISIBLE_PLUGIN}/contract-registry`),
    );
    expect(cache.getContractRegistry(loaded.registryHash)).toBeDefined();
  });

  it('refuses a registry whose location is unknown instead of caching it', async () => {
    // Only the fallback depends on what the registry declares: a base directory
    // gives the loader the path itself.
    const name = 'rawbox-plugin-without-a-path';
    vi.doMock(`${name}/contract-registry`, () => ({
      default: { contractRecord: {}, contractRegistryPath: 'not/absolute.js' },
      contractRegistry: undefined,
    }));
    const cache = new ContractRegistryCache();
    const addSpy = vi.spyOn(cache, 'addContractRegistry');

    const failure = (
      await loadPluginContractRegistry(name, {
        resolveFrom: [],
        registryCache: cache,
        bareSpecifierFallback: true,
      })
    )._unsafeUnwrapErr();

    expect(failure).toMatchObject({
      kind: 'not-a-registry',
      cause: expect.stringContaining('contractRegistryPath is not an absolute path'),
    });
    expect(addSpy).not.toHaveBeenCalled();
  });

  it('applies to loadPluginDependencies when the run asks for it', async () => {
    const dependency = { plugin: RUNNER_VISIBLE_PLUGIN, specifier: '*' };
    const result = await loadPluginDependencies([dependency], new ContractRegistryCache(), {
      resolveFromFor: () => [emptyBaseA, emptyBaseB],
      bareSpecifierFallback: true,
    });

    expect(result.skipped).toEqual([]);
    expect(result.loaded).toEqual([dependency]);
  });

  it('does not leak into resolvePluginLockEntries', async () => {
    // Same package, same empty base the runner just succeeded from. Locking must
    // fail rather than record a version and hash that describe the runner's own
    // installation of the plugin instead of the workspace's.
    const result = await resolvePluginLockEntries([
      { plugin: RUNNER_VISIBLE_PLUGIN, specifier: '*', resolveFrom: emptyBaseA },
    ]);

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr();
    expect(message).toContain(RUNNER_VISIBLE_PLUGIN);
    expect(message).toContain(emptyBaseA);
    expect(message).toContain('workspace setup');
  });

  it('does not leak into the option shape `workflow verify` uses', async () => {
    // `loadPluginRegistries` is module-private to the CLI, so what is pinned
    // here is the contract it calls the loader with: a directory *list* and no
    // fallback. If the default ever flipped, this fails and verify would start
    // passing for workspaces whose plugins are not installed.
    const result = await loadPluginContractRegistry(RUNNER_VISIBLE_PLUGIN, {
      resolveFrom: [emptyBaseA, emptyBaseB],
      registryCache: new ContractRegistryCache(),
    });

    expect(result.isErr()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// M12: Specifier verification outside the dependency's own env
// ---------------------------------------------------------------------------

describe('declaredSpecifier verification outside own env', () => {
  it('rejects a semver mismatch outside envDir without importing or caching the module', async () => {
    const mismatchBase = path.join(sandbox, 'mismatch-no-import');
    await fs.mkdir(mismatchBase, { recursive: true });
    const registryPath = await installPlugin(
      mismatchBase,
      'rawbox-plugin-mismatch-no-import',
      'throw new Error("must not execute a mismatched version");\n',
    );
    const cache = new ContractRegistryCache();
    const addSpy = vi.spyOn(cache, 'addContractRegistry');

    const failure = (
      await loadPluginContractRegistry('rawbox-plugin-mismatch-no-import', {
        resolveFrom: [mismatchBase],
        declaredSpecifier: '^2.0.0',
        envDir: path.join(sandbox, 'unrelated-empty-env'),
        registryCache: cache,
      })
    )._unsafeUnwrapErr();

    expect(failure).toEqual({
      kind: 'specifier-mismatch',
      packageName: 'rawbox-plugin-mismatch-no-import',
      specifier: 'rawbox-plugin-mismatch-no-import/contract-registry',
      declaredSpecifier: '^2.0.0',
      installedVersion: '3.1.4',
      registryPath,
    });
    expect(addSpy).not.toHaveBeenCalled();
  });

  it('rejects a semver mismatch via bareSpecifierFallback without caching', async () => {
    const cache = new ContractRegistryCache();
    const addSpy = vi.spyOn(cache, 'addContractRegistry');

    const failure = (
      await loadPluginContractRegistry(RUNNER_VISIBLE_PLUGIN, {
        resolveFrom: [emptyBaseA],
        declaredSpecifier: '^99.0.0',
        envDir: path.join(sandbox, 'fallback-empty-env'),
        registryCache: cache,
        bareSpecifierFallback: true,
      })
    )._unsafeUnwrapErr();

    expect(failure).toEqual({
      kind: 'specifier-mismatch',
      packageName: RUNNER_VISIBLE_PLUGIN,
      specifier: `${RUNNER_VISIBLE_PLUGIN}/contract-registry`,
      declaredSpecifier: '^99.0.0',
      installedVersion: '0.1.0',
      registryPath: createRequire(import.meta.url).resolve(`${RUNNER_VISIBLE_PLUGIN}/contract-registry`),
    });
    expect(addSpy).not.toHaveBeenCalled();
  });

  it('accepts a matching semver range via bareSpecifierFallback with no warning', async () => {
    const loaded = (
      await loadPluginContractRegistry(RUNNER_VISIBLE_PLUGIN, {
        resolveFrom: [emptyBaseA],
        declaredSpecifier: '^0.1.0',
        bareSpecifierFallback: true,
      })
    )._unsafeUnwrap();

    expect(loaded.specifierWarning).toBeUndefined();
  });

  it('skips verification (no error, no warning) when resolved inside envDir', async () => {
    const envDir = path.join(sandbox, 'own-env-trusted');
    await fs.mkdir(envDir, { recursive: true });
    await installPlugin(envDir, 'rawbox-plugin-own-env', registrySource('own'));

    const loaded = (
      await loadPluginContractRegistry('rawbox-plugin-own-env', {
        resolveFrom: [envDir],
        declaredSpecifier: '^2.0.0',
        envDir,
      })
    )._unsafeUnwrap();

    expect(loaded.specifierWarning).toBeUndefined();
  });

  it('skips verification for a symlinked file: package inside envDir', async () => {
    const srcDir = path.join(sandbox, 'linked-src');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(
      path.join(srcDir, 'package.json'),
      JSON.stringify({
        name: 'rawbox-plugin-linked-env',
        version: '1.0.0',
        type: 'module',
        exports: { './contract-registry': './contract-registry.js' },
      }),
    );
    await fs.writeFile(path.join(srcDir, 'contract-registry.js'), registrySource('linked'));

    const envDir = path.join(sandbox, 'linked-env');
    await fs.mkdir(path.join(envDir, 'node_modules'), { recursive: true });
    await fs.symlink(srcDir, path.join(envDir, 'node_modules', 'rawbox-plugin-linked-env'));

    const loaded = (
      await loadPluginContractRegistry('rawbox-plugin-linked-env', {
        resolveFrom: [envDir],
        declaredSpecifier: 'file:./linked-src',
        envDir,
      })
    )._unsafeUnwrap();

    expect(loaded.specifierWarning).toBeUndefined();
  });

  it('rejects when envDir is empty and Node walks upward to a mismatched parent node_modules', async () => {
    const parent = path.join(sandbox, 'walkup-mismatch');
    const envDir = path.join(parent, 'envs', 'deadbeefdeadbeef');
    await fs.mkdir(envDir, { recursive: true });
    const registryPath = await installPlugin(parent, 'rawbox-plugin-walkup', registrySource('hoisted'));

    const failure = (
      await loadPluginContractRegistry('rawbox-plugin-walkup', {
        resolveFrom: [envDir, parent],
        declaredSpecifier: '^2.0.0',
        envDir,
      })
    )._unsafeUnwrapErr();

    expect(failure).toMatchObject({
      kind: 'specifier-mismatch',
      installedVersion: '3.1.4',
      declaredSpecifier: '^2.0.0',
      registryPath,
    });
  });

  it.each([
    'file:./plugins/local',
    'git+https://github.com/org/repo.git',
    'latest',
  ])('warns for uncomparable specifier %j resolved outside envDir', async (declaredSpecifier) => {
    const loaded = (
      await loadPluginContractRegistry(FIXTURE_PLUGIN, {
        resolveFrom: [installedBase],
        declaredSpecifier,
        envDir: path.join(sandbox, 'uncomparable-empty-env'),
      })
    )._unsafeUnwrap();

    expect(loaded.specifierWarning).toContain(FIXTURE_PLUGIN);
    expect(loaded.specifierWarning).toContain(declaredSpecifier);
    expect(loaded.specifierWarning).toContain('3.1.4');
    expect(loaded.specifierWarning).toContain('workspace setup');
  });

  it('warns for an uncomparable specifier resolved via bareSpecifierFallback', async () => {
    const loaded = (
      await loadPluginContractRegistry(RUNNER_VISIBLE_PLUGIN, {
        resolveFrom: [emptyBaseA],
        declaredSpecifier: 'latest',
        bareSpecifierFallback: true,
      })
    )._unsafeUnwrap();

    expect(loaded.specifierWarning).toContain(RUNNER_VISIBLE_PLUGIN);
    expect(loaded.specifierWarning).toContain('latest');
    expect(loaded.specifierWarning).toContain('0.1.0');
  });

  it('rejects a mismatched bareSpecifierFallback plugin resolved on disk without executing its top-level code', async () => {
    const fallbackBase = path.join(sandbox, 'fallback-mismatch-no-exec');
    await fs.mkdir(fallbackBase, { recursive: true });
    const name = 'rawbox-plugin-fallback-mismatch-no-exec';
    const specifier = `${name}/contract-registry`;
    const registryPath = await installPlugin(
      fallbackBase,
      name,
      'throw new Error("must not execute a mismatched fallback module");\n',
    );
    let executed = false;

    vi.resetModules();
    vi.doMock('node:module', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:module')>();
      return {
        ...actual,
        createRequire: (anchor: string | URL) => {
          const req = actual.createRequire(anchor);
          const anchorText = String(anchor);
          if (anchorText.endsWith('__rawbox_registry_resolution__.cjs')) {
            return req;
          }
          const resolve = ((id: string, options?: unknown) =>
            id === specifier
              ? registryPath
              : req.resolve(id, options as Parameters<typeof req.resolve>[1])) as typeof req.resolve;
          return Object.assign(req, { resolve });
        },
      };
    });
    vi.doMock(specifier, () => {
      executed = true;
      return {
        default: { contractRecord: {}, contractRegistryPath: registryPath },
        contractRegistry: undefined,
      };
    });

    try {
      const { loadPluginContractRegistry: loadIsolated } = await import(
        '../../src/workflow/plugin-registry-loader.js'
      );
      const cache = new ContractRegistryCache();
      const addSpy = vi.spyOn(cache, 'addContractRegistry');

      const failure = (
        await loadIsolated(name, {
          resolveFrom: [emptyBaseA],
          declaredSpecifier: '^2.0.0',
          envDir: path.join(sandbox, 'fallback-mismatch-empty-env'),
          registryCache: cache,
          bareSpecifierFallback: true,
        })
      )._unsafeUnwrapErr();

      expect(failure).toEqual({
        kind: 'specifier-mismatch',
        packageName: name,
        specifier,
        declaredSpecifier: '^2.0.0',
        installedVersion: '3.1.4',
        registryPath,
      });
      expect(executed).toBe(false);
      expect(addSpy).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('node:module');
      vi.doUnmock(specifier);
      vi.resetModules();
    }
  });
});
