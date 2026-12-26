/**
 * The `[path]` of the commands that report on a whole workspace: resolved like
 * `store list`'s `<workspace>` argument (`../store/target.js`), except that a
 * bare name is rejected, since only a document carries `workflowPathList`.
 * Path omitted is the current directory.
 */

import { ok, err, type Result } from 'neverthrow';
import type { Workspace } from '@rawbox/runner';

import { resolveStoreTarget, type StoreTarget } from '../store/target.js';

export type WorkspaceDocumentTarget = StoreTarget & {
  readonly workspaceDoc: Workspace;
  readonly workspaceDocPath: string;
};

export async function resolveWorkspaceDocumentTarget(
  /** The command as typed, for the error message. */
  commandName: string,
  pathArg: string | undefined,
  cwd: string,
): Promise<Result<WorkspaceDocumentTarget, string>> {
  const targetResult = await resolveStoreTarget(pathArg ?? '.', cwd);
  if (targetResult.isErr()) {
    return err(targetResult.error);
  }
  const target = targetResult.value;
  if (target.workspaceDoc === undefined || target.workspaceDocPath === undefined) {
    return err(
      `"${commandName}" needs to resolve the workspace document itself to know its ` +
        `workflowPathList — pass a path to the document or its directory, not a bare name.`,
    );
  }
  return ok({
    ...target,
    workspaceDoc: target.workspaceDoc,
    workspaceDocPath: target.workspaceDocPath,
  });
}
