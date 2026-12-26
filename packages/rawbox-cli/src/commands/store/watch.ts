/**
 * `store watch <workspace> [key…] [--interval ms]` — polls a workspace's
 * storage and prints keys whose value changed since the previous poll, with
 * timestamps.
 *
 * **Snapshot hygiene is the whole design constraint here**
 * (OBSERVABILITY.md, "Snapshot hygiene"): a `BoxObserverLmdb` resets its shared
 * MVCC read transaction in a `finally` after *every* method call
 * (rawbox-store/README.md, "Observation — `peek` is not `get`"), so the correct — and only supported — way to
 * poll is what that README itself prescribes: open **one** observer for the
 * whole watch and call its synchronous methods again on an interval, never
 * hold a transaction or an iterator across polls, and never re-open the
 * environment per poll. This command does exactly that: one observer set
 * (`openWorkspaceObserverSet`, which does the one `openSync`) at start, one
 * `close` in a `finally` at the end, and nothing in between but the set's
 * reads. The set awaits only *between* its synchronous observer calls, never
 * inside one, so no transaction is ever held across an `await` either. No
 * transaction handling of this command's own invention exists anywhere in this
 * file.
 *
 * `key` selectors are `<workflow>:<key>` (`:` cannot appear in either half —
 * FORMAT.md, "Storage keys", excludes it from the character set — so the separator is
 * unambiguous). With none given, every key currently in the workspace is
 * watched, re-discovered each poll so a key or workflow that appears after
 * `watch` started is picked up rather than missed.
 */

import type { BoxObserverLmdb } from '@rawbox/store/box-observer-lmdb';
import type { BoxStrategy } from '@rawbox/store';
import { ok, err, type Result } from 'neverthrow';

import { openCommandOutput } from '../../render/terminal-sink.js';
import { resolveStoreTarget, type StoreTarget } from '../../store/target.js';
import { numericOptionProblem } from '../../utils/numeric-options.js';
import {
  hasDeclaredBackends,
  isFifoStrategy,
  openWorkspaceObserverSet,
  queueDepthOf,
  type ObservedInspection,
  type WorkspaceObserverSet,
} from '../../store/observers.js';
import type { ExitCode } from '../../utils/exit.js';
import { sleep } from '../../utils/sleep.js';

interface StoreWatchKeySelector {
  readonly workflow: string;
  readonly key: string;
}

interface StoreWatchOptions {
  /** Poll period in milliseconds. */
  interval?: number;
  output?: 'text' | 'json';
  cwd?: string;
  /** Where output goes. Defaults to `process.stdout.write`; tests capture instead. */
  write?: (text: string) => void;
  /** Where error diagnostics and warnings go. Defaults to `process.stderr.write`; tests capture instead. */
  writeErr?: (text: string) => void;
  /**
   * Test seam: bounds how many polls this command performs before returning,
   * instead of looping until the process is stopped — mirrors `runs tail
   * --follow`'s `maxPolls`.
   */
  maxPolls?: number;
  /**
   * Test seam, invoked once per poll with the live observer. Lets a test
   * assert `readerListSync()` shows no pinned transaction *during* a watch
   * loop, not merely after `closeSync` — see `box-observer-lmdb.test.ts`'s
   * own interference suite for the pattern this mirrors.
   *
   * **Deliberately typed to the concrete class.** It exists solely to inspect
   * LMDB's *reader table*, and `readerListSync` is deliberately absent from the
   * backend-agnostic `BoxObserver` interface because a reader table has no
   * cross-backend meaning. Widening this to `BoxObserver` would leave the hook
   * unable to do the one thing it is for, and push a cast into the test to
   * compensate. It is not called when no local observer could be opened.
   *
   * When a second backend supplies an observer, this seam needs a decision
   * rather than a widening: the snapshot-hygiene property it asserts is an
   * LMDB-specific property.
   */
  onPoll?: (observer: BoxObserverLmdb, pollIndex: number) => void;
}

function parseWatchKeySelector(raw: string): Result<StoreWatchKeySelector, string> {
  const separatorIndex = raw.indexOf(':');
  if (separatorIndex <= 0 || separatorIndex === raw.length - 1) {
    return err(`Key selector "${raw}" must be "<workflow>:<key>".`);
  }
  return ok({
    workflow: raw.slice(0, separatorIndex),
    key: raw.slice(separatorIndex + 1),
  });
}

interface ChangeRecord {
  readonly ts: string;
  readonly workflow: string;
  readonly key: string;
  /**
   * Echoed straight from `BoxInspection.strategy`, whose type is
   * `BoxStrategy['name']` (`@rawbox/store`, `box-store/box-peek.ts`).
   *
   * **Derived, not a hand-written pair**, so a strategy joining the union
   * widens this with no edit. The code below still only ever *constructs* LMDB
   * strategies: what it reports is whatever the observer found, and what it can
   * inspect is the LMDB store's business.
   */
  readonly strategy: BoxStrategy['name'];
  readonly valueSizeBytes: number;
  readonly depth?: number;
}

async function loadWorkflowKeys(
  observerSet: WorkspaceObserverSet,
  workflow: string,
  cache: Map<string, ObservedInspection[] | undefined>,
): Promise<ObservedInspection[] | undefined> {
  if (cache.has(workflow)) {
    return cache.get(workflow);
  }
  const keysResult = await observerSet.listKeys(workflow);
  const entryList = keysResult.isOk() ? keysResult.value : undefined;
  cache.set(workflow, entryList);
  return entryList;
}

/** Every `{workflow, key}` currently visible, used when no explicit selector was given. */
async function discoverAllKeys(
  observerSet: WorkspaceObserverSet,
  keysByWorkflow: Map<string, ObservedInspection[] | undefined>,
): Promise<StoreWatchKeySelector[]> {
  const workflowListResult = await observerSet.listWorkflows();
  if (workflowListResult.isErr()) {
    return [];
  }

  const selectorList: StoreWatchKeySelector[] = [];
  for (const workflow of workflowListResult.value) {
    const entryList = await loadWorkflowKeys(observerSet, workflow, keysByWorkflow);
    if (entryList === undefined) {
      continue;
    }
    for (const entry of entryList) {
      selectorList.push({ workflow, key: entry.key });
    }
  }
  return selectorList;
}

/** The comparable form of one key's current value: its JSON, or the read error. */
async function fingerprintOf(
  observerSet: WorkspaceObserverSet,
  entry: ObservedInspection,
  workflow: string,
  key: string,
): Promise<string> {
  const isQueue = isFifoStrategy(entry.strategy);
  const readResult = isQueue
    ? await observerSet.peekAll(entry, workflow, key)
    : await observerSet.peek(entry, workflow, key);
  return readResult.isOk() ? JSON.stringify(readResult.value) : `err:${readResult.error}`;
}

/** One poll's worth of change detection over the selected keys, updating `fingerprintMap` in place. */
async function pollOnce(
  observerSet: WorkspaceObserverSet,
  explicitSelectorList: readonly StoreWatchKeySelector[],
  fingerprintMap: Map<string, string>,
  emit: (record: ChangeRecord) => void,
): Promise<void> {
  const keysByWorkflow = new Map<string, ObservedInspection[] | undefined>();
  const selectorList =
    explicitSelectorList.length > 0
      ? explicitSelectorList
      : await discoverAllKeys(observerSet, keysByWorkflow);

  for (const { workflow, key } of selectorList) {
    const entryList = await loadWorkflowKeys(observerSet, workflow, keysByWorkflow);
    if (entryList === undefined) {
      continue;
    }
    const entry = entryList.find((candidate) => candidate.key === key);
    if (entry === undefined) {
      continue;
    }

    const fingerprint = await fingerprintOf(observerSet, entry, workflow, key);
    const id = `${workflow}:${key}`;
    const previous = fingerprintMap.get(id);
    fingerprintMap.set(id, fingerprint);

    // First sighting of a key establishes the baseline silently; only a
    // change from a *previous* poll is reported.
    if (previous !== undefined && previous !== fingerprint) {
      const depth = queueDepthOf(entry);
      emit({
        ts: new Date().toISOString(),
        workflow,
        key,
        strategy: entry.strategy,
        valueSizeBytes: entry.valueSizeBytes,
        ...(depth !== undefined ? { depth } : {}),
      });
    }
  }
}

function parseWatchKeySelectorList(rawList: readonly string[]): Result<StoreWatchKeySelector[], string> {
  const selectorList: StoreWatchKeySelector[] = [];
  for (const raw of rawList) {
    const parsed = parseWatchKeySelector(raw);
    if (parsed.isErr()) {
      return err(parsed.error);
    }
    selectorList.push(parsed.value);
  }
  return ok(selectorList);
}

async function resolveWatchInputs(
  workspaceArg: string,
  keyArgList: readonly string[],
  options: StoreWatchOptions,
): Promise<Result<{ target: StoreTarget; selectorList: StoreWatchKeySelector[]; intervalMs: number }, string>> {
  const cwd = options.cwd ?? process.cwd();
  const intervalMs = options.interval ?? 1000;

  const optionProblem = numericOptionProblem([['--interval', intervalMs, { integer: true, min: 1 }]]);
  if (optionProblem !== undefined) {
    return err(optionProblem);
  }

  const targetResult = await resolveStoreTarget(workspaceArg, cwd);
  if (targetResult.isErr()) {
    return err(targetResult.error);
  }

  const selectorResult = parseWatchKeySelectorList(keyArgList);
  if (selectorResult.isErr()) {
    return err(selectorResult.error);
  }

  return ok({ target: targetResult.value, selectorList: selectorResult.value, intervalMs });
}

export async function storeWatchCommand(
  workspaceArg: string,
  keyArgList: readonly string[],
  options: StoreWatchOptions = {},
): Promise<ExitCode> {
  const { write, isClosed } = openCommandOutput(options.write);
  const writeErr = options.writeErr ?? ((text: string) => process.stderr.write(text));

  const inputsResult = await resolveWatchInputs(workspaceArg, keyArgList, options);
  if (inputsResult.isErr()) {
    writeErr(`${inputsResult.error}\n`);
    return 1;
  }
  const { target, selectorList, intervalMs } = inputsResult.value;

  // One observer set for the whole watch, closed in the `finally` below.
  const observerSet = await openWorkspaceObserverSet(target);
  try {
    if (!hasDeclaredBackends(target) && observerSet.lmdbOpenError !== undefined) {
      write(
        `No storage state found for workspace "${target.workspaceName}" yet (${observerSet.lmdbOpenError}). ` +
          `Nothing to watch until a workflow writes to it.\n`,
      );
      return 0;
    }
    for (const warning of observerSet.backendWarningList) {
      writeErr(`Warning: ${warning}\n`);
    }

    await pollLoop(observerSet, selectorList, options, intervalMs, buildEmit(options, write), isClosed);
  } finally {
    await observerSet.close();
  }
  return 0;
}

/** Polls until `maxPolls` or a closed pipe (else forever), sleeping `intervalMs` between polls. */
async function pollLoop(
  observerSet: WorkspaceObserverSet,
  selectorList: readonly StoreWatchKeySelector[],
  options: StoreWatchOptions,
  intervalMs: number,
  emit: (record: ChangeRecord) => void,
  isClosed: () => boolean,
): Promise<void> {
  const fingerprintMap = new Map<string, string>();
  let pollIndex = 0;
  while (!isClosed() && (options.maxPolls === undefined || pollIndex < options.maxPolls)) {
    await pollOnce(observerSet, selectorList, fingerprintMap, emit);
    if (options.onPoll !== undefined && observerSet.lmdbObserver !== undefined) {
      options.onPoll(observerSet.lmdbObserver, pollIndex);
    }
    pollIndex += 1;

    if (options.maxPolls === undefined || pollIndex < options.maxPolls) {
      await sleep(intervalMs);
    }
  }
}

/** Builds the `emit` callback used by `pollOnce` to write text or JSON change records. */
function buildEmit(
  options: StoreWatchOptions,
  write: (text: string) => void,
): (record: ChangeRecord) => void {
  return (record: ChangeRecord): void => {
    if (options.output === 'json') {
      write(`${JSON.stringify(record)}\n`);
      return;
    }
    const depthNote = record.depth !== undefined ? `, depth ${record.depth}` : '';
    write(
      `[${record.ts}] ${record.workflow}:${record.key} changed ` +
        `(${record.strategy}${depthNote}, ${record.valueSizeBytes}B)\n`,
    );
  };
}
