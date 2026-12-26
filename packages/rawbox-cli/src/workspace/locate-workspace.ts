import path from 'node:path';

import * as p from '@clack/prompts';
import { err, ok, type Result } from 'neverthrow';
import pc from 'picocolors';

import { DOCUMENT_KIND, discoverWorkspace, type WorkspaceDiscovery } from '@rawbox/runner';

import { describeAmbiguousWorkspace } from './discovery-messages.js';

type WorkspaceLocation =
  | { readonly kind: 'located'; readonly file: string }
  | Extract<WorkspaceDiscovery, { kind: 'not-found' }>;

/**
 * The workspace a workflow command works against: `--workspace` when given,
 * otherwise the one discovered from the workflow's directory. Several
 * candidates is an error naming `purpose`; none is returned, because what that
 * means differs per command.
 */
export async function locateWorkspace(
  absoluteWorkflowPath: string,
  workspaceOption: string | undefined,
  purpose: string,
): Promise<Result<WorkspaceLocation, string>> {
  if (workspaceOption !== undefined) {
    return ok({ kind: 'located', file: path.resolve(process.cwd(), workspaceOption) });
  }

  const discovery = await discoverWorkspace(absoluteWorkflowPath, process.cwd());
  switch (discovery.kind) {
    case 'ambiguous':
      return err(describeAmbiguousWorkspace(discovery, purpose));
    case 'found':
      p.log.info(
        `Auto-discovered workspace ${pc.green(discovery.file)} (kind: ${DOCUMENT_KIND.WORKSPACE}).`,
      );
      return ok({ kind: 'located', file: discovery.file });
    case 'not-found':
      return ok(discovery);
  }
}
