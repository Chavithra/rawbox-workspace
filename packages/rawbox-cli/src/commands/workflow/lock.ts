import path from 'node:path';

import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  collectWorkflowDependencies,
  lockWorkspacePlugins,
  RAWBOX_LOCK_FILENAME,
  type PluginDependency,
} from '@rawbox/runner';
import { resolveWorkspaceTargetFolderOrWarn } from '../../workspace/target-folder.js';
import { describeSearchedDirectories } from '../../workspace/discovery-messages.js';

import { getErrorMessage } from '../../utils/error.js';
import type { ExitCode } from '../../utils/exit.js';
import { loadWithWorkspace } from './load-with-workspace.js';

interface WorkflowLockOptions {
  /** Path to the workspace config whose `rawbox.lock` is written. */
  workspace?: string;
}

/**
 * Resolves every `(plugin, specifier)` pair declared by the workflow's steps,
 * computes each contract-registry hash, and writes `workspaces/<workspace>/rawbox.lock`.
 *
 * **The workflow file is never modified.** That is the entire reason the lock
 * is a separate file: the agent-authored document stays pure `plugin` +
 * `specifier`, so re-reading it after locking never surfaces a shape its
 * author did not write. This command reads the workflow and writes only the lock.
 *
 * Because the lock is keyed at the workspace level, locking one workflow merges
 * into — rather than replaces — the entries its siblings contributed.
 */
export async function lockWorkflow(
  workflowPath: string,
  options: WorkflowLockOptions = {},
): Promise<ExitCode> {
  try {
    // Locking a document that does not validate would record hashes for a file
    // that can never run.
    const loaded = await loadWithWorkspace(workflowPath, options.workspace, 'lock');
    if (loaded.isErr()) {
      p.log.error(pc.red(loaded.error.message));
      return 1;
    }

    const { workflow, location } = loaded.value;
    if (location.kind === 'not-found') {
      p.log.error(
        pc.red(
          `Could not locate a workspace document for "${workflowPath}".\n` +
            `${RAWBOX_LOCK_FILENAME} is written per workspace, so one is required. ` +
            `Searched:\n${describeSearchedDirectories(location)}\n` +
            `Pass it explicitly: npx rawbox-cli workflow lock ${workflowPath} --workspace <workspace file>`,
        ),
      );
      return 1;
    }

    const dependencies = collectWorkflowDependencies(workflow);
    if (dependencies.length === 0) {
      p.log.warn(
        `Workflow "${workflow.name}" declares no plugins — nothing to lock.`,
      );
      return 0;
    }

    return await lockDependencies(location.file, dependencies);
  } catch (error) {
    p.log.error(
      pc.red(`Failed to lock workflow "${workflowPath}": ${getErrorMessage(error)}`),
    );
    return 1;
  }
}

/** Resolves `dependencies`, writes the lock, and reports each entry. */
async function lockDependencies(
  workspaceFile: string,
  dependencies: readonly PluginDependency[],
): Promise<ExitCode> {
  // Each `(plugin, specifier)` resolves in its own env under the workspace's
  // target folder, where `workspace setup` installed it. The lock is still
  // written beside `workspace.yaml`: the two are different questions.
  const targetFolder = await resolveWorkspaceTargetFolderOrWarn(workspaceFile);

  const s = p.spinner();
  s.start(
    `Resolving ${dependencies.length} plugin dependency/dependencies under ${pc.green(targetFolder)}...`,
  );

  const result = await lockWorkspacePlugins({
    workspaceDir: path.dirname(workspaceFile),
    dependencies,
    targetFolder,
  });
  if (result.isErr()) {
    s.error('Locking failed.');
    p.log.error(pc.red(result.error));
    return 1;
  }

  const { entries, lockPath, changed, envDirList } = result.value;
  s.stop(
    `Resolved ${entries.length} plugin dependency/dependencies across ${envDirList.length} env(s).`,
  );

  for (const entry of entries) {
    const mark = changed.includes(entry.name) ? pc.yellow('updated') : pc.dim('unchanged');
    p.log.step(
      `${pc.cyan(entry.name)} (${entry.specifier}) @ ${entry.resolved} → ${entry.registryHash} (${mark})`,
    );
    if (entry.specifierWarning !== undefined) {
      p.log.warn(pc.yellow(entry.specifierWarning));
    }
  }

  p.outro(
    pc.green(
      `✅ Wrote ${path.relative(process.cwd(), lockPath) || lockPath}. ` +
        `The workflow file was not modified.`,
    ),
  );
  return 0;
}
