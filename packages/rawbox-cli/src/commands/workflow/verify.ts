import fs from 'node:fs/promises';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import {
  canonicalLockSpecifier,
  collectWorkflowDependencies,
  loadPluginContractRegistry,
  loadWorkflowFile,
  parseConfig,
  readRawboxLock,
  resolveDependencyEnvDir,
  resolveTargetFolder,
  type LoadedPluginRef,
  type PluginDependency,
  type SeedOverrideLayer,
  type Workflow,
} from '@rawbox/runner';
import { resolveWorkspaceTargetFolderOrWarn } from '../../workspace/target-folder.js';
import { locateWorkspace } from '../../workspace/locate-workspace.js';
import { ContractRegistryCache } from '@rawbox/plugin/core';
import { getErrorMessage } from '../../utils/error.js';
import { parseSeedFlagList, seedOverrideLayerFromFlags } from '../../utils/seed-flag.js';
import {
  failed,
  printReportLines,
  reportLines,
  type PassedReport,
  type StageReport,
} from '../../utils/report.js';
import type { ExitCode } from '../../utils/exit.js';
import {
  checkAgainstWorkspace,
  checkLock,
  checkResolution,
  describeMissingWorkspace,
  describePluginLoadFailures,
  describeStorageBudget,
  describeVerifiedWorkflow,
  describeWorkflowLoadFailure,
  readWorkspaceDocument,
  synthesizeWorkspace,
  type LoadedPlugins,
  type PluginLoadFailure,
  type WorkspaceContext,
} from './verify-plan.js';

interface WorkflowVerifyOptions {
  workspace?: string;
  workspaceName?: string;
  seed?: string[];
}

/** The workflow being verified, as the user named it and where it is. */
interface WorkflowLocation {
  readonly workflowPath: string;
  readonly absoluteWorkflowPath: string;
}

/** Prints a stage's lines, closing the report when it failed. */
function present<T>(report: StageReport<T>): report is PassedReport<T> {
  printReportLines(report.lineList);
  if (!report.passed) {
    p.outro(pc.red('❌ Workflow verification failed with errors.'));
  }
  return report.passed;
}

/**
 * The workspace context: synthesized for `--workspace-name`, otherwise read
 * from the document `--workspace` names or discovery finds.
 */
async function loadWorkspaceContext(
  absoluteWorkflowPath: string,
  options: WorkflowVerifyOptions,
): Promise<StageReport<WorkspaceContext>> {
  if (options.workspaceName !== undefined) {
    return synthesizeWorkspace(options.workspaceName, path.dirname(absoluteWorkflowPath));
  }

  const location = await locateWorkspace(absoluteWorkflowPath, options.workspace, 'verify');
  if (location.isErr()) {
    return failed([location.error]);
  }
  if (location.value.kind === 'not-found') {
    return failed([describeMissingWorkspace(location.value)]);
  }

  const { file } = location.value;
  const parsed = parseConfig(await fs.readFile(file, 'utf-8'), file);
  return parsed.isErr()
    ? failed([parsed.error])
    : readWorkspaceDocument({
        document: parsed.value,
        file,
        directory: path.dirname(file),
        absoluteWorkflowPath,
      });
}

/**
 * Loads the contract registry of every declared package, producing the cache and
 * the package → hash map in a **single pass**: `registryHash` is the hash the
 * cache stored the registry under, so the two cannot disagree.
 *
 * The **bare-specifier fallback stays off**. `verify` reports on a specific
 * workspace's install, so resolving out of the CLI's own dependency tree would
 * turn "not installed here" into a false pass.
 */
/** Where a dependency's package may be, and which directory is its own env. */
interface DependencySearchPath {
  readonly envDir: string;
  readonly resolveFrom: readonly string[];
}

async function loadPluginRegistries(
  dependencyList: readonly PluginDependency[],
  searchPathFor: (dependency: PluginDependency) => DependencySearchPath,
): Promise<LoadedPlugins & { failureList: PluginLoadFailure[]; warningList: string[] }> {
  const registryCache = new ContractRegistryCache();
  const registryHashByDependency: Record<string, Record<string, LoadedPluginRef>> = {};
  const failureList: PluginLoadFailure[] = [];
  const warningList: string[] = [];

  for (const dependency of dependencyList) {
    const { envDir, resolveFrom } = searchPathFor(dependency);
    const result = await loadPluginContractRegistry(dependency.plugin, {
      resolveFrom,
      declaredSpecifier: dependency.specifier,
      envDir,
      registryCache,
    });

    if (result.isErr()) {
      failureList.push({ dependency, failure: result.error });
      continue;
    }

    if (result.value.specifierWarning !== undefined) {
      warningList.push(result.value.specifierWarning);
    }

    const { registryHash, registryPath } = result.value;
    const refBySpecifier = (registryHashByDependency[dependency.plugin] ??= {});
    refBySpecifier[canonicalLockSpecifier(dependency.specifier)] = { registryHash, registryPath };
  }

  return { registryCache, registryHashByDependency, failureList, warningList };
}

/**
 * Where a dependency's package may have landed, in the order tried: its own env
 * under the target folder first, where `workspace setup` installed the exact
 * version this step declared, as in `runWorkflowInstance`.
 */
async function pluginSearchPath(
  workspace: WorkspaceContext,
  absoluteWorkflowPath: string,
): Promise<(dependency: PluginDependency) => DependencySearchPath> {
  const targetFolder =
    workspace.file === undefined
      ? resolveTargetFolder(workspace.directory, {})
      : await resolveWorkspaceTargetFolderOrWarn(workspace.file);

  return (dependency) => {
    const envDir = resolveDependencyEnvDir(targetFolder, dependency, workspace.directory);
    return {
      envDir,
      resolveFrom: [
        ...new Set([
          envDir,
          targetFolder,
          workspace.directory,
          path.dirname(absoluteWorkflowPath),
          process.cwd(),
        ]),
      ],
    };
  };
}

/** Every check past the document itself, on a workflow that is schema-valid. */
async function verifyLoadedWorkflow(
  workflow: Workflow,
  { workflowPath, absoluteWorkflowPath }: WorkflowLocation,
  cliSeedOverrideLayer: SeedOverrideLayer | undefined,
  options: WorkflowVerifyOptions,
): Promise<ExitCode> {
  // Before workspace discovery and plugin resolution, neither of which the
  // budget depends on: a workflow whose plugins are not installed yet, or that
  // has no workspace at all, still gets an answer to "what will this cost".
  printReportLines(describeStorageBudget(workflow));

  const workspaceReport = await loadWorkspaceContext(absoluteWorkflowPath, options);
  if (!present(workspaceReport)) return 1;
  const workspace = workspaceReport.value;

  const mergeReport = checkAgainstWorkspace({
    workflow,
    workflowPath,
    absoluteWorkflowPath,
    workspace,
    cliSeedOverrideLayer,
    env: process.env,
  });
  if (!present(mergeReport)) return 1;
  const mergedWorkflow = mergeReport.value;

  const dependencyList = collectWorkflowDependencies(mergedWorkflow);
  const { failureList, warningList, ...plugins } = await loadPluginRegistries(
    dependencyList,
    await pluginSearchPath(workspace, absoluteWorkflowPath),
  );
  printReportLines(reportLines('warn', warningList));
  printReportLines(describePluginLoadFailures(failureList));

  const lock = await readRawboxLock(workspace.directory);
  const lockReport = lock.isErr()
    ? failed([lock.error])
    : checkLock(lock.value, plugins.registryHashByDependency, dependencyList);
  if (!present(lockReport)) return 1;

  const resolutionReport = checkResolution(mergedWorkflow, workspace.name, plugins);
  if (!present(resolutionReport)) return 1;

  printReportLines(
    describeVerifiedWorkflow(workflow, resolutionReport.value, plugins.registryHashByDependency),
  );
  p.outro(pc.green('✅ Workflow verification complete and successful!'));
  return 0;
}

/**
 * Verifies a workflow document end to end:
 *
 * 1. the document declares `kind: Workflow` and matches the authoring schema;
 * 2. its workspace context is located — from `--workspace`, or by reading
 *    `kind: Workspace`. Failing to locate one is a failure of verification;
 * 3. the `backend:` ids and seed overrides that need both documents hold;
 * 4. every declared plugin's contract registry is loaded and agrees with
 *    `rawbox.lock` when present;
 * 5. the document is **resolved**, which checks every `plugin:` and
 *    `operation:` reference, and storage boundaries and seed data are validated
 *    on the result.
 *
 * What each stage checks and says is `verify-plan.ts`; this file loads what the
 * stages need and prints what they report.
 */
export async function verifyWorkflow(
  workflowPath: string,
  options: WorkflowVerifyOptions = {},
): Promise<ExitCode> {
  const absoluteWorkflowPath = path.resolve(process.cwd(), workflowPath);

  // Parsed before any I/O, so a malformed `--seed` is never reported as a
  // failure of either document.
  const seedFlagResult = parseSeedFlagList(options.seed ?? []);
  if (seedFlagResult.isErr()) {
    present(failed([seedFlagResult.error]));
    return 1;
  }

  const s = p.spinner();
  s.start(`Loading workflow from ${pc.green(workflowPath)}...`);

  try {
    const loaded = await loadWorkflowFile(absoluteWorkflowPath, workflowPath);
    if (loaded.isErr()) {
      s.error('Validation failed.');
      present(failed(describeWorkflowLoadFailure(loaded.error)));
      return 1;
    }
    s.stop(`Workflow "${pc.cyan(loaded.value.name)}" loaded and schema validated.`);

    return await verifyLoadedWorkflow(
      loaded.value,
      { workflowPath, absoluteWorkflowPath },
      seedOverrideLayerFromFlags(seedFlagResult.value),
      options,
    );
  } catch (error) {
    s.error('Failed.');
    p.log.error(pc.red(`Error: ${getErrorMessage(error)}`));
    return 1;
  }
}
