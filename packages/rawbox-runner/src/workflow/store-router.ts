import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ok, err, type Result } from 'neverthrow';
import {
  storeIdentityOf,
  type Box,
  type BoxLocation,
  type BoxStrategy,
  type BoxStore,
  type BoxTransactionBatch,
} from '@rawbox/store';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';
import { BoxStorePg, PgPoolCache } from '@rawbox/store/box-store-pg';

import {
  collectBackendEnvProblems,
  collectBackendReferenceList,
  collectUnknownBackendProblems,
  resolveBackendConnection,
} from '../workspace/backends.js';
import { checkpointStrategyFor } from '../machine/checkpoint.js';
import type { Workspace } from '../workspace/workspace-types.js';
import type { ResolvedWorkflow, Workflow } from './workflow-types.js';

export interface OpenedWorkflowStore {
  readonly boxStore: BoxStore;
  readonly checkpointStrategy: BoxStrategy;
  close(): Promise<void>;
}

/**
 * Collects every {@link BoxStrategy} reachable during a workflow run — seeds,
 * step inputs/outputs/errors, and `storage.defaultStrategy` — so the store
 * opener allocates only the backends the run can actually touch.
 */
function collectStrategyList(
  authoredWorkflow: Workflow,
  resolvedWorkflow: ResolvedWorkflow,
): BoxStrategy[] {
  const strategyList: BoxStrategy[] = [authoredWorkflow.storage.defaultStrategy];

  for (const seed of resolvedWorkflow.seedData ?? []) {
    strategyList.push(seed.strategy);
  }

  for (const step of resolvedWorkflow.stepList) {
    for (const loc of Object.values(step.storageLocation.input)) {
      strategyList.push(loc.strategy);
    }
    for (const loc of Object.values(step.storageLocation.output)) {
      strategyList.push(loc.strategy);
    }
    for (const loc of Object.values(step.storageLocation.error)) {
      strategyList.push(loc.strategy);
    }
  }

  return strategyList;
}

export class WorkflowStoreRouter implements BoxStore {
  public constructor(
    private readonly primaryIdentityId: string,
    private readonly primaryStore: BoxStore,
    private readonly storeByIdentity: ReadonlyMap<string, BoxStore>,
  ) {}

  private resolveStoreForStrategy(strategy: BoxStrategy): Result<BoxStore, string> {
    const id = storeIdentityOf(strategy).id;
    const store = this.storeByIdentity.get(id);
    if (store === undefined) {
      return err(
        `No store opened for strategy '${strategy.name}' (store identity '${id}')`,
      );
    }
    return ok(store);
  }

  public async get(boxLocation: BoxLocation): Promise<Result<unknown, string>> {
    const storeResult = this.resolveStoreForStrategy(boxLocation.strategy);
    if (storeResult.isErr()) {
      return err(storeResult.error);
    }
    return storeResult.value.get(boxLocation);
  }

  public async put(box: Box<unknown>): Promise<Result<void, string>> {
    const storeResult = this.resolveStoreForStrategy(box.location.strategy);
    if (storeResult.isErr()) {
      return err(storeResult.error);
    }
    return storeResult.value.put(box);
  }

  public async transact(
    batch: BoxTransactionBatch,
  ): Promise<Result<Record<string, unknown>, string>> {
    const putsResult = this.planPuts(batch.puts ?? []);
    if (putsResult.isErr()) {
      return err(putsResult.error);
    }

    const getsResult = this.planGets(Object.entries(batch.gets ?? {}));
    if (getsResult.isErr()) {
      return err(getsResult.error);
    }

    const primaryPuts = putsResult.value;
    const { primaryGets, foreignList } = getsResult.value;

    if (foreignList.length === 0) {
      return this.runPrimaryBatch(primaryPuts, primaryGets, batch.afterGets);
    }

    return this.runSplitBatch(primaryPuts, primaryGets, foreignList, batch.afterGets);
  }

  private async runPrimaryBatch(
    puts: readonly Box<unknown>[],
    gets: Readonly<Record<string, BoxLocation>>,
    afterGets: BoxTransactionBatch['afterGets'],
  ): Promise<Result<Record<string, unknown>, string>> {
    if (puts.length === 0 && Object.keys(gets).length === 0 && afterGets === undefined) {
      return ok({});
    }
    return this.primaryStore.transact({
      puts,
      gets,
      ...(afterGets !== undefined ? { afterGets } : {}),
    });
  }

  private async runSplitBatch(
    primaryPuts: readonly Box<unknown>[],
    primaryGets: Readonly<Record<string, BoxLocation>>,
    foreignList: readonly { store: BoxStore; gets: Record<string, BoxLocation> }[],
    afterGets: BoxTransactionBatch['afterGets'],
  ): Promise<Result<Record<string, unknown>, string>> {
    const mergedOutput: Record<string, unknown> = {};

    const primaryResult = await this.runPrimaryBatch(primaryPuts, primaryGets, undefined);
    if (primaryResult.isErr()) {
      return err(primaryResult.error);
    }
    Object.assign(mergedOutput, primaryResult.value);

    for (const { store, gets } of foreignList) {
      const foreignResult = await store.transact({ gets });
      if (foreignResult.isErr()) {
        return err(foreignResult.error);
      }
      Object.assign(mergedOutput, foreignResult.value);
    }

    if (afterGets !== undefined) {
      const postResult = await this.commitAfterGets(afterGets, mergedOutput);
      if (postResult.isErr()) {
        return err(postResult.error);
      }
    }

    return ok(mergedOutput);
  }

  private async commitAfterGets(
    afterGets: NonNullable<BoxTransactionBatch['afterGets']>,
    mergedOutput: Readonly<Record<string, unknown>>,
  ): Promise<Result<void, string>> {
    const postPutsResult = this.planPuts(afterGets(mergedOutput));
    if (postPutsResult.isErr()) {
      return err(postPutsResult.error);
    }
    if (postPutsResult.value.length === 0) {
      return ok(undefined);
    }
    const postResult = await this.primaryStore.transact({
      puts: postPutsResult.value,
    });
    return postResult.isErr() ? err(postResult.error) : ok(undefined);
  }

  /** Every put must target the primary workflow store (or a single store if seeding). */
  private planPuts(puts: readonly Box<unknown>[]): Result<Box<unknown>[], string> {
    for (const box of puts) {
      const storeId = storeIdentityOf(box.location.strategy).id;
      if (storeId !== this.primaryIdentityId) {
        return err(
          `Write for key '${box.location.key}' targets '${storeId}', which is outside the workflow's primary store '${this.primaryIdentityId}'`,
        );
      }
    }
    return ok([...puts]);
  }

  /**
   * Splits reads into the primary store's and one group per foreign store, in
   * first-seen order. A foreign store that was never opened is refused here,
   * before any store has been touched.
   */
  private planGets(
    getEntries: readonly (readonly [string, BoxLocation])[],
  ): Result<
    {
      primaryGets: Record<string, BoxLocation>;
      foreignList: { store: BoxStore; gets: Record<string, BoxLocation> }[];
    },
    string
  > {
    const primaryGets: Record<string, BoxLocation> = {};
    const foreignById = new Map<string, { store: BoxStore; gets: Record<string, BoxLocation> }>();

    for (const [inputKey, loc] of getEntries) {
      const storeId = storeIdentityOf(loc.strategy).id;
      if (storeId === this.primaryIdentityId) {
        primaryGets[inputKey] = loc;
        continue;
      }

      const store = this.storeByIdentity.get(storeId);
      if (store === undefined) {
        return err(
          `Cross-workflow read for key '${loc.key}' targets unopened store '${storeId}'`,
        );
      }

      const group = foreignById.get(storeId) ?? { store, gets: {} };
      group.gets[inputKey] = loc;
      foreignById.set(storeId, group);
    }

    return ok({ primaryGets, foreignList: [...foreignById.values()] });
  }
}

/**
 * Preflights backend references and environment variables, then opens only the
 * store(s) the workflow actually references (LMDB and/or PostgreSQL backends).
 */
export async function openWorkflowStore(parameters: {
  authoredWorkflow: Workflow;
  resolvedWorkflow: ResolvedWorkflow;
  workspace: Workspace;
  workspaceLabel: string;
  workflowLabel: string;
  resolvedTargetFolder: string;
  /** Where `${VAR}` references in backend connections are read from. */
  env: Record<string, string | undefined>;
}): Promise<Result<OpenedWorkflowStore, string>> {
  const {
    authoredWorkflow,
    resolvedWorkflow,
    workspace,
    workspaceLabel,
    workflowLabel,
    resolvedTargetFolder,
    env,
  } = parameters;

  // 1. Preflight all backend references & env vars before touching disk/network
  const preflightProblems = collectPreflightProblems({
    authoredWorkflow,
    workspace,
    workspaceLabel,
    workflowLabel,
    env,
  });
  if (preflightProblems.length > 0) {
    return err(preflightProblems.join('\n'));
  }

  // 2. Open the distinct stores needed by this run
  const pgPoolCache = new PgPoolCache();
  const opened = await openReferencedStores({
    strategyList: collectStrategyList(authoredWorkflow, resolvedWorkflow),
    workspace,
    workspaceLabel,
    resolvedTargetFolder,
    env,
    pgPoolCache,
  });
  if (opened.isErr()) {
    return err(opened.error);
  }
  const storeByIdentity = opened.value;

  // Primary store identity matches the workflow's owned default strategy
  // (enforced by validateCoTransactionalStore; falls back cleanly to defaultStrategy).
  const ownedStrategies = collectOwnedStrategies(authoredWorkflow, resolvedWorkflow);
  const primaryStrategy =
    ownedStrategies[0] ?? authoredWorkflow.storage.defaultStrategy;
  const primaryIdentityId = storeIdentityOf(primaryStrategy).id;
  const primaryStore = storeByIdentity.get(primaryIdentityId);

  if (primaryStore === undefined) {
    await pgPoolCache.closeAll();
    return err(
      `No primary store opened for workflow '${resolvedWorkflow.name}' (${primaryIdentityId})`,
    );
  }

  const router = new WorkflowStoreRouter(
    primaryIdentityId,
    primaryStore,
    storeByIdentity,
  );

  return ok({
    boxStore: router,
    checkpointStrategy: checkpointStrategyFor(primaryStrategy),
    async close(): Promise<void> {
      // Only close network pools (PostgreSQL). `BoxStoreLmdb` is left open for
      // the process lifetime so lmdb-js's deferred `setTimeout(..., 0)` read-txn
      // reset does not race against `env.close()` in short-lived CLI children.
      await pgPoolCache.closeAll();
    },
  });
}

/** Unknown backend references, then unresolved environment variables, in that order. */
function collectPreflightProblems(parameters: {
  authoredWorkflow: Workflow;
  workspace: Workspace;
  workspaceLabel: string;
  workflowLabel: string;
  env: Record<string, string | undefined>;
}): string[] {
  const { authoredWorkflow, workspace, workspaceLabel, workflowLabel, env } = parameters;

  const unknownProblems = collectUnknownBackendProblems({
    document: authoredWorkflow,
    backends: workspace.backends,
    workflowLabel,
    workspaceSource: workspaceLabel,
  });

  const referencedBackendIds = [
    ...new Set(
      collectBackendReferenceList(authoredWorkflow).map((reference) => reference.backendId),
    ),
  ];

  const envProblems =
    referencedBackendIds.length > 0
      ? collectBackendEnvProblems({
          backends: workspace.backends,
          source: workspaceLabel,
          env,
          backendIdList: referencedBackendIds,
        })
      : [];

  return [...unknownProblems, ...envProblems];
}

/**
 * Opens one store per distinct store identity the strategies name: the
 * workspace LMDB environment, and one PostgreSQL store per referenced backend.
 * On failure the pools opened so far are closed.
 */
/** Determines whether LMDB and which PostgreSQL backend ids `strategyList` requires. */
function classifyRequiredStores(strategyList: readonly BoxStrategy[]): {
  needsLmdb: boolean;
  pgBackendIds: Set<string>;
} {
  let needsLmdb = false;
  const pgBackendIds = new Set<string>();

  for (const strategy of strategyList) {
    if (strategy.name === 'lmdb-kv' || strategy.name === 'lmdb-fifo') {
      needsLmdb = true;
    } else if (strategy.name === 'pg-kv' || strategy.name === 'pg-fifo') {
      pgBackendIds.add(strategy.backend);
    }
  }

  return { needsLmdb, pgBackendIds };
}

async function openReferencedStores(parameters: {
  strategyList: readonly BoxStrategy[];
  workspace: Workspace;
  workspaceLabel: string;
  resolvedTargetFolder: string;
  env: Record<string, string | undefined>;
  pgPoolCache: PgPoolCache;
}): Promise<Result<Map<string, BoxStore>, string>> {
  const { strategyList, workspace, workspaceLabel, resolvedTargetFolder, env, pgPoolCache } =
    parameters;

  const { needsLmdb, pgBackendIds } = classifyRequiredStores(strategyList);
  const storeByIdentity = new Map<string, BoxStore>();

  if (needsLmdb) {
    const dbDirUrl = pathToFileURL(path.join(resolvedTargetFolder, 'data'));
    const lmdbResult = BoxStoreLmdb.create(workspace.name, dbDirUrl);
    if (lmdbResult.isErr()) {
      return err(lmdbResult.error);
    }
    storeByIdentity.set('lmdb:workspace', lmdbResult.value);
  }

  for (const backendId of pgBackendIds) {
    const connResult = resolveBackendConnection({
      backends: workspace.backends,
      backendId,
      source: workspaceLabel,
      env,
    });
    if (connResult.isErr()) {
      await pgPoolCache.closeAll();
      return err(connResult.error);
    }

    const pgResult = await BoxStorePg.create(
      workspace.name,
      connResult.value,
      pgPoolCache,
    );
    if (pgResult.isErr()) {
      await pgPoolCache.closeAll();
      return err(`Backend "${backendId}" could not be opened: ${pgResult.error}`);
    }

    storeByIdentity.set(`pg:${backendId}`, pgResult.value);
  }

  return ok(storeByIdentity);
}

function collectOwnedStrategies(
  authoredWorkflow: Workflow,
  resolvedWorkflow: ResolvedWorkflow,
): BoxStrategy[] {
  const owned: BoxStrategy[] = [];
  for (const seed of resolvedWorkflow.seedData ?? []) {
    owned.push(seed.strategy);
  }
  for (const step of resolvedWorkflow.stepList) {
    for (const loc of Object.values(step.storageLocation.output)) {
      owned.push(loc.strategy);
    }
    for (const loc of Object.values(step.storageLocation.error)) {
      owned.push(loc.strategy);
    }
    for (const loc of Object.values(step.storageLocation.input)) {
      if (loc.workflow === undefined) {
        owned.push(loc.strategy);
      }
    }
  }
  if (owned.length === 0) {
    owned.push(authoredWorkflow.storage.defaultStrategy);
  }
  return owned;
}
