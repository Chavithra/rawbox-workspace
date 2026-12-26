import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ok, err, type Result } from 'neverthrow';
import {
  ContractRegistryCache,
  type Contract,
  type ContractRegistry,
} from '@rawbox/plugin/core';

import { getErrorMessage } from '../utils/error.js';
import { isPlainObject } from '../utils/guards.js';
import { readPackageVersionByWalkUp } from '../utils/package-version.js';
import {
  checkPluginSpecifier,
  formatUncomparableSpecifierWarning,
  isResolvedInsideEnv,
} from './specifier-match.js';
import { resolveTypeboxVersionNote } from './typebox-compat.js';

// ---------------------------------------------------------------------------
// The one place a plugin's contract registry is resolved, imported and hashed
//
// Three call sites need "package name → contract registry + its hash":
// `loadPluginDependencies` (running a workflow), `resolvePluginLockEntries`
// (writing rawbox.lock) and `loadPluginRegistries` (verifying a workflow).
//
// What they do *not* share is policy, and that is deliberately left outside:
//
//   - which base directories to try, and whether a bare specifier is an
//     acceptable last resort (only the runner's is — see `bareSpecifierFallback`);
//   - what to do with a failure — skip the package, or fail the whole batch;
//   - how to word the diagnostic. These messages are the only thing telling a
//     plugin author why their package will not load, and each caller can say
//     something the others cannot ("re-run workspace setup", "install the
//     workspace's plugins first", "build the plugin and retry").
//
// So this module returns a *structured* failure rather than a sentence, and each
// caller renders it with the wording that suits its own context.
// ---------------------------------------------------------------------------

/** Subpath every Rawbox plugin must export to expose its `ContractRegistry`. */
export const CONTRACT_REGISTRY_SUBPATH = 'contract-registry';

/** {@link CONTRACT_REGISTRY_SUBPATH} as a key of `package.json`'s `exports`. */
export const CONTRACT_REGISTRY_EXPORT = `./${CONTRACT_REGISTRY_SUBPATH}`;

/**
 * Filename `createRequire` is anchored at inside a base directory.
 *
 * It never has to exist: only the *directory* participates in Node's
 * `node_modules` walk-up, the basename is discarded.
 */
const RESOLUTION_ANCHOR_FILENAME = '__rawbox_registry_resolution__.cjs';

/** The specifier a plugin's contract registry is always published under. */
export function contractRegistrySpecifier(packageName: string): string {
  return `${packageName}/${CONTRACT_REGISTRY_SUBPATH}`;
}

/** Why {@link loadPluginContractRegistry} could not produce a registry. */
export type PluginRegistryLoadFailure =
  /** No supplied base directory could resolve the specifier. */
  | {
      kind: 'unresolved';
      packageName: string;
      specifier: string;
      /** The bases that were tried, absolute and in order. */
      searchedList: readonly string[];
      /**
       * Node's own resolution error from the **last** base tried, absent only
       * when no base was supplied at all. Kept because with a single base — the
       * locking case — it is the precise "Cannot find module" text naming what
       * Node looked for, and dropping it would flatten that diagnostic.
       */
      cause?: string;
    }
  /** The module was found but `import()` threw. */
  | ({
      kind: 'import-failed';
      packageName: string;
      specifier: string;
      /** Absent when the bare-specifier fallback was what got imported. */
      registryPath?: string;
      cause: string;
    } & TypeboxVersionNote)
  /**
   * The module imported but carries no registry — no default export with an
   * object `contractRecord`, one whose contracts cannot be hashed, or one whose
   * location on disk is unknown.
   */
  | ({
      kind: 'not-a-registry';
      packageName: string;
      specifier: string;
      /** Absent when the bare-specifier fallback was what got imported. */
      registryPath?: string;
      /**
       * Present when the shape was right but the registry is unusable. Hashing
       * it threw: `contractRecord` is serialised to compute the registry's
       * identity, and a `BigInt` or a cycle inside a contract makes that
       * impossible. Or the fallback found it and it declares no absolute path.
       * Absent for the plain wrong-shape case, which needs no explanation.
       */
      cause?: string;
    } & TypeboxVersionNote)
  /**
   * The plugin resolved outside its own dependency env and its installed
   * `package.json` version does not satisfy the declared semver range.
   */
  | {
      kind: 'specifier-mismatch';
      packageName: string;
      specifier: string;
      declaredSpecifier: string;
      installedVersion: string | undefined;
      registryPath: string;
    };

/**
 * Plain-language typebox version context attached to a failure or a load
 * result when the plugin's own resolved `typebox` differs from the
 * framework's — see `typebox-compat.ts`. Present only when the two versions
 * differ; agreement, or a comparison that could not resolve one side, adds
 * nothing.
 */
type TypeboxVersionNote = { typeboxVersionNote?: string };

/** A successfully loaded plugin contract registry. */
export interface LoadedPluginRegistry {
  packageName: string;
  registry: ContractRegistry<Contract>;
  /**
   * SHA-256 of the registry. When a cache was supplied this is the value that
   * very `addContractRegistry` call returned, so a caller pairing it with
   * `packageName` gets the name → hash mapping without any path archaeology,
   * and the map can never describe a registry the cache lacks.
   */
  registryHash: string;
  /**
   * Absolute path of the registry module, which definitions are loaded relative
   * to. When the bare-specifier fallback found it, Node decided where it came
   * from, so this is the path the registry declares for itself.
   */
  registryPath: string;
  /**
   * Set when this plugin's own resolved `typebox` differs from the
   * framework's — see `typebox-compat.ts`. Reported as context only: it has
   * no bearing on whether the registry loaded, so it is attached here
   * exactly the same way it is attached to a failure below.
   */
  typeboxVersionNote?: string;
  /**
   * Set when the plugin resolved outside its own dependency env and its
   * declared specifier cannot be compared with semver (`file:`, git, URL, tag).
   */
  specifierWarning?: string;
}

/** How {@link loadPluginContractRegistry} should look for the registry. */
export interface LoadPluginContractRegistryOptions {
  /**
   * Base directories to resolve against, tried in order; the first that
   * resolves wins. Each is anchored with `createRequire`, which then walks
   * `node_modules` upwards exactly as npm would at run time.
   */
  resolveFrom: readonly string[];
  /**
   * The workflow step's npm specifier for this plugin. When supplied and the
   * plugin resolves outside `envDir`, the installed version is checked against
   * it with semver (see `specifier-match.ts`).
   */
  declaredSpecifier?: string;
  /**
   * The dependency's own `<targetFolder>/envs/<hash>/` directory. A plugin
   * whose real path lives inside `<envDir>/node_modules/<packageName>` is
   * trusted without re-checking its specifier.
   */
  envDir?: string;
  /**
   * When no base resolves, import the bare specifier — i.e. let Node resolve it
   * relative to *this* module, the installed `@rawbox/runner`.
   *
   * Only `loadPluginDependencies` enables this, and it is load-bearing
   * there: it is why `@rawbox/rawbox-plugin-default` resolves inside this
   * monorepo, where the plugin is a sibling workspace package rather than
   * something installed under the workflow.
   *
   * It must stay off for locking and verifying: those two answer questions
   * *about a specific workspace*, and silently recording the runner's own
   * dependency tree instead would be a wrong answer rather than a missing one.
   */
  bareSpecifierFallback?: boolean;
  /**
   * Cache to populate. When omitted the hash is computed without caching, for
   * callers that only want the hash.
   */
  registryCache?: ContractRegistryCache;
}

/**
 * Narrows a dynamically imported module to something registry-shaped.
 *
 * The default export is the contract every plugin template emits. The named
 * `contractRegistry` export is accepted too because `setupPluginRegistry`
 * returns it under that name and a plugin may re-export it without a default.
 *
 * `contractRecord` is the discriminator rather than an `instanceof` check: the
 * registry crosses a dynamic-import boundary, so it may come from a different
 * realm, and `computeHash` reads nothing else.
 */
function pickRegistry(module: unknown): ContractRegistry<Contract> | undefined {
  if (!isPlainObject(module)) return undefined;

  const candidates = [module.default, module.contractRegistry];

  for (const candidate of candidates) {
    // The record itself must be a plain object: `{ contractRecord: null }` or
    // `{ contractRecord: [] }` would pass a loose check only to throw or hash
    // garbage — past the guard, out of a `Result`-returning function.
    if (isPlainObject(candidate) && isPlainObject(candidate.contractRecord)) {
      // Checked only as far as the discriminator: the rest of the shape is the
      // plugin's to get right, and hashing is guarded in `hashRegistry`.
      return candidate as unknown as ContractRegistry<Contract>;
    }
  }

  return undefined;
}

/**
 * Resolves `<packageName>/contract-registry` against each base in turn.
 *
 * A bare `import()` cannot do this job: evaluated inside `@rawbox/runner` it
 * resolves against the *runner's* `node_modules`, not against the workspace
 * being locked, verified or run.
 */
function resolveRegistryPath(
  specifier: string,
  baseList: readonly string[],
): { path: string } | { path: undefined; cause?: string } {
  let cause: string | undefined;

  for (const base of baseList) {
    try {
      const requireFrom = createRequire(
        path.join(path.resolve(base), RESOLUTION_ANCHOR_FILENAME),
      );
      return { path: requireFrom.resolve(specifier) };
    } catch (error) {
      // This base cannot see the package — try the next one, remembering why
      // this one failed so a single-base caller can quote Node verbatim.
      cause = getErrorMessage(error);
    }
  }

  return cause === undefined ? { path: undefined } : { path: undefined, cause };
}

/**
 * Cheaply checks whether a plugin's contract registry would resolve from the
 * given bases — without importing it.
 *
 * Mirrors exactly the resolution {@link loadPluginContractRegistry} performs:
 * the same `createRequire` walk over `resolveFrom`, then (when enabled) the
 * same bare-specifier fallback — but stops short of the `import()` call,
 * which is the expensive, side-effecting part. This is the primitive
 * `workflow run`'s auto-setup pre-check is built on
 * (rawbox-cli README, "Execute Workflow (`run` / `workflow run`)"): whether a declared plugin is already
 * installed, answered without paying to load it twice.
 *
 * The bare-specifier fallback is approximated with `require.resolve` anchored
 * at *this* module, the same anchor `import(specifier)` would resolve a bare
 * specifier against — so a plugin only reachable that way (e.g. a sibling
 * workspace package of `@rawbox/runner` itself, the case
 * `bareSpecifierFallback` exists for) is correctly reported as resolvable.
 *
 * @param packageName - The package name to check (a step's `plugin:` name).
 * @param options - Same resolution knobs as {@link loadPluginContractRegistry}.
 * @returns Whether the plugin's contract registry would resolve.
 */
export function pluginRegistryResolvable(
  packageName: string,
  options: LoadPluginContractRegistryOptions,
): boolean {
  const specifier = contractRegistrySpecifier(packageName);
  const resolution = resolveRegistryPath(specifier, options.resolveFrom);
  if (resolution.path !== undefined) {
    return true;
  }
  if (options.bareSpecifierFallback !== true) {
    return false;
  }
  try {
    createRequire(import.meta.url).resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

/**
 * The registry's content hash, taken from the `addContractRegistry` call when a
 * cache is supplied.
 *
 * Hashing serialises every contract (`JSON.stringify` in `computeHash`), and
 * the registry is third-party data that just crossed `import()`: a `BigInt` or
 * a self-reference inside a contract throws here. The event sinks guard the same
 * hazard on their own path (`otel-sink.ts`, `ndjson-file-sink.ts`); this is the
 * registry path's guard. An `Err`, never a throw — every caller up to
 * `runWorkflowInstance` declares a `Result`, and none of them catches.
 */
function hashRegistry(
  registry: Parameters<typeof ContractRegistryCache.computeHash>[0],
  registryCache: ContractRegistryCache | undefined,
): Result<string, string> {
  try {
    return ok(
      registryCache
        ? registryCache.addContractRegistry(registry)
        : ContractRegistryCache.computeHash(registry),
    );
  } catch (error) {
    return err(`its contractRecord could not be hashed: ${getErrorMessage(error)}`);
  }
}

/**
 * Checks a resolved plugin's `package.json` version against `declaredSpecifier`
 * when it was found outside its own dependency env.
 *
 * Returns `ok(warning)` when uncomparable, `ok(undefined)` when skipped or
 * satisfied, and `err(specifier-mismatch)` when a semver range is not met.
 */
async function verifyResolvedSpecifier(
  packageName: string,
  moduleSpecifier: string,
  resolvedPath: string,
  options: LoadPluginContractRegistryOptions,
): Promise<Result<string | undefined, PluginRegistryLoadFailure>> {
  if (options.declaredSpecifier === undefined) {
    return ok(undefined);
  }
  if (await isResolvedInsideEnv(options.envDir, packageName, resolvedPath)) {
    return ok(undefined);
  }

  const installedVersion = await readPackageVersionByWalkUp(resolvedPath, packageName);
  const check = checkPluginSpecifier(options.declaredSpecifier, installedVersion);
  switch (check.kind) {
    case 'satisfied':
      return ok(undefined);
    case 'uncomparable':
      return ok(
        formatUncomparableSpecifierWarning({
          packageName,
          declaredSpecifier: check.declaredSpecifier,
          installedVersion,
          registryPath: resolvedPath,
        }),
      );
    case 'mismatch':
      return err({
        kind: 'specifier-mismatch',
        packageName,
        specifier: moduleSpecifier,
        declaredSpecifier: check.declaredSpecifier,
        installedVersion,
        registryPath: resolvedPath,
      });
  }
}

/**
 * Resolves a bare plugin specifier on disk relative to this module without
 * importing it, so specifier checks run before plugin top-level code executes.
 * Returns `undefined` when neither resolver yields an absolute file path
 * (e.g. virtual modules in tests or missing packages).
 */
function resolveBareSpecifierPath(specifier: string): string | undefined {
  try {
    const resolved = import.meta.resolve(specifier);
    if (resolved.startsWith('file:')) {
      return fileURLToPath(resolved);
    }
  } catch {
    // Fall through to `createRequire` when `import.meta.resolve` throws or
    // returns a non-file URL.
  }
  try {
    const resolved = createRequire(import.meta.url).resolve(specifier);
    return path.isAbsolute(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

interface RegistryTarget {
  readonly knownPath: string | undefined;
  readonly fromBase: boolean;
}

interface LocatedRegistryContext {
  readonly packageName: string;
  readonly specifier: string;
  readonly knownPath: string | undefined;
  readonly typeboxVersionNote: string | undefined;
  readonly located: {
    registryPath?: string;
    typeboxVersionNote?: string;
  };
}

function resolveRegistryTarget(
  packageName: string,
  specifier: string,
  options: LoadPluginContractRegistryOptions,
): Result<RegistryTarget, PluginRegistryLoadFailure> {
  const resolution = resolveRegistryPath(specifier, options.resolveFrom);
  if (resolution.path !== undefined) {
    return ok({ knownPath: resolution.path, fromBase: true });
  }
  if (options.bareSpecifierFallback !== true) {
    const cause = 'cause' in resolution ? resolution.cause : undefined;
    return err({
      kind: 'unresolved',
      packageName,
      specifier,
      searchedList: options.resolveFrom.map((base) => path.resolve(base)),
      ...(cause === undefined ? {} : { cause }),
    });
  }
  return ok({ knownPath: resolveBareSpecifierPath(specifier), fromBase: false });
}

async function importRegistryModule(
  context: LocatedRegistryContext,
): Promise<
  Result<{ registry: ContractRegistry<Contract>; loadedPath: string }, PluginRegistryLoadFailure>
> {
  const { packageName, specifier, knownPath, located } = context;
  // `knownPath === undefined` means no resolver found a file on disk: hand Node
  // the bare specifier (e.g. a virtual module) and read `contractRegistryPath`.
  const importTarget = knownPath === undefined ? specifier : pathToFileURL(knownPath).href;

  let module: unknown;
  try {
    module = await import(importTarget);
  } catch (error) {
    return err({
      kind: 'import-failed',
      packageName,
      specifier,
      ...located,
      cause: getErrorMessage(error),
    });
  }

  const registry = pickRegistry(module);
  if (!registry) {
    return err({ kind: 'not-a-registry', packageName, specifier, ...located });
  }

  // Read here, from the module just imported, and never later from the cache:
  // another version with the same hash may have replaced this registry there.
  const loadedPath: unknown = knownPath ?? registry.contractRegistryPath;
  if (typeof loadedPath !== 'string' || !path.isAbsolute(loadedPath)) {
    return err({
      kind: 'not-a-registry',
      packageName,
      specifier,
      cause:
        `its contractRegistryPath is not an absolute path (found ${JSON.stringify(loadedPath)}), ` +
        `so its definitions cannot be located`,
    });
  }

  return ok({ registry, loadedPath });
}

async function finalizeLoadedRegistry(
  context: LocatedRegistryContext,
  imported: { registry: ContractRegistry<Contract>; loadedPath: string },
  precheckedWarning: string | undefined,
  options: LoadPluginContractRegistryOptions,
): Promise<Result<LoadedPluginRegistry, PluginRegistryLoadFailure>> {
  const { packageName, specifier, knownPath, typeboxVersionNote, located } = context;
  const { registry, loadedPath } = imported;

  let specifierWarning = precheckedWarning;
  if (knownPath === undefined) {
    const check = await verifyResolvedSpecifier(packageName, specifier, loadedPath, options);
    if (check.isErr()) {
      return err(check.error);
    }
    specifierWarning = check.value;
  }

  const hashed = hashRegistry(registry, options.registryCache);
  if (hashed.isErr()) {
    return err({
      kind: 'not-a-registry',
      packageName,
      specifier,
      ...located,
      cause: hashed.error,
    });
  }

  return ok({
    packageName,
    registry,
    registryHash: hashed.value,
    registryPath: loadedPath,
    ...(typeboxVersionNote === undefined ? {} : { typeboxVersionNote }),
    ...(specifierWarning === undefined ? {} : { specifierWarning }),
  });
}

/**
 * Resolves, imports and hashes one plugin's contract registry.
 *
 * The hash is taken from the `addContractRegistry` call that inserted the
 * registry, so cache and hash are produced in a single pass and cannot disagree
 * — the invariant that makes the resolver's "stale map" error unreachable
 * through every one of these paths.
 *
 * Failures are returned as data, not prose: see the module header for why.
 */
export async function loadPluginContractRegistry(
  packageName: string,
  options: LoadPluginContractRegistryOptions,
): Promise<Result<LoadedPluginRegistry, PluginRegistryLoadFailure>> {
  const specifier = contractRegistrySpecifier(packageName);
  const target = resolveRegistryTarget(packageName, specifier, options);
  if (target.isErr()) {
    return err(target.error);
  }
  const { knownPath, fromBase } = target.value;

  // Verify before importing whenever a path on disk is known, so a mismatched
  // version's top-level module code never executes.
  let specifierWarning: string | undefined;
  if (knownPath !== undefined) {
    const check = await verifyResolvedSpecifier(packageName, specifier, knownPath, options);
    if (check.isErr()) {
      return err(check.error);
    }
    specifierWarning = check.value;
  }

  // Only resolve typebox compatibility when a caller base resolved the registry:
  // on the bare-specifier fallback path it is skipped rather than comparing the
  // framework against itself.
  const typeboxVersionNote =
    fromBase && knownPath !== undefined
      ? await resolveTypeboxVersionNote(packageName, path.dirname(knownPath))
      : undefined;

  const context: LocatedRegistryContext = {
    packageName,
    specifier,
    knownPath,
    typeboxVersionNote,
    located: {
      ...(knownPath === undefined ? {} : { registryPath: knownPath }),
      ...(typeboxVersionNote === undefined ? {} : { typeboxVersionNote }),
    },
  };

  const imported = await importRegistryModule(context);
  if (imported.isErr()) {
    return err(imported.error);
  }
  return finalizeLoadedRegistry(context, imported.value, specifierWarning, options);
}
