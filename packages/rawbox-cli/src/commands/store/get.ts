/**
 * `store get <workspace> <workflow> <key> [--full]` — prints one storage
 * key's value, non-destructively on both strategies.
 *
 * Reads exclusively through the observers' `peek`/`peekAll`
 * (`../../store/observers.js`) — never `get`, which on a FIFO is a
 * *destructive dequeue* (rawbox-store/README.md, "Observation — `peek` is not
 * `get`"). There is no write or delete flag on this command, anywhere, on
 * purpose: mutating state by hand is out of scope for `store`
 * (OBSERVABILITY.md, "CLI surfaces"'s no-write-flag rule).
 *
 * Each key's strategy comes from the observer's own enumeration, so this
 * command never has to be told it and never needs a workflow document.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';
import { ok, err, type Result } from 'neverthrow';

import { resolveStoreTarget } from '../../store/target.js';
import {
  hasDeclaredBackends,
  isFifoStrategy,
  openWorkspaceObserverSet,
  queueDepthOf,
  type ObservedInspection,
  type WorkspaceObserverSet,
} from '../../store/observers.js';
import type { ExitCode } from '../../utils/exit.js';

interface StoreGetOptions {
  full?: boolean;
  output?: 'text' | 'json';
  cwd?: string;
}

/** Text-mode values longer than this are truncated unless `--full` is passed. */
const TRUNCATE_AT_CHARS = 2000;

function renderValue(value: unknown, full: boolean): string {
  const json = JSON.stringify(value, null, 2) ?? String(value);
  if (full || json.length <= TRUNCATE_AT_CHARS) {
    return json;
  }
  return (
    `${json.slice(0, TRUNCATE_AT_CHARS)}\n` +
    `… truncated at ${TRUNCATE_AT_CHARS} characters (pass --full to see the whole value)`
  );
}

async function resolveEntriesToGet(
  observerSet: WorkspaceObserverSet,
  hasBackends: boolean,
  workspaceName: string,
  workflow: string,
  key: string,
): Promise<Result<ObservedInspection[], string>> {
  if (observerSet.lmdbOpenError !== undefined && !hasBackends) {
    // Friendly empty state, but `get` always needed a specific value, so this
    // is a failure a script can act on — unlike `store list`'s exit 0.
    return err(
      `No storage state found for workspace "${workspaceName}" — nothing has been ` +
        `written yet, so key "${key}" does not exist. (${observerSet.lmdbOpenError})`,
    );
  }

  for (const warning of observerSet.backendWarningList) {
    p.log.warn(pc.yellow(warning));
  }

  const keysResult = await observerSet.listKeys(workflow);
  if (keysResult.isErr()) {
    return err(
      `Workflow "${workflow}" has no storage state in workspace "${workspaceName}": ${keysResult.error}`,
    );
  }

  const entryList = keysResult.value.filter((entry) => entry.key === key);
  if (entryList.length === 0) {
    return err(
      `Key "${key}" does not exist in workflow "${workflow}" of workspace "${workspaceName}".`,
    );
  }

  return ok(entryList);
}

export async function storeGetCommand(
  workspaceArg: string,
  workflow: string,
  key: string,
  options: StoreGetOptions = {},
): Promise<ExitCode> {
  const cwd = options.cwd ?? process.cwd();
  const full = options.full ?? false;

  const targetResult = await resolveStoreTarget(workspaceArg, cwd);
  if (targetResult.isErr()) {
    p.log.error(pc.red(targetResult.error));
    return 1;
  }
  const target = targetResult.value;
  const observerSet = await openWorkspaceObserverSet(target);

  try {
    const entryListResult = await resolveEntriesToGet(
      observerSet,
      hasDeclaredBackends(target),
      target.workspaceName,
      workflow,
      key,
    );
    if (entryListResult.isErr()) {
      p.log.error(pc.red(entryListResult.error));
      return 1;
    }

    const resultList: GetResult[] = [];
    for (const entry of entryListResult.value) {
      resultList.push(await readEntry(observerSet, entry, workflow, key));
    }

    printGetResult(resultList, workflow, key, options, full);
  } finally {
    await observerSet.close();
  }
  return 0;
}

/** Reads one entry without consuming it: a queue's whole contents, or a key's single value. */
async function readEntry(
  observerSet: WorkspaceObserverSet,
  entry: ObservedInspection,
  workflow: string,
  key: string,
): Promise<GetResult> {
  if (isFifoStrategy(entry.strategy)) {
    const all = await observerSet.peekAll(entry, workflow, key);
    return {
      entry,
      elements: all.isOk() ? all.value : undefined,
      value: undefined,
      error: all.isErr() ? all.error : undefined,
    };
  }
  const value = await observerSet.peek(entry, workflow, key);
  return {
    entry,
    elements: undefined,
    value: value.isOk() ? value.value : undefined,
    error: value.isErr() ? value.error : undefined,
  };
}

interface GetResult {
  readonly entry: Pick<ObservedInspection, 'strategy' | 'fifo' | 'queueDepth'>;
  readonly elements: unknown[] | undefined;
  readonly value: unknown;
  readonly error: string | undefined;
}

/** Renders `store get` results as JSON or text. */
function printGetResult(
  resultList: readonly GetResult[],
  workflow: string,
  key: string,
  options: StoreGetOptions,
  full: boolean,
): void {
  if (options.output === 'json') {
    console.log(
      JSON.stringify(
        resultList.map(({ entry, value, elements, error }) => {
          const depth = queueDepthOf(entry);
          return {
            workflow,
            key,
            strategy: entry.strategy,
            ...(depth !== undefined ? { depth } : {}),
            ...(elements !== undefined ? { elements } : {}),
            ...(elements === undefined && error === undefined ? { value } : {}),
            ...(error !== undefined ? { error } : {}),
          };
        }),
        null,
        2,
      ),
    );
    return;
  }

  for (const { entry, value, elements, error } of resultList) {
    console.log(`key        ${key}`);
    console.log(`workflow   ${workflow}`);
    console.log(`strategy   ${entry.strategy}`);
    const depth = queueDepthOf(entry);
    if (depth !== undefined) {
      console.log(`depth      ${depth}`);
    }
    if (error !== undefined) {
      console.log(pc.red(`error      ${error}`));
    } else if (elements !== undefined) {
      console.log('elements (oldest first, index 0 is the next dequeue):');
      elements.forEach((element, index) => {
        console.log(`  [${index}] ${renderValue(element, full)}`);
      });
    } else {
      console.log(`value      ${renderValue(value, full)}`);
    }
    console.log('');
  }
}
