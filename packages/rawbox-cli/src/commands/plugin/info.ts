import path from 'node:path';

import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  collectWorkflowDependencies,
  readRawboxLock,
  resolveDependencyEnvDir,
  resolvePluginLockEntries,
  type PluginDependency,
  type Workflow,
} from '@rawbox/runner';
import { ContractRegistryCache } from '@rawbox/plugin/core';

import { getErrorMessage } from '../../utils/error.js';
import type { ExitCode } from '../../utils/exit.js';
import { failed, passed, printReportLines, type StageReport } from '../../utils/report.js';
import { resolveWorkspaceTargetFolderOrWarn } from '../../workspace/target-folder.js';
import { loadWithWorkspace } from '../workflow/load-with-workspace.js';
import {
  describeMissingWorkspace,
  describePlugins,
  type DependencyResolution,
  type LockState,
} from './info-plan.js';

// ---------------------------------------------------------------------------
// `plugin info`
//
// This command exists so an agent authoring a workflow can find out *why* a
// plugin will not resolve, without running the workflow. It answers, for every
// `(plugin, specifier)` pair declared across the workflow's steps:
//
//   - what the step asked for (the specifier) and what npm actually gave
//     it (the resolved version);
//   - whether that package is installed and its contract registry compiles;
//   - the contract-registry hash, and whether `rawbox.lock` agrees with it;
//   - which operations the workflow actually references from it.
//
// The last one is the reason the command is worth having and the easiest to
// fake: "the plugin resolves" and "the plugin provides the operation this
// workflow names" are different questions, and only the second one predicts
// whether the run will start.
//
// Nothing here is mutated. `plugin info` reads the workflow, the workspace's
// envs/`node_modules`, and the lock; it writes none of them.
// ---------------------------------------------------------------------------

interface PluginInfoOptions {
  /** Path to the workspace config, used to locate `rawbox.lock`. */
  workspace?: string;
}

/** Where a dependency's package may be, in the order tried. */
interface SearchPath {
  readonly envDir: string | undefined;
  readonly resolveFrom: readonly string[];
}

/** What the report resolves against: a workspace, or only the current directory. */
interface PluginContext {
  readonly directory: string;
  readonly lockState: LockState;
  searchPathFor(dependency: PluginDependency): SearchPath;
}

/** Without a workspace there is no env to look in, and `rawbox.lock` cannot be located. */
function currentDirectoryContext(): PluginContext {
  const directory = process.cwd();
  return {
    directory,
    lockState: { kind: 'not-located' },
    searchPathFor: () => ({ envDir: undefined, resolveFrom: [directory] }),
  };
}

async function loadWorkspaceContext(workspaceFile: string): Promise<StageReport<PluginContext>> {
  const directory = path.dirname(workspaceFile);
  const targetFolder = await resolveWorkspaceTargetFolderOrWarn(workspaceFile);

  const lock = await readRawboxLock(directory);
  if (lock.isErr()) {
    return failed([lock.error]);
  }

  return passed({
    directory,
    lockState: lock.value ? { kind: 'present', lock: lock.value } : { kind: 'absent' },
    searchPathFor: (dependency) => {
      const envDir = resolveDependencyEnvDir(targetFolder, dependency, directory);
      return { envDir, resolveFrom: [...new Set([envDir, targetFolder, directory])] };
    },
  });
}

/**
 * Resolves one declared `(plugin, specifier)` pair against its search path.
 *
 * `resolvePluginLockEntries` is asked about **one target per call**. It
 * collects every failure and returns a single `err` for the batch — the right
 * shape for locking, where one unresolvable package means there is no lock to
 * write, but the wrong shape here: a batch `err` discards the entries it *did*
 * resolve, and this command's whole job is the per-dependency breakdown.
 */
async function resolveDependency(
  dependency: PluginDependency,
  { envDir, resolveFrom }: SearchPath,
  registryCache: ContractRegistryCache,
): Promise<DependencyResolution> {
  const { plugin, specifier } = dependency;
  const result = await resolvePluginLockEntries(
    [{ plugin, specifier, resolveFrom, ...(envDir !== undefined ? { envDir } : {}) }],
    registryCache,
  );
  if (result.isErr()) {
    return { dependency, envDir, status: 'unavailable', reason: result.error };
  }

  const [entry] = result.value;
  if (!entry) {
    return {
      dependency,
      envDir,
      status: 'unavailable',
      reason: `Plugin "${plugin}" resolved without producing a registry entry.`,
    };
  }

  const registry = registryCache.getContractRegistry(entry.registryHash);
  return {
    dependency,
    envDir,
    status: 'available',
    entry,
    contractKeySet: registry && new Set(Object.keys(registry.contractRecord)),
  };
}

/** Resolves every declared plugin and prints the report; answers with the exit code. */
async function reportPlugins(
  workflow: Workflow,
  workflowPath: string,
  context: PluginContext,
): Promise<ExitCode> {
  const dependencyList = collectWorkflowDependencies(workflow);
  if (dependencyList.length === 0) {
    p.log.warn(
      `Workflow "${workflow.name}" declares no plugins (its steps list is empty).`,
    );
  }

  const s = p.spinner();
  s.start(`Resolving ${dependencyList.length} plugin dependency/dependencies...`);
  const registryCache = new ContractRegistryCache();
  const resolutionList: DependencyResolution[] = [];
  for (const dependency of dependencyList) {
    resolutionList.push(
      await resolveDependency(dependency, context.searchPathFor(dependency), registryCache),
    );
  }
  s.stop(`Inspected ${resolutionList.length} declared plugin(s).`);

  const { lineList, hasProblem } = describePlugins({
    workflow,
    workflowPath,
    resolutionList,
    lockState: context.lockState,
    workspaceDirectory: context.directory,
  });
  printReportLines(lineList);

  if (hasProblem) {
    p.outro(pc.red('❌ Plugin report complete — problems found.'));
    return 1;
  }
  p.outro(pc.green('✅ All declared plugins resolve.'));
  return 0;
}

/**
 * Reports, per declared plugin: package, env, specifier plus resolved version,
 * install/compile status, registry hash with `rawbox.lock` agreement, and the
 * operations the workflow references.
 *
 * Exits non-zero when the report contains something that would stop the
 * workflow from running — a package that will not resolve, a lock mismatch, or
 * a missing operation. An absent lock is none of those and exits zero.
 *
 * What the report says is `info-plan.ts`.
 */
export async function pluginInfo(
  workflowPath: string,
  options: PluginInfoOptions = {},
): Promise<ExitCode> {
  try {
    const loaded = await loadWithWorkspace(workflowPath, options.workspace || undefined, 'report');
    if (loaded.isErr()) {
      const { kind, message } = loaded.error;
      p.log.error(pc.red(kind === 'invalid' ? `Workflow schema is invalid:\n${message}` : message));
      return 1;
    }

    const { workflow, location } = loaded.value;
    if (location.kind === 'not-found') {
      printReportLines([describeMissingWorkspace(location)]);
      return await reportPlugins(workflow, workflowPath, currentDirectoryContext());
    }

    const context = await loadWorkspaceContext(location.file);
    printReportLines(context.lineList);
    return context.passed ? await reportPlugins(workflow, workflowPath, context.value) : 1;
  } catch (error) {
    p.log.error(
      pc.red(
        `Failed to report plugins for workflow "${workflowPath}": ${getErrorMessage(error)}`,
      ),
    );
    return 1;
  }
}
