import { Pool } from 'pg';
import { Packr } from 'msgpackr';
import { ok, err, type Result } from 'neverthrow';

import { type Box, type BoxLocation } from '../box.js';
import { errorMessage } from '../error-message.js';
import { descriptorFor } from '../strategy/descriptor.js';
import { type BoxStore, type BoxTransactionBatch } from './box-store.js';
import {
  checkValueSize,
  isPgStrategy,
  type PgBoxTarget,
  type PgStrategy,
} from './store-guards.js';

export interface PgQueryResult<
  TRow extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly rows: TRow[];
  readonly rowCount: number | null;
}

export interface PgPoolClient {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResult<TRow>>;
  release(err?: Error | boolean): void;
}

export interface PgPool {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<PgQueryResult<TRow>>;
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
}

const PG_SCHEMA_LOCK_ID = 729269;
const PG_HASH_PARTITION_COUNT = 16;

const pgPackr = new Packr({ copyBuffers: true });

export function encodePgValue(content: unknown): Result<Buffer, string> {
  try {
    const packed = pgPackr.pack(content);
    return ok(Buffer.from(packed));
  } catch (e: unknown) {
    return err(`Failed to encode value: ${errorMessage(e)}`);
  }
}

export function decodePgValue(raw: Uint8Array): Result<unknown, string> {
  try {
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    return ok(pgPackr.unpack(buffer));
  } catch (e: unknown) {
    return err(`Failed to decode value: ${errorMessage(e)}`);
  }
}

export function wrongPgStrategyMessage(
  key: string,
  expectedStrategy: PgStrategy['name'],
  foundStrategy: string,
): string {
  return (
    `Key '${key}' declares strategy '${expectedStrategy}', which requires PostgreSQL box ` +
    `strategy '${expectedStrategy}' — but PostgreSQL reports it currently holds ` +
    `'${foundStrategy}'. Either restore this key's strategy to '${foundStrategy}', or delete ` +
    `the row from 'rawbox_boxes' to discard the old data and let this run start fresh.`
  );
}

function unsupportedStrategyError(strategyName: string): string {
  return (
    `Unsupported strategy: '${strategyName}' — BoxStorePg routes 'pg-kv' and 'pg-fifo' only. ` +
    `Open a store for that backend, or declare a PostgreSQL strategy for this key.`
  );
}

/**
 * Validates that a connection string is a PostgreSQL URI (`postgres://` or
 * `postgresql://`).
 */
export function validatePgConnectionString(connection: string): Result<string, string> {
  if (
    !connection.startsWith('postgres://') &&
    !connection.startsWith('postgresql://')
  ) {
    return err(
      `Invalid PostgreSQL connection string: expected a "postgres://" or "postgresql://" URL, ` +
        `got ${JSON.stringify(connection)}.`,
    );
  }
  return ok(connection);
}

async function rollbackQuietly(client: PgPoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // The failure being rolled back is the one worth reporting.
  }
}

/**
 * Runs `body` inside one transaction on one client. Commits when it answers
 * `Ok`; rolls back when it answers `Err`, which is returned unchanged, or when
 * a statement throws, which is reported under `failureLabel`.
 */
async function runPgTransaction<TValue>(
  pool: PgPool,
  failureLabel: string,
  body: (client: PgPoolClient) => Promise<Result<TValue, string>>,
): Promise<Result<TValue, string>> {
  let client: PgPoolClient;
  try {
    client = await pool.connect();
  } catch (e: unknown) {
    return err(`PostgreSQL connection failed: ${errorMessage(e)}`);
  }

  try {
    await client.query('BEGIN');
    const result = await body(client);
    if (result.isErr()) {
      await rollbackQuietly(client);
      return result;
    }
    await client.query('COMMIT');
    return result;
  } catch (e: unknown) {
    await rollbackQuietly(client);
    return err(`${failureLabel}: ${errorMessage(e)}`);
  } finally {
    client.release();
  }
}

/**
 * Bootstraps the partitioned `rawbox_boxes` and `rawbox_fifo_items` schema
 * idempotently using an advisory transaction lock so concurrent runners on a
 * fresh database do not race on DDL.
 */
export async function ensurePgSchema(pool: PgPool): Promise<Result<void, string>> {
  return runPgTransaction(pool, 'PostgreSQL schema initialization failed', async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(${PG_SCHEMA_LOCK_ID})`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS rawbox_boxes (
        workspace   TEXT        NOT NULL,
        workflow    TEXT        NOT NULL,
        key         TEXT        NOT NULL,
        strategy    TEXT        NOT NULL CHECK (strategy IN ('pg-kv', 'pg-fifo')),
        kv_payload  BYTEA,
        fifo_depth  INTEGER     NOT NULL DEFAULT 0 CHECK (fifo_depth >= 0),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace, workflow, key)
      ) PARTITION BY HASH (workspace, workflow)
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS rawbox_fifo_items (
        id          BIGSERIAL   NOT NULL,
        workspace   TEXT        NOT NULL,
        workflow    TEXT        NOT NULL,
        key         TEXT        NOT NULL,
        payload     BYTEA       NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace, workflow, id),
        FOREIGN KEY (workspace, workflow, key)
          REFERENCES rawbox_boxes (workspace, workflow, key)
          ON DELETE CASCADE
      ) PARTITION BY HASH (workspace, workflow)
    `);

    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_rawbox_fifo_head
      ON rawbox_fifo_items (workspace, workflow, key, id ASC)
    `);

    for (let i = 0; i < PG_HASH_PARTITION_COUNT; i += 1) {
      await client.query(`
        CREATE TABLE IF NOT EXISTS rawbox_boxes_p${i}
        PARTITION OF rawbox_boxes
        FOR VALUES WITH (MODULUS ${PG_HASH_PARTITION_COUNT}, REMAINDER ${i})
      `);
      await client.query(`
        CREATE TABLE IF NOT EXISTS rawbox_fifo_items_p${i}
        PARTITION OF rawbox_fifo_items
        FOR VALUES WITH (MODULUS ${PG_HASH_PARTITION_COUNT}, REMAINDER ${i})
      `);
    }

    return ok();
  });
}

/** `pg` takes mutable parameter lists, so each call hands it a copy. */
function toPgPool(pool: Pool): PgPool {
  return {
    query: <TRow extends Record<string, unknown>>(text: string, values?: readonly unknown[]) =>
      pool.query<TRow>(text, values && [...values]),
    async connect(): Promise<PgPoolClient> {
      const client = await pool.connect();
      return {
        query: <TRow extends Record<string, unknown>>(text: string, values?: readonly unknown[]) =>
          client.query<TRow>(text, values && [...values]),
        release: (e) => client.release(e),
      };
    },
    end: () => pool.end(),
  };
}

/** A pool for one connection string, and whether its opener also wants it ended. */
export interface PgPoolHandle {
  readonly pool: PgPool;
  /** `true` when {@link PgPoolCache.closeAll} ends the pool. */
  readonly isOwned: boolean;
}

/** Supplies the pool of a connection string. It need not connect yet. */
export type PgPoolOpener = (connection: string) => PgPoolHandle;

/**
 * Pools PostgreSQL connections per connection URL for one workflow run or CLI
 * inspection command. Owns connection lifecycle via {@link closeAll}.
 */
export class PgPoolCache {
  private static readonly testPools = new Map<string, PgPool>();

  /**
   * Registers an external/in-memory pool (e.g. PGlite) for a connection string
   * during tests. For code that builds its own `PgPoolCache`; a caller that
   * holds the cache passes a {@link PgPoolOpener} instead.
   */
  public static registerTestPool(connection: string, pool: PgPool): void {
    PgPoolCache.testPools.set(connection, pool);
  }

  /** Unregisters a previously registered test pool. */
  public static unregisterTestPool(connection: string): void {
    PgPoolCache.testPools.delete(connection);
  }

  private static openDefaultPool(this: void, connection: string): PgPoolHandle {
    const testPool = PgPoolCache.testPools.get(connection);
    if (testPool !== undefined) {
      return { pool: testPool, isOwned: false };
    }

    const pgPool = new Pool({
      connectionString: connection,
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
    });
    pgPool.on('error', () => {
      // Prevent idle client errors from becoming uncaught EventEmitter crashes.
    });
    return { pool: toPgPool(pgPool), isOwned: true };
  }

  private static async endOwnedPool({ pool, isOwned }: PgPoolHandle): Promise<void> {
    if (!isOwned) {
      return;
    }
    try {
      await pool.end();
    } catch {
      // Ending a pool is cleanup; never throw.
    }
  }

  /** Holds a pool from the moment it starts opening, so no two callers open the same one. */
  private readonly openingMap = new Map<string, Promise<Result<PgPoolHandle, string>>>();

  public constructor(
    private readonly openPool: PgPoolOpener = PgPoolCache.openDefaultPool,
  ) {}

  public async getOrCreatePool(connection: string): Promise<Result<PgPool, string>> {
    const validResult = validatePgConnectionString(connection);
    if (validResult.isErr()) {
      return err(validResult.error);
    }

    let opening = this.openingMap.get(connection);
    if (opening === undefined) {
      opening = this.openWithSchema(connection);
      this.openingMap.set(connection, opening);
    }

    const handleResult = await opening;
    if (handleResult.isErr() && this.openingMap.get(connection) === opening) {
      this.openingMap.delete(connection);
    }
    return handleResult.map(({ pool }) => pool);
  }

  private async openWithSchema(connection: string): Promise<Result<PgPoolHandle, string>> {
    let handle: PgPoolHandle;
    try {
      handle = this.openPool(connection);
    } catch (e: unknown) {
      return err(`PostgreSQL connection failed: ${errorMessage(e)}`);
    }

    const schemaResult = await ensurePgSchema(handle.pool);
    if (schemaResult.isErr()) {
      await PgPoolCache.endOwnedPool(handle);
      return err(schemaResult.error);
    }
    return ok(handle);
  }

  public async closeAll(): Promise<void> {
    const openingList = [...this.openingMap.values()];
    this.openingMap.clear();
    for (const opening of openingList) {
      const handleResult = await opening;
      if (handleResult.isOk()) {
        await PgPoolCache.endOwnedPool(handleResult.value);
      }
    }
  }
}

interface PreparedPut {
  readonly target: PgBoxTarget;
  readonly encoded: Buffer;
}

interface PreparedGet {
  readonly name: string;
  readonly target: PgBoxTarget;
}

interface PreparedBatch {
  readonly putList: readonly PreparedPut[];
  readonly getList: readonly PreparedGet[];
}

/**
 * What a box's locked row says, plus the effects of the batch so far. Only this
 * transaction can change the row, so it is read once and then kept up to date
 * by {@link planPut} and {@link planGet}.
 */
interface BoxState {
  readonly strategy: string;
  readonly fifoDepth: number;
}

interface BoxStateRow extends Record<string, unknown> {
  readonly workflow: string;
  readonly key: string;
  readonly strategy: string;
  readonly fifo_depth: number | string;
}

interface KvPayloadRow extends Record<string, unknown> {
  readonly kv_payload: Uint8Array | null;
}

interface FifoPayloadRow extends Record<string, unknown> {
  readonly payload: Uint8Array;
}

type BoxAddress = Pick<PgBoxTarget, 'workflow' | 'key'>;

function boxIdOf({ workflow, key }: BoxAddress): string {
  return `${workflow}\u0000${key}`;
}

/** Not `localeCompare`: its order follows the host's locale, and hosts must agree. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The distinct boxes of `targetList` by workflow, then key: the order every
 * transaction creates rows in. A box named twice keeps its first strategy.
 */
function sortedDistinctTargets(targetList: readonly PgBoxTarget[]): PgBoxTarget[] {
  const targetById = new Map<string, PgBoxTarget>();
  for (const target of targetList) {
    const id = boxIdOf(target);
    if (!targetById.has(id)) {
      targetById.set(id, target);
    }
  }
  return [...targetById.values()].sort(
    (a, b) => compareCodeUnits(a.workflow, b.workflow) || compareCodeUnits(a.key, b.key),
  );
}

/** The state a put leaves its box in, or why the box cannot take it. */
function planPut(
  { key, strategy }: PgBoxTarget,
  state: BoxState | undefined,
): Result<BoxState, string> {
  if (state !== undefined && state.strategy !== strategy.name) {
    return err(wrongPgStrategyMessage(key, strategy.name, state.strategy));
  }
  if (strategy.name === 'pg-kv') {
    return ok({ strategy: strategy.name, fifoDepth: 0 });
  }

  const fifoDepth = state?.fifoDepth ?? 0;
  return fifoDepth < strategy.queueSizeMax
    ? ok({ strategy: strategy.name, fifoDepth: fifoDepth + 1 })
    : err(`Queue is full '${strategy.name}'`);
}

/** The state a get leaves its box in, or why there is nothing to read. */
function planGet(
  { key, strategy }: PgBoxTarget,
  state: BoxState | undefined,
): Result<BoxState, string> {
  if (state === undefined) {
    return err(descriptorFor(strategy).emptyReadMessage);
  }
  if (state.strategy !== strategy.name) {
    return err(wrongPgStrategyMessage(key, strategy.name, state.strategy));
  }
  if (strategy.name === 'pg-kv') {
    return ok(state);
  }
  return state.fifoDepth > 0
    ? ok({ ...state, fifoDepth: state.fifoDepth - 1 })
    : err(descriptorFor(strategy).emptyReadMessage);
}

export class BoxStorePg implements BoxStore {
  private constructor(
    public readonly workspace: string,
    private readonly pool: PgPool,
  ) {}

  public static async create(
    workspace: string,
    connection: string,
    poolCache: PgPoolCache,
  ): Promise<Result<BoxStorePg, string>> {
    const poolResult = await poolCache.getOrCreatePool(connection);
    if (poolResult.isErr()) {
      return err(poolResult.error);
    }
    return ok(new BoxStorePg(workspace, poolResult.value));
  }

  public async get(boxLocation: BoxLocation): Promise<Result<unknown, string>> {
    const res = await this.transact({ gets: { value: boxLocation } });
    if (res.isErr()) {
      return err(res.error);
    }
    return ok(res.value['value']);
  }

  public async put(box: Box<unknown>): Promise<Result<void, string>> {
    const res = await this.transact({ puts: [box] });
    if (res.isErr()) {
      return err(res.error);
    }
    return ok();
  }

  /**
   * Checks and encodes the whole batch, takes every lock it needs, then applies
   * puts and gets in order against the state those locks protect.
   */
  public async transact(
    batch: BoxTransactionBatch,
  ): Promise<Result<Record<string, unknown>, string>> {
    const preparedResult = this.prepareBatch(batch);
    if (preparedResult.isErr()) {
      return err(preparedResult.error);
    }

    const { putList, getList } = preparedResult.value;
    if (putList.length === 0 && getList.length === 0 && batch.afterGets === undefined) {
      return ok({});
    }

    return runPgTransaction(this.pool, 'PostgreSQL transaction failed', async (client) => {
      const putTargetList = putList.map(({ target }) => target);
      const getTargetList = getList.map(({ target }) => target);

      await this.createMissingRows(client, sortedDistinctTargets(putTargetList));
      const stateById = await this.lockBoxes(
        client,
        sortedDistinctTargets([...putTargetList, ...getTargetList]),
      );

      const putResult = await this.applyPuts(client, putList, stateById);
      if (putResult.isErr()) {
        return err(putResult.error);
      }
      const getResult = await this.applyGets(client, getList, stateById);
      if (getResult.isErr()) {
        return err(getResult.error);
      }

      const afterGetsResult = await this.applyAfterGets(
        client,
        batch.afterGets,
        getResult.value,
        stateById,
      );
      if (afterGetsResult.isErr()) {
        return err(afterGetsResult.error);
      }

      const isMutation =
        putList.length > 0 ||
        afterGetsResult.value ||
        getTargetList.some(({ strategy }) => strategy.name === 'pg-fifo');
      if (isMutation) {
        await client.query(
          `SELECT pg_notify('rawbox_store', $1)`,
          [JSON.stringify({ workspace: this.workspace })],
        );
      }
      return ok(getResult.value);
    });
  }

  private async applyAfterGets(
    client: PgPoolClient,
    afterGets: BoxTransactionBatch['afterGets'],
    got: Readonly<Record<string, unknown>>,
    stateById: Map<string, BoxState>,
  ): Promise<Result<boolean, string>> {
    if (afterGets === undefined) {
      return ok(false);
    }
    const postPutListResult = this.preparePuts(afterGets(got));
    if (postPutListResult.isErr()) {
      return err(postPutListResult.error);
    }
    const postPutList = postPutListResult.value;
    if (postPutList.length === 0) {
      return ok(false);
    }
    const missingPostTargets = sortedDistinctTargets(
      postPutList
        .map(({ target }) => target)
        .filter((target) => !stateById.has(boxIdOf(target))),
    );
    if (missingPostTargets.length > 0) {
      await this.createMissingRows(client, missingPostTargets);
      const postStateById = await this.lockBoxes(client, missingPostTargets);
      for (const [id, state] of postStateById) {
        stateById.set(id, state);
      }
    }
    const postPutResult = await this.applyPuts(client, postPutList, stateById);
    return postPutResult.isErr() ? err(postPutResult.error) : ok(true);
  }

  /** Everything that can be refused without a round trip. */
  private prepareBatch(batch: BoxTransactionBatch): Result<PreparedBatch, string> {
    const putListResult = this.preparePuts(batch.puts ?? []);
    if (putListResult.isErr()) {
      return err(putListResult.error);
    }

    const getList: PreparedGet[] = [];
    for (const [name, location] of Object.entries(batch.gets ?? {})) {
      const targetResult = this.targetOf(location);
      if (targetResult.isErr()) {
        return err(targetResult.error);
      }
      getList.push({ name, target: targetResult.value });
    }

    return ok({ putList: putListResult.value, getList });
  }

  private preparePuts(puts: readonly Box<unknown>[]): Result<PreparedPut[], string> {
    const putList: PreparedPut[] = [];
    for (const { location, content } of puts) {
      const putResult = this.targetOf(location).andThen((target) =>
        checkValueSize(content, target.strategy.valueSizeMax, target.key)
          .andThen(() => encodePgValue(content))
          .map((encoded) => ({ target, encoded })),
      );
      if (putResult.isErr()) {
        return err(putResult.error);
      }
      putList.push(putResult.value);
    }
    return ok(putList);
  }

  private targetOf(location: BoxLocation): Result<PgBoxTarget, string> {
    const { workspace, workflow, key, strategy } = location;
    if (workspace !== this.workspace) {
      return err(
        `Workspace mismatch: store is for '${this.workspace}', box location specifies '${workspace}'`,
      );
    }
    return isPgStrategy(strategy)
      ? ok({ workflow, key, strategy })
      : err(unsupportedStrategyError(strategy.name));
  }

  /**
   * `FOR UPDATE` only locks rows that exist, so a key's first write would
   * otherwise race another transaction's first write. Every put target gets
   * its row up front (rolled back with the transaction if it aborts); a
   * concurrent insert of the same key waits here on the unique index.
   *
   * Runs before any `FOR UPDATE`: a transaction waiting here holds nothing but
   * rows it created itself, which no other transaction's `FOR UPDATE` can see.
   */
  private async createMissingRows(
    client: PgPoolClient,
    targetList: readonly PgBoxTarget[],
  ): Promise<void> {
    for (const { workflow, key, strategy } of targetList) {
      await client.query(
        `INSERT INTO rawbox_boxes (workspace, workflow, key, strategy, kv_payload, fifo_depth, updated_at)
         VALUES ($1, $2, $3, $4, NULL, 0, now())
         ON CONFLICT (workspace, workflow, key) DO NOTHING`,
        [this.workspace, workflow, key, strategy.name],
      );
    }
  }

  /**
   * Locks every box of the batch that has a row, and returns what each holds.
   *
   * A `FOR UPDATE` that waited returns the newest version of the rows it knew,
   * but not rows committed since it began. Boxes it did not find are therefore
   * looked up again until a later look finds nothing: that one began after every
   * other lock was held, so the batch cannot see half of another transaction.
   *
   * The first look takes its locks in one order for every transaction. Only a
   * row first created during that look is locked out of turn; should two
   * transactions then wait on each other, the server fails one of them.
   */
  private async lockBoxes(
    client: PgPoolClient,
    targetList: readonly PgBoxTarget[],
  ): Promise<Map<string, BoxState>> {
    const stateById = new Map<string, BoxState>();
    let missingList = targetList;
    let isFirstLook = true;

    while (missingList.length > 0) {
      const rowList = await this.lockRows(client, missingList);
      for (const row of rowList) {
        stateById.set(boxIdOf(row), {
          strategy: row.strategy,
          fifoDepth: Number(row.fifo_depth),
        });
      }
      if (rowList.length === 0 && !isFirstLook) {
        break;
      }
      missingList = missingList.filter((target) => !stateById.has(boxIdOf(target)));
      isFirstLook = false;
    }

    return stateById;
  }

  /** One statement, so the server takes the locks in its own `ORDER BY` order. */
  private async lockRows(
    client: PgPoolClient,
    targetList: readonly PgBoxTarget[],
  ): Promise<readonly BoxStateRow[]> {
    const result = await client.query<BoxStateRow>(
      `SELECT b.workflow, b.key, b.strategy, b.fifo_depth
       FROM rawbox_boxes AS b
       JOIN UNNEST($2::text[], $3::text[]) AS t(workflow, key)
         ON b.workspace = $1 AND b.workflow = t.workflow AND b.key = t.key
       ORDER BY b.workflow ASC, b.key ASC
       FOR UPDATE`,
      [
        this.workspace,
        targetList.map(({ workflow }) => workflow),
        targetList.map(({ key }) => key),
      ],
    );
    return result.rows;
  }

  private async applyPuts(
    client: PgPoolClient,
    putList: readonly PreparedPut[],
    stateById: Map<string, BoxState>,
  ): Promise<Result<void, string>> {
    for (const { target, encoded } of putList) {
      const id = boxIdOf(target);
      const planResult = planPut(target, stateById.get(id));
      if (planResult.isErr()) {
        return err(planResult.error);
      }

      if (target.strategy.name === 'pg-kv') {
        await this.writeCell(client, target, encoded);
      } else {
        await this.pushEntry(client, target, encoded);
      }
      stateById.set(id, planResult.value);
    }
    return ok();
  }

  private async applyGets(
    client: PgPoolClient,
    getList: readonly PreparedGet[],
    stateById: Map<string, BoxState>,
  ): Promise<Result<Record<string, unknown>, string>> {
    const contentByName: Record<string, unknown> = {};

    for (const { name, target } of getList) {
      const id = boxIdOf(target);
      const planResult = planGet(target, stateById.get(id));
      if (planResult.isErr()) {
        return err(planResult.error);
      }

      const payload =
        target.strategy.name === 'pg-kv'
          ? await this.readCell(client, target)
          : await this.popEntry(client, target);
      if (payload === undefined) {
        return err(descriptorFor(target.strategy).emptyReadMessage);
      }

      const contentResult = decodePgValue(payload);
      if (contentResult.isErr()) {
        return err(contentResult.error);
      }
      contentByName[name] = contentResult.value;
      stateById.set(id, planResult.value);
    }

    return ok(contentByName);
  }

  /** An upsert, because the row may have been deleted before it was locked. */
  private async writeCell(
    client: PgPoolClient,
    { workflow, key }: BoxAddress,
    encoded: Buffer,
  ): Promise<void> {
    await client.query(
      `INSERT INTO rawbox_boxes (workspace, workflow, key, strategy, kv_payload, fifo_depth, updated_at)
       VALUES ($1, $2, $3, 'pg-kv', $4, 0, now())
       ON CONFLICT (workspace, workflow, key)
       DO UPDATE SET
         kv_payload = EXCLUDED.kv_payload,
         updated_at = now()`,
      [this.workspace, workflow, key, encoded],
    );
  }

  private async readCell(
    client: PgPoolClient,
    { workflow, key }: BoxAddress,
  ): Promise<Uint8Array | undefined> {
    const result = await client.query<KvPayloadRow>(
      `SELECT kv_payload
       FROM rawbox_boxes
       WHERE workspace = $1 AND workflow = $2 AND key = $3`,
      [this.workspace, workflow, key],
    );
    return result.rows[0]?.kv_payload ?? undefined;
  }

  private async pushEntry(
    client: PgPoolClient,
    address: BoxAddress,
    encoded: Buffer,
  ): Promise<void> {
    await this.moveFifoDepth(client, address, '+ 1');
    await client.query(
      `INSERT INTO rawbox_fifo_items (workspace, workflow, key, payload)
       VALUES ($1, $2, $3, $4)`,
      [this.workspace, address.workflow, address.key, encoded],
    );
  }

  private async popEntry(
    client: PgPoolClient,
    address: BoxAddress,
  ): Promise<Uint8Array | undefined> {
    const result = await client.query<FifoPayloadRow>(
      `DELETE FROM rawbox_fifo_items
       WHERE workspace = $1 AND workflow = $2
         AND id = (
           SELECT id
           FROM rawbox_fifo_items
           WHERE workspace = $1 AND workflow = $2 AND key = $3
           ORDER BY id ASC
           LIMIT 1
         )
       RETURNING payload`,
      [this.workspace, address.workflow, address.key],
    );
    const popped = result.rows[0];
    if (popped === undefined) {
      return undefined;
    }

    await this.moveFifoDepth(client, address, '- 1');
    return popped.payload;
  }

  /** Relative to the row, so the counter never depends on a value read earlier. */
  private async moveFifoDepth(
    client: PgPoolClient,
    { workflow, key }: BoxAddress,
    step: '+ 1' | '- 1',
  ): Promise<void> {
    await client.query(
      `UPDATE rawbox_boxes
       SET fifo_depth = fifo_depth ${step},
           updated_at = now()
       WHERE workspace = $1 AND workflow = $2 AND key = $3`,
      [this.workspace, workflow, key],
    );
  }
}
