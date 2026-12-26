import path from 'node:path';

import { err, ok, type Result } from 'neverthrow';

import {
  loadWorkflowFile,
  type Workflow,
  type WorkflowLoadFailure,
  type WorkspaceDiscovery,
} from '@rawbox/runner';

import { locateWorkspace } from '../../workspace/locate-workspace.js';

interface WorkflowWithWorkspace {
  readonly workflow: Workflow;
  /** Where its workspace document is; `not-found` is returned because what that means differs per command. */
  readonly location:
    | { readonly kind: 'located'; readonly file: string }
    | Extract<WorkspaceDiscovery, { kind: 'not-found' }>;
}

type LoadFailure =
  | WorkflowLoadFailure
  | { readonly kind: 'ambiguous-workspace'; readonly message: string };

/**
 * Loads a workflow, then locates its workspace. The document comes first: what
 * is wrong with it is worth saying whether or not it has a workspace. A read
 * error throws, for the caller to report in its own words.
 */
export async function loadWithWorkspace(
  workflowPath: string,
  workspaceOption: string | undefined,
  purpose: string,
): Promise<Result<WorkflowWithWorkspace, LoadFailure>> {
  const absoluteWorkflowPath = path.resolve(process.cwd(), workflowPath);

  const loaded = await loadWorkflowFile(absoluteWorkflowPath, workflowPath);
  if (loaded.isErr()) {
    return err(loaded.error);
  }

  const location = await locateWorkspace(absoluteWorkflowPath, workspaceOption, purpose);
  return location.isErr()
    ? err({ kind: 'ambiguous-workspace', message: location.error })
    : ok({ workflow: loaded.value, location: location.value });
}
