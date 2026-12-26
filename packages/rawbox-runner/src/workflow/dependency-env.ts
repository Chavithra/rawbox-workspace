import crypto from 'node:crypto';
import path from 'node:path';

import type { Workflow } from './workflow-types.js';

// ---------------------------------------------------------------------------
// Dependency environments — `<targetFolder>/envs/<hash16>/`
//
// Every distinct `(plugin, normalizedSpecifier)` pair is installed into its
// own npm project root, named by a hash of its normalized pair. This is the
// isolation pattern `npx` (`_npx/<hash16>/`), Snakemake
// (`.snakemake/conda/<hash>/`), `pre-commit` and `uv` use, and it lets both
// sibling workflows and individual steps within a single workflow pin
// different versions of the same package while sharing installs whenever two
// steps or workflows agree on `(plugin, specifier)`.
//
// This module is the single source of truth for the three derived values the
// rest of the system keys on:
//   - the **normalized** specifier, which decides which env a pair lands in
//     (machine-local: relative `file:` paths are made absolute);
//   - the **canonical lock** specifier, which keys `rawbox.lock` and
//     `RegistryHashByDependency` (portable: relative `file:` paths stay
//     relative, so a committed lock means the same thing on every checkout);
//   - the env hash and directory, derived from the normalized pair.
// ---------------------------------------------------------------------------

/** Directory under the target folder holding one subdirectory per env. */
export const DEPENDENCY_ENVS_DIRNAME = 'envs';

/**
 * Directory under the target folder holding `.rawbox-setup.lock` when
 * serializing `npm install` inside `<workspaceDir>/plugins/`.
 */
export const PLUGINS_SETUP_LOCK_DIRNAME = '.plugins-setup';

/**
 * Written into an env after its `npm install` succeeded, and removed before
 * an install starts.
 *
 * A `node_modules` that exists is not proof of a finished install — an
 * interrupted one leaves a partial tree behind — so readiness is a separate,
 * last-written fact rather than something inferred from what resolves.
 */
export const DEPENDENCY_ENV_READY_FILENAME = '.rawbox-env-ready.json';

/**
 * The per-env install lock `@rawbox/cli` takes around an install. The runner
 * never creates it; it only has to recognise it, so that pruning never deletes
 * an env some other process is installing into right now.
 */
export const DEPENDENCY_ENV_SETUP_LOCK_FILENAME = '.rawbox-setup.lock';

/** The shape of an env directory's name: 16 lower-case hex characters. */
export const DEPENDENCY_ENV_HASH_PATTERN = /^[0-9a-f]{16}$/;

/** Number of hex characters of the SHA-256 digest an env is named by. */
const DEPENDENCY_ENV_HASH_LENGTH = 16;

/** Prefix identifying an npm `file:` dependency specifier. */
const FILE_SPEC_PREFIX = 'file:';

/** One plugin package paired with the npm specifier a step declared for it. */
export interface PluginDependency {
  readonly plugin: string;
  readonly specifier: string;
}

/**
 * Normalizes a relative path for use as a portable key: forward slashes, no
 * `.` segments, no trailing slash, and no leading `./`.
 */
function canonicalRelativePath(target: string): string {
  const normalized = path.posix.normalize(target.replace(/\\/g, '/'));
  const withoutTrailing =
    normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  return withoutTrailing.startsWith('./') ? withoutTrailing.slice(2) : withoutTrailing;
}

/**
 * Trims a specifier and splits off the `file:` prefix when present.
 * `target` is `undefined` for non-`file:` specifiers.
 */
function splitFileSpecifier(specifier: string): {
  readonly trimmed: string;
  readonly target: string | undefined;
} {
  const trimmed = specifier.trim();
  return trimmed.startsWith(FILE_SPEC_PREFIX)
    ? { trimmed, target: trimmed.slice(FILE_SPEC_PREFIX.length) }
    : { trimmed, target: undefined };
}

/**
 * Machine-independent form of a specifier, as `rawbox.lock` keys it.
 *
 * Trimmed; a relative `file:` path is slash-normalized but **never resolved**
 * against a directory, because the lock is committed and an absolute path in
 * it would only ever match on the machine that wrote it. `file:./a/` and
 * `file:a` therefore share one key. An absolute `file:` path is normalized
 * the same way and otherwise kept, and every other specifier form (registry
 * ranges, `git+...`, tarball URLs) is only trimmed.
 */
export function canonicalLockSpecifier(specifier: string): string {
  const { trimmed, target } = splitFileSpecifier(specifier);
  if (target === undefined) {
    return trimmed;
  }

  if (path.isAbsolute(target)) {
    let normalized = path.normalize(target);
    const rootLength = path.parse(normalized).root.length;
    while (normalized.length > rootLength && /[\\/]$/.test(normalized)) {
      normalized = normalized.slice(0, -1);
    }
    return `${FILE_SPEC_PREFIX}${normalized}`;
  }
  return `${FILE_SPEC_PREFIX}${canonicalRelativePath(target)}`;
}

/**
 * Map key for one `(plugin, specifier)` pair. Equivalently spelled specifiers
 * share a key: the specifier goes through {@link canonicalLockSpecifier}.
 */
export function dependencyKey(plugin: string, specifier: string): string {
  return `${plugin}\0${canonicalLockSpecifier(specifier)}`;
}

/**
 * Trims a specifier and rewrites a relative `file:` one to an absolute one,
 * resolved against `baseDir` — the directory containing the workspace file.
 *
 * npm resolves a relative `file:` specifier against the *generated* env
 * `package.json`, not the workflow file that declared it, so writing the
 * specifier verbatim would silently break relative local paths. Absolute
 * `file:` specs and every other specifier form pass through, trimmed.
 *
 * Without a `baseDir` there is nothing to resolve against, and the result is
 * {@link canonicalLockSpecifier}'s portable form instead.
 */
export function normalizeDependencySpecifier(specifier: string, baseDir?: string): string {
  const { trimmed, target } = splitFileSpecifier(specifier);
  if (target === undefined) {
    return trimmed;
  }

  if (path.isAbsolute(target) || baseDir === undefined) {
    return canonicalLockSpecifier(trimmed);
  }
  return `${FILE_SPEC_PREFIX}${path.resolve(baseDir, target)}`;
}

/**
 * Collects the distinct `(plugin, specifier)` pairs referenced by a workflow's
 * steps, in first-seen order.
 *
 * Equivalently spelled `file:` specifiers (e.g. `file:./a/` and `file:a`)
 * collapse via {@link canonicalLockSpecifier} into one dependency entry with
 * `specifier` trimmed.
 */
export function collectWorkflowDependencies(
  workflow: Pick<Workflow, 'steps'>,
): PluginDependency[] {
  const seen = new Set<string>();
  const dependencies: PluginDependency[] = [];

  for (const step of workflow.steps) {
    const key = dependencyKey(step.plugin, step.specifier);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    dependencies.push({
      plugin: step.plugin,
      specifier: step.specifier.trim(),
    });
  }

  return dependencies;
}

/**
 * Names the env a `(plugin, specifier)` pair installs into: the first 16 hex
 * characters of SHA-256 over `JSON.stringify([plugin, normalizedSpecifier])`.
 *
 * Hashing the **normalized** specifier is what makes `file:./a/`, `file:a`
 * and `file:/abs/ws/a` one env on one machine. 64 bits is far beyond the
 * handful of pairs a workspace ever declares; the short name keeps
 * `node_modules` paths readable in a stack trace.
 */
export function dependencyEnvHash(
  dependency: PluginDependency,
  baseDir?: string,
): string {
  const normalizedSpecifier = normalizeDependencySpecifier(dependency.specifier, baseDir);
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([dependency.plugin, normalizedSpecifier]))
    .digest('hex')
    .slice(0, DEPENDENCY_ENV_HASH_LENGTH);
}

/**
 * `<targetFolder>/envs/<hash16>`, absolute, for one `(plugin, specifier)` pair.
 */
export function resolveDependencyEnvDir(
  targetFolder: string,
  dependency: PluginDependency,
  baseDir?: string,
): string {
  return path.join(
    path.resolve(targetFolder),
    DEPENDENCY_ENVS_DIRNAME,
    dependencyEnvHash(dependency, baseDir),
  );
}

/** One `(plugin, specifier)` env a workspace needs, and which workflows use it. */
export interface DependencyEnvGroup {
  readonly hash: string;
  /** Absolute `<targetFolder>/envs/<hash>`. */
  readonly envDir: string;
  /** Plugin package name installed into `envDir`. */
  readonly plugin: string;
  /** Normalized specifier installed into `envDir`. */
  readonly specifier: string;
  /** Distinct `workflowPathList` entries that reference this env, for diagnostics. */
  readonly workflowPathList: readonly string[];
}

/**
 * Deduplicates `(plugin, specifier)` pairs across workflows into env groups,
 * in first-seen order.
 *
 * Workflows with zero steps contribute nothing. Identical normalized
 * `(plugin, specifier)` pairs collapse into one group listing each distinct
 * workflow path that uses it, so a failed install can name all of them.
 */
export function groupDependencyEnvs(
  targetFolder: string,
  workflows: ReadonlyArray<{
    readonly path: string;
    readonly dependencies: readonly PluginDependency[];
  }>,
  baseDir?: string,
): DependencyEnvGroup[] {
  const groupByHash = new Map<
    string,
    {
      hash: string;
      envDir: string;
      plugin: string;
      specifier: string;
      workflowPathList: string[];
      workflowPathSet: Set<string>;
    }
  >();

  for (const workflow of workflows) {
    for (const dependency of workflow.dependencies) {
      const envDir = resolveDependencyEnvDir(targetFolder, dependency, baseDir);
      const hash = path.basename(envDir);
      const existing = groupByHash.get(hash);
      if (existing) {
        if (!existing.workflowPathSet.has(workflow.path)) {
          existing.workflowPathSet.add(workflow.path);
          existing.workflowPathList.push(workflow.path);
        }
        continue;
      }

      groupByHash.set(hash, {
        hash,
        envDir,
        plugin: dependency.plugin,
        specifier: normalizeDependencySpecifier(dependency.specifier, baseDir),
        workflowPathList: [workflow.path],
        workflowPathSet: new Set([workflow.path]),
      });
    }
  }

  return Array.from(groupByHash.values(), ({ workflowPathSet: _set, ...group }) => group);
}
