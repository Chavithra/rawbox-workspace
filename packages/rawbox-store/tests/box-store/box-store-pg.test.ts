import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

import { type BoxLocation, type BoxStrategy } from '../../src/index.js';
import {
  BoxStorePg,
  PgPoolCache,
  encodePgValue,
  type PgPool,
  type PgPoolClient,
  type PgQueryResult,
} from '../../src/box-store/box-store-pg.js';
import { createPgTestEnvironment, type PgTestHandle } from '../pg-test-support.js';

// What BoxStorePg does beyond the BoxStore contract, which
// `box-store-contract.test.ts` covers for every store.

const KV_STRATEGY: BoxStrategy = {
  name: 'pg-kv',
  backend: 'primary',
  valueSizeMax: 1024,
};

const FIFO_STRATEGY: BoxStrategy = {
  name: 'pg-fifo',
  backend: 'primary',
  queueSizeMax: 3,
  valueSizeMax: 1024,
};

function loc(
  workspace: string,
  workflow: string,
  key: string,
  strategy: BoxStrategy,
): BoxLocation {
  return { workspace, workflow, key, strategy };
}

interface StatementHooks {
  /** Runs before each statement, on the same connection. Throwing fails the statement. */
  before?(text: string, client: PgPoolClient): Promise<void>;
}

/**
 * A pool that records the statements sent through its clients, and how many
 * clients came back. Recording and hooks apply from `start()` on.
 */
function recordingPool(pool: PgPool, hooks: StatementHooks = {}) {
  const statementList: { readonly text: string; readonly values: readonly unknown[] }[] = [];
  let releaseCount = 0;
  let started = false;

  const recording: PgPool = {
    query: (text, values) => pool.query(text, values),
    end: () => pool.end(),
    async connect(): Promise<PgPoolClient> {
      const client = await pool.connect();
      return {
        async query<TRow extends Record<string, unknown>>(
          text: string,
          values?: readonly unknown[],
        ): Promise<PgQueryResult<TRow>> {
          if (started) {
            const oneLine = text.replace(/\s+/g, ' ').trim();
            statementList.push({ text: oneLine, values: values ?? [] });
            await hooks.before?.(oneLine, client);
          }
          return client.query<TRow>(text, values);
        },
        release(): void {
          releaseCount += started ? 1 : 0;
          client.release();
        },
      };
    },
  };

  return {
    pool: recording,
    start(): void {
      started = true;
    },
    statementList,
    releaseCount: () => releaseCount,
    /** Positions of the statements matching `pattern`. */
    indexList: (pattern: RegExp) =>
      statementList.flatMap(({ text }, index) => (pattern.test(text) ? [index] : [])),
  };
}

describe('BoxStorePg', () => {
  const WORKSPACE_PREFIX = 'pg_store_test_';
  const WORKSPACE = `${WORKSPACE_PREFIX}${Date.now()}`;
  const WORKFLOW = 'wf_main';

  let pgEnv: PgTestHandle;
  let poolCache: PgPoolCache;
  let store: BoxStorePg;

  beforeAll(async () => {
    pgEnv = await createPgTestEnvironment();
    poolCache = pgEnv.createPoolCache();
    store = (
      await BoxStorePg.create(WORKSPACE, pgEnv.connection, poolCache)
    )._unsafeUnwrap();
  });

  beforeEach(async () => {
    await pgEnv.cleanupWorkspace(WORKSPACE_PREFIX);
  });

  afterAll(async () => {
    await pgEnv.cleanupWorkspace(WORKSPACE_PREFIX);
    await poolCache.closeAll();
    await pgEnv.dispose();
  });

  /** A store over `pool`, with the schema statements already behind it. */
  async function openStoreOver(pool: PgPool): Promise<BoxStorePg> {
    const cache = new PgPoolCache(() => ({ pool, isOwned: false }));
    return (await BoxStorePg.create(WORKSPACE, pgEnv.connection, cache))._unsafeUnwrap();
  }

  async function openRecordingStore(hooks: StatementHooks = {}) {
    const recorder = recordingPool(pgEnv.pool, hooks);
    const recordingStore = await openStoreOver(recorder.pool);
    recorder.start();
    return { ...recorder, store: recordingStore };
  }

  it('refuses a location in another workspace', async () => {
    const elsewhere = loc('other-ws', WORKFLOW, 'k', KV_STRATEGY);
    const message =
      `Workspace mismatch: store is for '${WORKSPACE}', box location specifies 'other-ws'`;

    expect((await store.put({ location: elsewhere, content: 123 }))._unsafeUnwrapErr()).toBe(
      message,
    );
    expect((await store.get(elsewhere))._unsafeUnwrapErr()).toBe(message);
  });

  it('keeps the fifo_depth counter equal to the item row count', async () => {
    const qLoc = loc(WORKSPACE, WORKFLOW, 'depth', FIFO_STRATEGY);
    const missingLoc = loc(WORKSPACE, WORKFLOW, 'depth_missing', KV_STRATEGY);
    const keyParams = [WORKSPACE, WORKFLOW, 'depth'];

    const depthPair = async (): Promise<[number, number]> => {
      const counter = await pgEnv.pool.query<{ fifo_depth: number | string }>(
        `SELECT fifo_depth FROM rawbox_boxes WHERE workspace = $1 AND workflow = $2 AND key = $3`,
        keyParams,
      );
      const items = await pgEnv.pool.query<{ item_count: number | string }>(
        `SELECT COUNT(*) AS item_count FROM rawbox_fifo_items
          WHERE workspace = $1 AND workflow = $2 AND key = $3`,
        keyParams,
      );
      return [Number(counter.rows[0]?.fifo_depth ?? 0), Number(items.rows[0]!.item_count)];
    };

    await store.put({ location: qLoc, content: 'a' });
    await store.put({ location: qLoc, content: 'b' });
    expect(await depthPair()).toEqual([2, 2]);

    await store.get(qLoc);
    expect(await depthPair()).toEqual([1, 1]);

    await store.put({ location: qLoc, content: 'c' });
    await store.put({ location: qLoc, content: 'd' });
    expect((await store.put({ location: qLoc, content: 'overflow' }))._unsafeUnwrapErr()).toBe(
      "Queue is full 'pg-fifo'",
    );
    expect(await depthPair()).toEqual([3, 3]);

    const rolledBack = await store.transact({
      puts: [],
      gets: { popped: qLoc, missing: missingLoc },
    });
    expect(rolledBack._unsafeUnwrapErr()).toBe('Value not found');
    expect(await depthPair()).toEqual([3, 3]);

    await store.get(qLoc);
    await store.get(qLoc);
    await store.get(qLoc);
    expect((await store.get(qLoc))._unsafeUnwrapErr()).toBe('Queue empty');
    expect(await depthPair()).toEqual([0, 0]);
  });

  // PGlite runs one connection at a time, so only a real server can interleave
  // two transactions' first writes to the same key.
  it.skipIf(!process.env['PG_URL'])(
    'counts every item when concurrent first puts race on a new pg-fifo key',
    async () => {
      const wide: BoxStrategy = { ...FIFO_STRATEGY, queueSizeMax: 16 };
      const qLoc = loc(WORKSPACE, WORKFLOW, 'raced', wide);

      const putList = await Promise.all(
        Array.from({ length: 8 }, (_, index) => store.put({ location: qLoc, content: index })),
      );
      expect(putList.every((result) => result.isOk())).toBe(true);

      const popped: unknown[] = [];
      for (let index = 0; index < 8; index += 1) {
        popped.push((await store.get(qLoc))._unsafeUnwrap());
      }
      expect([...popped].sort()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect((await store.get(qLoc))._unsafeUnwrapErr()).toBe('Queue empty');
    },
  );

  it('rolls back when a batch mixes puts into a wrong-strategy key', async () => {
    const cleanKv = loc(WORKSPACE, WORKFLOW, 'clean_kv', KV_STRATEGY);
    const existingFifo = loc(WORKSPACE, WORKFLOW, 'existing_fifo', FIFO_STRATEGY);
    const conflictingKv = loc(WORKSPACE, WORKFLOW, 'existing_fifo', KV_STRATEGY);

    expect((await store.put({ location: existingFifo, content: 'keep' })).isOk()).toBe(true);

    const txRes = await store.transact({
      puts: [
        { location: cleanKv, content: 'rolled-back' },
        { location: conflictingKv, content: 'clobber' },
      ],
    });

    expect(txRes._unsafeUnwrapErr()).toContain(
      `Key 'existing_fifo' declares strategy 'pg-kv'`,
    );
    expect((await store.get(cleanKv))._unsafeUnwrapErr()).toBe('Value not found');
    expect((await store.get(existingFifo))._unsafeUnwrap()).toBe('keep');
  });

  it.each([
    { held: KV_STRATEGY, declared: FIFO_STRATEGY },
    { held: FIFO_STRATEGY, declared: KV_STRATEGY },
  ])(
    'refuses $declared.name on a key that holds $held.name, and leaves its data alone',
    async ({ held, declared }) => {
      const heldLocation = loc(WORKSPACE, WORKFLOW, 'shared_name', held);
      const declaredLocation = loc(WORKSPACE, WORKFLOW, 'shared_name', declared);
      const message =
        `Key 'shared_name' declares strategy '${declared.name}', which requires PostgreSQL box ` +
        `strategy '${declared.name}' — but PostgreSQL reports it currently holds ` +
        `'${held.name}'. Either restore this key's strategy to '${held.name}', or delete ` +
        `the row from 'rawbox_boxes' to discard the old data and let this run start fresh.`;
      expect((await store.put({ location: heldLocation, content: 'kept' })).isOk()).toBe(true);

      expect(
        (await store.put({ location: declaredLocation, content: 'clobber' }))._unsafeUnwrapErr(),
      ).toBe(message);
      expect((await store.get(declaredLocation))._unsafeUnwrapErr()).toBe(message);
      expect((await store.get(heldLocation))._unsafeUnwrap()).toBe('kept');
    },
  );

  describe('the statements of one transaction', () => {
    it('creates every put row in key order before it locks, whatever the batch order', async () => {
      const recorder = await openRecordingStore();
      const result = await recorder.store.transact({
        puts: [
          { location: loc(WORKSPACE, 'wf_b', 'a', KV_STRATEGY), content: 1 },
          { location: loc(WORKSPACE, 'wf_a', 'z', FIFO_STRATEGY), content: 2 },
          { location: loc(WORKSPACE, 'wf_a', 'c', KV_STRATEGY), content: 3 },
          { location: loc(WORKSPACE, 'wf_a', 'z', FIFO_STRATEGY), content: 4 },
        ],
        gets: {
          queued: loc(WORKSPACE, 'wf_a', 'z', FIFO_STRATEGY),
          cell: loc(WORKSPACE, 'wf_b', 'a', KV_STRATEGY),
        },
      });
      expect(result._unsafeUnwrap()).toEqual({ queued: 2, cell: 1 });

      const createList = recorder.indexList(/ON CONFLICT \(workspace, workflow, key\) DO NOTHING$/);
      expect(createList.map((index) => recorder.statementList[index]?.values)).toEqual([
        [WORKSPACE, 'wf_a', 'c', 'pg-kv'],
        [WORKSPACE, 'wf_a', 'z', 'pg-fifo'],
        [WORKSPACE, 'wf_b', 'a', 'pg-kv'],
      ]);

      // BEGIN, the three creates, then the lock on the whole batch at once.
      expect(recorder.statementList[0]?.text).toBe('BEGIN');
      expect(createList).toEqual([1, 2, 3]);
      const lock = recorder.statementList[4];
      expect(lock?.text).toMatch(/ORDER BY b\.workflow ASC, b\.key ASC FOR UPDATE$/);
      expect(lock?.values).toEqual([WORKSPACE, ['wf_a', 'wf_a', 'wf_b'], ['c', 'z', 'a']]);
      expect(recorder.indexList(/FOR UPDATE/)).toEqual([4]);
      expect(recorder.statementList.at(-1)?.text).toBe('COMMIT');
    });

    it('creates rows in an order that does not depend on the locale of the host', async () => {
      const recorder = await openRecordingStore();
      const keyList = ['b', 'a', 'B', '\u00e4', 'z'];
      const result = await recorder.store.transact({
        puts: keyList.map((key) => ({ location: loc(WORKSPACE, WORKFLOW, key, KV_STRATEGY), content: 1 })),
      });
      expect(result.isOk()).toBe(true);

      const createList = recorder.indexList(/ON CONFLICT \(workspace, workflow, key\) DO NOTHING$/);
      expect(createList.map((index) => recorder.statementList[index]?.values?.[2])).toEqual([
        'B', 'a', 'b', 'z', '\u00e4',
      ]);
    });

    it('locks a key it only reads, without creating its row', async () => {
      const recorder = await openRecordingStore();
      const missing = loc(WORKSPACE, WORKFLOW, 'never_written', KV_STRATEGY);

      expect((await recorder.store.get(missing))._unsafeUnwrapErr()).toBe('Value not found');
      expect(recorder.indexList(/^INSERT/)).toEqual([]);
      expect(recorder.statementList[1]?.values).toEqual([WORKSPACE, [WORKFLOW], ['never_written']]);

      const rows = await pgEnv.pool.query(
        `SELECT key FROM rawbox_boxes WHERE workspace = $1`,
        [WORKSPACE],
      );
      expect(rows.rows).toEqual([]);
    });

    it('moves fifo_depth relative to the row, never to a value it read', async () => {
      const recorder = await openRecordingStore();
      const queue = loc(WORKSPACE, WORKFLOW, 'relative', FIFO_STRATEGY);
      await recorder.store.put({ location: queue, content: 1 });
      await recorder.store.get(queue);

      const updateList = recorder.indexList(/^UPDATE/);
      expect(updateList.map((index) => recorder.statementList[index])).toEqual([
        {
          text:
            'UPDATE rawbox_boxes SET fifo_depth = fifo_depth + 1, updated_at = now() ' +
            'WHERE workspace = $1 AND workflow = $2 AND key = $3',
          values: [WORKSPACE, WORKFLOW, 'relative'],
        },
        {
          text:
            'UPDATE rawbox_boxes SET fifo_depth = fifo_depth - 1, updated_at = now() ' +
            'WHERE workspace = $1 AND workflow = $2 AND key = $3',
          values: [WORKSPACE, WORKFLOW, 'relative'],
        },
      ]);
    });

    it('notifies once per mutating batch, and not for a batch that only reads cells', async () => {
      const recorder = await openRecordingStore();
      const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);
      const queue = loc(WORKSPACE, WORKFLOW, 'queue', FIFO_STRATEGY);
      const notifyCount = () => recorder.indexList(/pg_notify\('rawbox_store', \$1\)/).length;

      await recorder.store.transact({
        puts: [
          { location: cell, content: 1 },
          { location: queue, content: 2 },
        ],
      });
      expect(notifyCount()).toBe(1);
      expect(recorder.statementList.at(-2)?.values).toEqual([
        JSON.stringify({ workspace: WORKSPACE }),
      ]);

      await recorder.store.get(cell);
      expect(notifyCount()).toBe(1);

      await recorder.store.get(queue);
      expect(notifyCount()).toBe(2);
    });

    it('sends nothing for a batch that fails its checks', async () => {
      const recorder = await openRecordingStore();
      const tiny: BoxStrategy = { ...KV_STRATEGY, valueSizeMax: 1 };

      const result = await recorder.store.transact({
        puts: [
          { location: loc(WORKSPACE, WORKFLOW, 'fine', KV_STRATEGY), content: 1 },
          { location: loc(WORKSPACE, WORKFLOW, 'tiny', tiny), content: 'too large' },
        ],
      });

      expect(result._unsafeUnwrapErr()).toContain(`Value for key 'tiny' exceeds valueSizeMax`);
      expect(recorder.statementList).toEqual([]);
      expect(recorder.releaseCount()).toBe(0);
    });
  });

  // A lock that waits returns the newest version of the rows it knew, but not
  // rows that were created meanwhile. A batch must not see one half of another
  // transaction's work: here the new queue, after the cell.
  it('sees a row another transaction created while this one waited for its locks', async () => {
    const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);
    const queue = loc(WORKSPACE, WORKFLOW, 'new_queue', FIFO_STRATEGY);
    await store.put({ location: cell, content: 'written with the queue' });

    let statementCount = 0;
    const recorder = await openRecordingStore({
      before: async (_text, client) => {
        statementCount += 1;
        // After BEGIN and the first lock.
        if (statementCount === 3) {
          await client.query(
            `INSERT INTO rawbox_boxes (workspace, workflow, key, strategy, fifo_depth)
             VALUES ($1, $2, $3, 'pg-fifo', 1)`,
            [WORKSPACE, WORKFLOW, 'new_queue'],
          );
          await client.query(
            `INSERT INTO rawbox_fifo_items (workspace, workflow, key, payload)
             VALUES ($1, $2, $3, $4)`,
            [WORKSPACE, WORKFLOW, 'new_queue', encodePgValue('entry')._unsafeUnwrap()],
          );
        }
      },
    });

    const result = await recorder.store.transact({ gets: { cell, queue } });
    expect(result._unsafeUnwrap()).toEqual({ cell: 'written with the queue', queue: 'entry' });
    // Only what was missing is looked up again.
    expect(
      recorder.indexList(/FOR UPDATE/).map((index) => recorder.statementList[index]?.values),
    ).toEqual([
      [WORKSPACE, [WORKFLOW, WORKFLOW], ['cell', 'new_queue']],
      [WORKSPACE, [WORKFLOW], ['new_queue']],
    ]);
  });

  describe('failures inside a transaction', () => {
    it('rolls back and releases the client when a statement fails', async () => {
      const recorder = await openRecordingStore({
        before: async (text) => {
          if (text.startsWith('INSERT INTO rawbox_fifo_items')) {
            throw new Error('connection reset');
          }
        },
      });
      const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);
      const queue = loc(WORKSPACE, WORKFLOW, 'queue', FIFO_STRATEGY);

      const result = await recorder.store.transact({
        puts: [
          { location: cell, content: 1 },
          { location: queue, content: 2 },
        ],
      });

      expect(result._unsafeUnwrapErr()).toBe('PostgreSQL transaction failed: connection reset');
      expect(recorder.statementList.at(-1)?.text).toBe('ROLLBACK');
      expect(recorder.releaseCount()).toBe(1);
      expect((await store.get(cell))._unsafeUnwrapErr()).toBe('Value not found');
      expect((await store.get(queue))._unsafeUnwrapErr()).toBe('Queue empty');
    });

    it('reports the first failure, not the rollback that failed after it', async () => {
      let rollbackFails = true;
      const recorder = await openRecordingStore({
        before: async (text, client) => {
          if (text === 'ROLLBACK' && rollbackFails) {
            await client.query('ROLLBACK');
            throw new Error('connection lost');
          }
        },
      });
      const missing = loc(WORKSPACE, WORKFLOW, 'missing', KV_STRATEGY);

      expect((await recorder.store.get(missing))._unsafeUnwrapErr()).toBe('Value not found');
      expect(recorder.releaseCount()).toBe(1);
      rollbackFails = false;
      expect((await recorder.store.put({ location: missing, content: 1 })).isOk()).toBe(true);
    });

    it('reports a commit that failed as a failed transaction', async () => {
      const recorder = await openRecordingStore({
        before: async (text) => {
          if (text === 'COMMIT') {
            throw new Error('disk full');
          }
        },
      });
      const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);

      expect(
        (await recorder.store.put({ location: cell, content: 1 }))._unsafeUnwrapErr(),
      ).toBe('PostgreSQL transaction failed: disk full');
      expect((await store.get(cell))._unsafeUnwrapErr()).toBe('Value not found');
    });

    it('reports a pool that cannot connect', async () => {
      let reachable = true;
      const flakyStore = await openStoreOver({
        ...pgEnv.pool,
        connect: () =>
          reachable ? pgEnv.pool.connect() : Promise.reject(new Error('too many clients')),
      });
      reachable = false;

      expect(
        (await flakyStore.get(loc(WORKSPACE, WORKFLOW, 'k', KV_STRATEGY)))._unsafeUnwrapErr(),
      ).toBe('PostgreSQL connection failed: too many clients');
    });

    it('writes a cell whose row was deleted before the lock, and refuses a queue entry', async () => {
      const recorder = await openRecordingStore({
        before: async (text, client) => {
          if (text.startsWith('SELECT b.workflow')) {
            await client.query(`DELETE FROM rawbox_boxes WHERE workspace = $1`, [WORKSPACE]);
          }
        },
      });
      const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);
      const queue = loc(WORKSPACE, WORKFLOW, 'queue', FIFO_STRATEGY);

      expect((await recorder.store.put({ location: cell, content: 'kept' })).isOk()).toBe(true);
      expect((await store.get(cell))._unsafeUnwrap()).toBe('kept');
      expect(
        (await recorder.store.put({ location: queue, content: 'entry' }))._unsafeUnwrapErr(),
      ).toMatch(/^PostgreSQL transaction failed: .*violates foreign key constraint/);
    });
  });

  describe('rows that do not hold what they should', () => {
    const CORRUPT = Buffer.from([0x91]); // a list of one element, cut off before it

    it('reports an undecodable cell', async () => {
      const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);
      await store.put({ location: cell, content: 1 });
      await pgEnv.pool.query(
        `UPDATE rawbox_boxes SET kv_payload = $2 WHERE workspace = $1`,
        [WORKSPACE, CORRUPT],
      );

      expect((await store.get(cell))._unsafeUnwrapErr()).toMatch(/^Failed to decode value: /);
    });

    it('reports an undecodable queue entry, and leaves it queued', async () => {
      const queue = loc(WORKSPACE, WORKFLOW, 'queue', FIFO_STRATEGY);
      await store.put({ location: queue, content: 1 });
      await pgEnv.pool.query(
        `UPDATE rawbox_fifo_items SET payload = $2 WHERE workspace = $1`,
        [WORKSPACE, CORRUPT],
      );

      const message = (await store.get(queue))._unsafeUnwrapErr();
      expect(message).toMatch(/^Failed to decode value: /);
      expect((await store.get(queue))._unsafeUnwrapErr()).toBe(message);
    });

    it('reads a cell row without a payload as an absent value', async () => {
      const cell = loc(WORKSPACE, WORKFLOW, 'cell', KV_STRATEGY);
      await store.put({ location: cell, content: 1 });
      await pgEnv.pool.query(
        `UPDATE rawbox_boxes SET kv_payload = NULL WHERE workspace = $1`,
        [WORKSPACE],
      );

      expect((await store.get(cell))._unsafeUnwrapErr()).toBe('Value not found');
    });

    it('reads a queue whose items are gone as empty, whatever its counter says', async () => {
      const queue = loc(WORKSPACE, WORKFLOW, 'queue', FIFO_STRATEGY);
      await store.put({ location: queue, content: 1 });
      await pgEnv.pool.query(`DELETE FROM rawbox_fifo_items WHERE workspace = $1`, [WORKSPACE]);

      expect((await store.get(queue))._unsafeUnwrapErr()).toBe('Queue empty');
    });

    it('counts the pops of one batch against the counter, not the items', async () => {
      const queue = loc(WORKSPACE, WORKFLOW, 'queue', FIFO_STRATEGY);
      await store.put({ location: queue, content: 1 });
      await store.put({ location: queue, content: 2 });
      await pgEnv.pool.query(
        `UPDATE rawbox_boxes SET fifo_depth = 1 WHERE workspace = $1`,
        [WORKSPACE],
      );

      const result = await store.transact({ gets: { first: queue, second: queue } });
      expect(result._unsafeUnwrapErr()).toBe('Queue empty');
    });
  });
});
