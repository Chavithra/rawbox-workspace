/**
 * `store list <workspace-or-path> [--workflow w]` — every storage key a
 * workspace has actually written, read through `BoxObserverLmdb` (never
 * `BoxStoreLmdb`, whose in-process `listKeysSync`-equivalent creates an empty
 * database for a workflow that never ran — the observer's read-only open is
 * the zero-write path (OBSERVABILITY.md, "The out-of-process observer")).
 *
 * Sizes are the **uncompressed** bytes `valueSizeMax` is checked against —
 * never on-disk bytes, which `compression: true` makes different — matching
 * `BoxInspection.valueSizeBytes` exactly (rawbox-store/README.md, "Observation — `peek` is not `get`").
 *
 * When the workspace document is resolvable (a document or directory
 * argument, or a bare name found under a discovered data root whose sibling
 * workspace document `resolveStoreTarget` also located), each row is joined
 * against the declared `valueSizeMax`/`queueSizeMax` for that key
 * (`../../store/declared.js`) — the runtime counterpart to `verify`'s static
 * budget report. A key bound only by a step and declared nowhere falls back
 * to `defaultStrategy`, exactly as the runner resolves it, and is labelled
 * `bound` rather than `declared`.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';
import { ok, err, type Result } from 'neverthrow';
import { seedCapacityOf, type BoxInspection } from '@rawbox/store';

import { renderTable } from '../../runs/format.js';
import { resolveStoreTarget, type StoreTarget } from '../../store/target.js';
import { buildDeclaredIndex, type DeclaredIndex } from '../../store/declared.js';
import {
  hasDeclaredBackends,
  isFifoStrategy,
  openWorkspaceObserverSet,
  type ObservedInspection,
  type WorkspaceObserverSet,
} from '../../store/observers.js';
import type { ExitCode } from '../../utils/exit.js';

interface StoreListOptions {
  workflow?: string;
  output?: 'text' | 'json';
  cwd?: string;
}

interface DeclaredView {
  readonly source: 'declared' | 'bound';
  readonly valueSizeMax: number;
  readonly queueSizeMax?: number;
}

interface ListRow {
  readonly workflow: string;
  readonly key: string;
  readonly strategy: BoxInspection['strategy'];
  readonly valueSizeBytes: number;
  readonly valueSizeMaxBytes: number;
  readonly fifo?: { readonly depth: number; readonly capacity?: number };
  readonly declared?: DeclaredView;
}

function declaredViewFor(
  declaredIndex: DeclaredIndex | undefined,
  workflow: string,
  key: string,
): DeclaredView | undefined {
  const declared = declaredIndex?.get(workflow)?.get(key);
  if (declared === undefined) {
    return undefined;
  }

  const queueSizeMax =
    isFifoStrategy(declared.strategy.name) && 'queueSizeMax' in declared.strategy
      ? declared.strategy.queueSizeMax
      : undefined;

  return {
    source: declared.source,
    valueSizeMax: declared.strategy.valueSizeMax,
    ...(queueSizeMax !== undefined ? { queueSizeMax } : {}),
  };
}

/**
 * The declared queue capacity for `key`, via `seedCapacityOf` on the FULL
 * declared strategy — `queueSizeMax - 1` for `lmdb-fifo`'s ring (`@rawbox/store`,
 * `strategy/descriptor.ts`). Deliberately a separate lookup from
 * {@link declaredViewFor} rather than a field folded into its `DeclaredView`:
 * that return value is serialised verbatim into `store list --output json`'s
 * `declared` field (`buildListRow` below), and adding a field there would be
 * a JSON output shape change. `row.fifo.capacity` is the existing,
 * already-stable field this number feeds instead.
 */
function declaredCapacityFor(
  declaredIndex: DeclaredIndex | undefined,
  workflow: string,
  key: string,
): number | undefined {
  const declared = declaredIndex?.get(workflow)?.get(key);
  return declared === undefined ? undefined : seedCapacityOf(declared.strategy);
}

async function loadDeclaredIndex(target: StoreTarget): Promise<DeclaredIndex | undefined> {
  if (target.workspaceDoc === undefined || target.workspaceDocPath === undefined) {
    return undefined;
  }
  return buildDeclaredIndex(target.workspaceDocPath, target.workspaceDoc);
}

function reportEmptyStore(
  workspaceName: string,
  lmdbOpenError: string,
  output: StoreListOptions['output'],
): void {
  // Friendly empty state: no data directory / no environment yet. Exit 0 —
  // "nothing has run" is a normal answer for a listing command, not a failure.
  if (output === 'json') {
    console.log(JSON.stringify([]));
    return;
  }
  p.log.info(
    `No runs have written state yet for workspace "${workspaceName}" (${lmdbOpenError}).`,
  );
}

async function collectListRows(
  observerSet: WorkspaceObserverSet,
  workflowFilter: string | undefined,
  declaredIndex: DeclaredIndex | undefined,
): Promise<Result<ListRow[], string>> {
  const workflowListResult = await observerSet.listWorkflows();
  if (workflowListResult.isErr()) {
    return err(workflowListResult.error);
  }

  const workflowList =
    workflowFilter !== undefined
      ? workflowListResult.value.filter((workflow) => workflow === workflowFilter)
      : workflowListResult.value;

  const rowList: ListRow[] = [];
  for (const workflow of workflowList) {
    const keysResult = await observerSet.listKeys(workflow);
    if (keysResult.isErr()) {
      continue;
    }

    for (const entry of keysResult.value) {
      const declared = declaredViewFor(declaredIndex, workflow, entry.key);
      const capacity = declaredCapacityFor(declaredIndex, workflow, entry.key);
      rowList.push(buildListRow(workflow, entry, declared, capacity));
    }
  }
  return ok(rowList);
}

export async function storeListCommand(
  workspaceArg: string,
  options: StoreListOptions = {},
): Promise<ExitCode> {
  const cwd = options.cwd ?? process.cwd();

  const targetResult = await resolveStoreTarget(workspaceArg, cwd);
  if (targetResult.isErr()) {
    p.log.error(pc.red(targetResult.error));
    return 1;
  }
  const target = targetResult.value;
  const declaredIndex = await loadDeclaredIndex(target);
  const observerSet = await openWorkspaceObserverSet(target);

  try {
    if (observerSet.lmdbOpenError !== undefined && !hasDeclaredBackends(target)) {
      reportEmptyStore(target.workspaceName, observerSet.lmdbOpenError, options.output);
      return 0;
    }

    for (const warning of observerSet.backendWarningList) {
      p.log.warn(pc.yellow(warning));
    }

    const rowListResult = await collectListRows(observerSet, options.workflow, declaredIndex);
    if (rowListResult.isErr()) {
      p.log.error(pc.red(rowListResult.error));
      return 1;
    }

    printListResult(rowListResult.value, options, target.workspaceName, declaredIndex !== undefined);
  } finally {
    await observerSet.close();
  }
  return 0;
}

/** Builds one `ListRow` from an enumerated entry and its declared view. */
function buildListRow(
  workflow: string,
  entry: Pick<
    ObservedInspection,
    'key' | 'strategy' | 'valueSizeBytes' | 'valueSizeMaxBytes' | 'queueDepth'
  >,
  declared: DeclaredView | undefined,
  capacity: number | undefined,
): ListRow {
  return {
    workflow,
    key: entry.key,
    strategy: entry.strategy,
    valueSizeBytes: entry.valueSizeBytes,
    valueSizeMaxBytes: entry.valueSizeMaxBytes,
    ...(entry.queueDepth === undefined
      ? {}
      : {
          fifo: {
            depth: entry.queueDepth,
            ...(capacity !== undefined ? { capacity } : {}),
          },
        }),
    ...(declared !== undefined ? { declared } : {}),
  };
}

function declaredMaxCell(declared: DeclaredView | undefined): string {
  if (declared === undefined) {
    return '-';
  }
  return declared.queueSizeMax !== undefined
    ? `${declared.valueSizeMax} / q${declared.queueSizeMax}`
    : String(declared.valueSizeMax);
}

function depthCell(fifo: ListRow['fifo']): string {
  if (fifo === undefined) {
    return '-';
  }
  return fifo.capacity !== undefined ? `${fifo.depth}/${fifo.capacity}` : String(fifo.depth);
}

/** Renders the listing result as text or JSON. */
function printListResult(
  rowList: readonly ListRow[],
  options: StoreListOptions,
  workspaceName: string,
  hasDeclaredIndex: boolean,
): void {
  if (options.output === 'json') {
    console.log(JSON.stringify(rowList, null, 2));
    return;
  }

  if (rowList.length === 0) {
    p.log.info(
      options.workflow !== undefined
        ? `No storage keys found for workflow "${options.workflow}" in workspace "${workspaceName}".`
        : `No storage keys found in workspace "${workspaceName}".`,
    );
    return;
  }

  const rows: string[][] = [
    ['KEY', 'WORKFLOW', 'STRATEGY', 'SIZE (bytes)', 'DECLARED MAX', 'SOURCE', 'DEPTH/CAP'],
    ...rowList.map((row) => [
      row.key,
      row.workflow,
      row.strategy,
      String(row.valueSizeBytes),
      declaredMaxCell(row.declared),
      row.declared?.source ?? (hasDeclaredIndex ? 'undeclared' : '-'),
      depthCell(row.fifo),
    ]),
  ];

  console.log(renderTable(rows));
}
