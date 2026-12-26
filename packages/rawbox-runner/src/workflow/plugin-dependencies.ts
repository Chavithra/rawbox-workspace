import type { ContractRegistryCache } from '@rawbox/plugin/core';

import {
  loadPluginContractRegistry,
  pluginRegistryResolvable,
  type PluginRegistryLoadFailure,
} from './plugin-registry-loader.js';
import { canonicalLockSpecifier, type PluginDependency } from './dependency-env.js';
import { formatSpecifierMismatchDetail } from './specifier-match.js';
import type { LoadedPluginRef } from './resolver.js';

/** A `(plugin, specifier)` dependency that failed to load. */
export interface SkippedPluginDependency {
  plugin: string;
  specifier: string;
  reason: string;
}

/** A non-fatal warning produced while loading a `(plugin, specifier)` dependency. */
export interface PluginDependencyWarning {
  plugin: string;
  specifier: string;
  message: string;
}

/** Options for {@link loadPluginDependencies}. */
export interface PluginDependencyLoadOptions {
  /** Base directories to resolve each `(plugin, specifier)` pair against, in order. */
  resolveFromFor: (dependency: PluginDependency) => readonly string[];
  /**
   * The dependency's own `<targetFolder>/envs/<hash>/` directory. A plugin
   * resolved outside it has its installed version checked against `dep.specifier`.
   */
  envDirFor?: (dependency: PluginDependency) => string | undefined;
  /** Fall back to resolving the bare specifier relative to `@rawbox/runner` when no base resolves. */
  bareSpecifierFallback?: boolean;
}

/** Outcome of loading a list of `(plugin, specifier)` dependencies into a cache. */
export interface PluginDependencyLoadResult {
  /** `(plugin, canonicalSpecifier) → { registryHash, registryPath }`, for `resolveWorkflow`. */
  registryHashByDependency: Record<string, Record<string, LoadedPluginRef>>;
  /** Dependencies whose registries are now in the cache, in request order. */
  loaded: PluginDependency[];
  /** Dependencies that failed to load, each with the reason why. */
  skipped: SkippedPluginDependency[];
  /** Non-fatal warnings (e.g. uncomparable specifiers resolved outside env), in request order. */
  warnings: PluginDependencyWarning[];
}

function formatLoadFailure(pluginName: string, failure: PluginRegistryLoadFailure): string {
  switch (failure.kind) {
    case 'not-a-registry':
      return (
        `Module at '${pluginName}' does not have a default export ContractRegistry.` +
        (failure.cause ? ` ${failure.cause[0]!.toUpperCase()}${failure.cause.slice(1)}.` : '')
      );
    case 'import-failed':
      return `Failed to import registry for '${pluginName}': ${failure.cause}`;
    case 'specifier-mismatch':
      return (
        `Resolved '${pluginName}' outside its dependency env at "${failure.registryPath}", ` +
        `but ${formatSpecifierMismatchDetail(failure.declaredSpecifier, failure.installedVersion)}. ` +
        `Run \`npx rawbox-cli workspace setup\` to install the requested version.`
      );
    case 'unresolved':
      return (
        `Failed to import registry for '${pluginName}': could not resolve ` +
        `'${failure.specifier}'.`
      );
  }
}

/**
 * Loads a list of `(plugin, specifier)` dependencies into `registryCache`,
 * resolving each pair from its own base directory list.
 *
 * Deduplicates by `(plugin, canonicalLockSpecifier(specifier))` and captures
 * both `registryHash` and `registryPath` so `resolveWorkflow` can preserve the
 * exact module directory per step even when two versions of one plugin share
 * an identical `contractRecord` hash.
 */
export async function loadPluginDependencies(
  dependencies: readonly PluginDependency[],
  registryCache: ContractRegistryCache,
  options: PluginDependencyLoadOptions,
): Promise<PluginDependencyLoadResult> {
  const unique: Array<{ dep: PluginDependency; canonicalSpec: string }> = [];
  const seen = new Set<string>();

  for (const dep of dependencies) {
    const canonicalSpec = canonicalLockSpecifier(dep.specifier);
    const key = `${dep.plugin}\0${canonicalSpec}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ dep, canonicalSpec });
  }

  const loadResults = await Promise.all(
    unique.map(({ dep }) => {
      const envDir = options.envDirFor?.(dep);
      return loadPluginContractRegistry(dep.plugin, {
        resolveFrom: options.resolveFromFor(dep),
        declaredSpecifier: dep.specifier,
        ...(envDir !== undefined ? { envDir } : {}),
        registryCache,
        ...(options.bareSpecifierFallback === true ? { bareSpecifierFallback: true } : {}),
      });
    }),
  );

  const registryHashByDependency: Record<string, Record<string, LoadedPluginRef>> = {};
  const loaded: PluginDependency[] = [];
  const skipped: SkippedPluginDependency[] = [];
  const warnings: PluginDependencyWarning[] = [];

  unique.forEach(({ dep, canonicalSpec }, index) => {
    const result = loadResults[index]!;
    if (result.isErr()) {
      skipped.push({
        plugin: dep.plugin,
        specifier: dep.specifier,
        reason: formatLoadFailure(dep.plugin, result.error),
      });
      return;
    }

    if (result.value.specifierWarning !== undefined) {
      warnings.push({
        plugin: dep.plugin,
        specifier: dep.specifier,
        message: result.value.specifierWarning,
      });
    }

    const bySpecifier = (registryHashByDependency[dep.plugin] ??= {});
    bySpecifier[canonicalSpec] = {
      registryHash: result.value.registryHash,
      registryPath: result.value.registryPath,
    };
    loaded.push(dep);
  });

  return { registryHashByDependency, loaded, skipped, warnings };
}

/**
 * The named plugins that would NOT resolve from the given bases, in request
 * order, found without importing any of them.
 *
 * `workflow run` asks this to decide whether auto-setup is needed (rawbox-cli
 * README, "Execute Workflow (`run` / `workflow run`)"), so a workspace whose
 * plugins are installed pays for neither an install nor an `import()`.
 */
export function findUnresolvedPlugins(
  pluginNameList: readonly string[],
  resolveFrom: readonly string[],
): string[] {
  return pluginNameList.filter(
    (pluginName) =>
      !pluginRegistryResolvable(pluginName, {
        resolveFrom,
        // A run loads with the same fallback, so a sibling workspace package of
        // `@rawbox/runner` must not be reported as missing.
        bareSpecifierFallback: true,
      }),
  );
}
