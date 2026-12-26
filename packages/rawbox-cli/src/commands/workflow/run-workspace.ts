import path from 'node:path';

import * as p from '@clack/prompts';
import { err, ok, type Result } from 'neverthrow';
import pc from 'picocolors';

import {
  DOCUMENT_KIND,
  loadAndValidateWorkspace,
  resolveTargetFolder,
  type Workspace,
  type WorkspaceSource,
} from '@rawbox/runner';

import { describeSearchedDirectories } from '../../workspace/discovery-messages.js';
import { locateWorkspace } from '../../workspace/locate-workspace.js';
import { resolveWorkspaceTargetFolderOrWarn } from '../../workspace/target-folder.js';

/**
 * The workspace a run belongs to: a document on disk, or the in-memory one
 * `--workspace-name` synthesizes (rawbox-runner README, "Implicit
 * (workspace-less) workspaces").
 */
export type RunWorkspace = ScratchWorkspace | DocumentWorkspace;

interface RunWorkspaceDirectories {
  /** What a relative specifier resolves against and where `rawbox.lock` would be. */
  readonly directory: string;
  /** Where envs, data, logs and the run registry live. */
  readonly targetFolder: string;
}

export interface ScratchWorkspace extends RunWorkspaceDirectories {
  readonly kind: 'scratch';
  readonly workspace: Workspace;
}

interface DocumentWorkspace extends RunWorkspaceDirectories {
  readonly kind: 'document';
  readonly file: string;
}

/**
 * The workflow's own directory stands in for "the workspace directory", and a
 * synthesized workspace never sets `targetFolder:`, so `.rawbox/` lands next to
 * the workflow file. Nothing is read or written.
 */
function scratchWorkspace(name: string, absoluteWorkflowPath: string): ScratchWorkspace {
  const directory = path.dirname(absoluteWorkflowPath);
  const workspace: Workspace = {
    kind: DOCUMENT_KIND.WORKSPACE,
    name,
    workflowPathList: [absoluteWorkflowPath],
  };
  return {
    kind: 'scratch',
    directory,
    targetFolder: resolveTargetFolder(directory, workspace),
    workspace,
  };
}

/**
 * Settles which workspace the run belongs to. Yargs keeps `--workspace` and
 * `--workspace-name` mutually exclusive; with neither, the document is
 * discovered, and finding none is an error: a run needs a workspace to resolve
 * plugins and scope storage.
 */
export async function resolveRunWorkspace(
  workflowPath: string,
  absoluteWorkflowPath: string,
  options: { workspace?: string | undefined; workspaceName?: string | undefined },
): Promise<Result<RunWorkspace, string>> {
  if (options.workspaceName !== undefined) {
    p.log.info(
      `state persisted under workspace ${pc.green(`"${options.workspaceName}"`)} — reruns ` +
        `with the same name share it.`,
    );
    return ok(scratchWorkspace(options.workspaceName, absoluteWorkflowPath));
  }

  const location = await locateWorkspace(absoluteWorkflowPath, options.workspace, 'run');
  if (location.isErr()) {
    return err(location.error);
  }
  if (location.value.kind === 'not-found') {
    return err(
      `Could not locate a workspace document for "${workflowPath}". Running a workflow ` +
        `needs a workspace context to resolve plugins and scope storage. Directories searched:\n` +
        describeSearchedDirectories(location.value) +
        `\nPass it explicitly: npx rawbox-cli workflow run ${workflowPath} --workspace <workspace file>\n` +
        `Or run without a workspace document at all: npx rawbox-cli workflow run ${workflowPath} ` +
        `--workspace-name <name>`,
    );
  }

  const { file } = location.value;
  return ok({
    kind: 'document',
    directory: path.dirname(file),
    targetFolder: await resolveWorkspaceTargetFolderOrWarn(file),
    file,
  });
}

/** The workspace as `runWorkflowInstance` takes it (rawbox-runner README, "The `WorkspaceSource` seam"). */
export function workspaceSourceOf(runWorkspace: RunWorkspace): WorkspaceSource {
  return runWorkspace.kind === 'scratch'
    ? { workspace: runWorkspace.workspace, dir: runWorkspace.directory }
    : runWorkspace.file;
}

/**
 * The workspace's name and validated content, for the registry entry and its
 * `logs:` block.
 *
 * A document that does not load is named after its file and has no content. That
 * is not reported here: `runWorkflowInstance`'s own preflight reports it, as a
 * `bootstrap.error` the registry entry's sink then observes.
 */
export async function loadRunWorkspace(
  runWorkspace: RunWorkspace,
): Promise<{ name: string; workspace: Workspace | undefined }> {
  if (runWorkspace.kind === 'scratch') {
    return { name: runWorkspace.workspace.name, workspace: runWorkspace.workspace };
  }

  const { file } = runWorkspace;
  return (await loadAndValidateWorkspace(file)).match<{
    name: string;
    workspace: Workspace | undefined;
  }>(
    (workspace) => ({ name: workspace.name, workspace }),
    () => ({ name: path.basename(file, path.extname(file)), workspace: undefined }),
  );
}
