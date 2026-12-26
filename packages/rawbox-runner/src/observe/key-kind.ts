/**
 * Whether a storage key is a queue. The log does not say: `run.plan` carries keys
 * without their strategy, and `storage.seed` only counts.
 *
 * Two things do. A queue is laid out differently from a plain value in the LMDB
 * store, and neither layout is ever removed, so the store tells what the key has
 * been. A PostgreSQL store is not opened, since that takes its credentials. The
 * workflow documents declare the strategy, but may have changed since the run.
 * Either one saying "queue" is enough: a queue must never be shown as written by the
 * wrong step, and a plain key taken for a queue only costs a link.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { descriptorFor, type BoxStrategy } from '@rawbox/store';
import { BoxObserverLmdb } from '@rawbox/store/box-observer-lmdb';

import { loadAndValidateWorkspace } from '../tool/setup-workspace.js';
import { resolveKeyTable } from '../workflow/key-table.js';
import type { Workflow } from '../workflow/workflow-types.js';
import { findWorkspaceDocumentIn } from '../workspace/discovery.js';
import { resolveTargetFolder } from '../workspace/workspace-types.js';
import type { KeyKind } from './explain-types.js';
import { loadWorkflow } from './health.js';

export interface KeyUse {
  /** The workflow whose step reads the key. */
  readonly reader: string;
  readonly owner: string;
  readonly key: string;
}

export type ReadKeyKind = (use: KeyUse) => KeyKind;

type Kind = 'plain' | 'queue';

function isPlainName(name: string): boolean {
  return name !== '' && !/[/\\]/.test(name) && !name.includes('..');
}

/** How each key of one workflow is laid out. Empty when there is no store to read. */
function readStoredKinds(
  targetFolder: string,
  workspace: string,
  workflow: string,
): ReadonlyMap<string, Kind> {
  const kindByKey = new Map<string, Kind>();
  // The name is part of a path, and comes from a file.
  if (!isPlainName(workspace)) {
    return kindByKey;
  }
  const dataUrl = pathToFileURL(`${path.join(targetFolder, 'data')}${path.sep}`);
  const opened = BoxObserverLmdb.openSync(workspace, dataUrl);
  if (opened.isErr()) {
    return kindByKey;
  }
  const observer = opened.value;
  try {
    for (const { key, queueDepth } of observer.listKeysSync(workflow).unwrapOr([])) {
      // A key that has been both is listed twice.
      if (queueDepth !== undefined || !kindByKey.has(key)) {
        kindByKey.set(key, queueDepth === undefined ? 'plain' : 'queue');
      }
    }
  } finally {
    observer.closeSync();
  }
  return kindByKey;
}

/** The workflows of the workspace that uses `targetFolder`, by name. Those that do not load are left out. */
async function readWorkflowDocuments(
  targetFolder: string,
  workspaceName: string,
): Promise<ReadonlyMap<string, Workflow>> {
  const workflowByName = new Map<string, Workflow>();
  const directory = path.dirname(targetFolder);
  const workspacePath = await findWorkspaceDocumentIn(directory);
  if (workspacePath === undefined) {
    return workflowByName;
  }
  const loaded = await loadAndValidateWorkspace(workspacePath);
  if (
    loaded.isErr() ||
    loaded.value.name !== workspaceName ||
    resolveTargetFolder(directory, loaded.value) !== path.resolve(targetFolder)
  ) {
    return workflowByName;
  }
  for (const workflowPath of loaded.value.workflowPathList) {
    const workflow = await loadWorkflow(workspacePath, workflowPath);
    if (!('loadError' in workflow)) {
      workflowByName.set(workflow.name, workflow);
    }
  }
  return workflowByName;
}

function declaredStrategyOf({ storage }: Workflow, key: string): BoxStrategy {
  return resolveKeyTable(storage).byKey.get(key)?.strategy ?? storage.defaultStrategy;
}

export async function createKeyKindReader(
  targetFolder: string,
  workspace: string,
): Promise<ReadKeyKind> {
  const workflowByName = await readWorkflowDocuments(targetFolder, workspace);
  const storedByOwner = new Map<string, ReadonlyMap<string, Kind>>();

  return ({ reader, owner, key }) => {
    const storedKinds =
      storedByOwner.get(owner) ?? readStoredKinds(targetFolder, workspace, owner);
    storedByOwner.set(owner, storedKinds);
    const stored = storedKinds.get(key);
    if (stored === 'queue') {
      return { kind: 'queue', from: 'storage' };
    }
    // The reader declares how it reads the key, the owner how it writes it.
    const declaredList = [reader, owner].map((name) => {
      const workflow = workflowByName.get(name);
      return workflow && descriptorFor(declaredStrategyOf(workflow, key)).hasDepth;
    });
    if (declaredList.includes(true)) {
      return { kind: 'queue', from: 'workflow-document' };
    }
    if (stored === 'plain') {
      return { kind: 'plain', from: 'storage' };
    }
    return declaredList.includes(undefined)
      ? { kind: 'unknown' }
      : { kind: 'plain', from: 'workflow-document' };
  };
}
