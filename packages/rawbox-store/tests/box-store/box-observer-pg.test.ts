import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';

import { measureValueSize, type BoxLocation, type BoxStrategy } from '../../src/index.js';
import { BoxStorePg, PgPoolCache } from '../../src/box-store/box-store-pg.js';
import { BoxObserverPg } from '../../src/box-store/box-observer-pg.js';
import { createPgTestEnvironment, type PgTestHandle } from '../pg-test-support.js';

const KV_STRATEGY: BoxStrategy = {
  name: 'pg-kv',
  backend: 'primary',
  valueSizeMax: 1024,
};

const FIFO_STRATEGY: BoxStrategy = {
  name: 'pg-fifo',
  backend: 'primary',
  queueSizeMax: 5,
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

describe('BoxObserverPg', () => {
  const WORKSPACE_PREFIX = 'pg_obs_test_';
  const WORKSPACE = `${WORKSPACE_PREFIX}${Date.now()}`;

  let pgEnv: PgTestHandle;
  let poolCache: PgPoolCache;
  let store: BoxStorePg;
  let observer: BoxObserverPg;

  beforeAll(async () => {
    pgEnv = await createPgTestEnvironment();
    poolCache = pgEnv.createPoolCache();
    store = (
      await BoxStorePg.create(WORKSPACE, pgEnv.connection, poolCache)
    )._unsafeUnwrap();
    observer = (
      await BoxObserverPg.create(WORKSPACE, pgEnv.connection, poolCache)
    )._unsafeUnwrap();
  });

  beforeEach(async () => {
    await pgEnv.cleanupWorkspace(WORKSPACE_PREFIX);
  });

  afterAll(async () => {
    await observer.close();
    await pgEnv.cleanupWorkspace(WORKSPACE_PREFIX);
    await poolCache.closeAll();
    await pgEnv.dispose();
  });

  async function fill(location: BoxLocation, contentList: readonly unknown[]): Promise<void> {
    for (const content of contentList) {
      (await store.put({ location, content }))._unsafeUnwrap();
    }
  }

  function sizeOf(content: unknown): number {
    return measureValueSize(content)._unsafeUnwrap();
  }

  it('enumerates workflows and keys with their sizes', async () => {
    await fill(loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY), [{ ok: true }]);
    await fill(loc(WORKSPACE, 'wf_b', 'queue', FIFO_STRATEGY), ['a longer entry', 'b']);
    await fill(loc(WORKSPACE, 'wf_b', 'a_cell', KV_STRATEGY), [1]);

    expect((await observer.listWorkflows())._unsafeUnwrap()).toEqual(['wf_a', 'wf_b']);
    expect((await observer.listKeys('wf_a'))._unsafeUnwrap()).toEqual([
      {
        key: 'cell',
        strategy: 'pg-kv',
        entryCount: 1,
        valueSizeBytes: sizeOf({ ok: true }),
        valueSizeMaxBytes: sizeOf({ ok: true }),
      },
    ]);
    expect((await observer.listKeys('wf_b'))._unsafeUnwrap()).toEqual([
      { key: 'a_cell', strategy: 'pg-kv', entryCount: 1, valueSizeBytes: 1, valueSizeMaxBytes: 1 },
      {
        key: 'queue',
        strategy: 'pg-fifo',
        entryCount: 2,
        valueSizeBytes: sizeOf('a longer entry') + sizeOf('b'),
        valueSizeMaxBytes: sizeOf('a longer entry'),
        queueDepth: 2,
      },
    ]);
    expect((await observer.listKeys('never_run'))._unsafeUnwrap()).toEqual([]);
  });

  it('lists a drained queue as a queue, and hides runner-internal keys', async () => {
    const queue = loc(WORKSPACE, 'wf_a', 'queue', FIFO_STRATEGY);
    await fill(queue, ['only']);
    (await store.get(queue))._unsafeUnwrap();
    await fill(loc(WORKSPACE, 'wf_a', 'rawbox:checkpoint:run-1', KV_STRATEGY), [{ step: 1 }]);

    expect((await observer.listKeys('wf_a'))._unsafeUnwrap()).toEqual([
      {
        key: 'queue',
        strategy: 'pg-fifo',
        entryCount: 0,
        valueSizeBytes: 0,
        valueSizeMaxBytes: 0,
        queueDepth: 0,
      },
    ]);
  });

  it('lists a cell without a payload as empty, and counts a queue by its items', async () => {
    await fill(loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY), [1]);
    await fill(loc(WORKSPACE, 'wf_a', 'queue', FIFO_STRATEGY), ['a', 'b']);
    await pgEnv.pool.query(
      `UPDATE rawbox_boxes SET kv_payload = NULL, fifo_depth = 5 WHERE workspace = $1`,
      [WORKSPACE],
    );

    expect((await observer.listKeys('wf_a'))._unsafeUnwrap()).toMatchObject([
      { key: 'cell', entryCount: 0, valueSizeBytes: 0, valueSizeMaxBytes: 0 },
      { key: 'queue', entryCount: 2, queueDepth: 2 },
    ]);
  });

  it('reads a queue as often as asked without consuming it', async () => {
    const queue = loc(WORKSPACE, 'wf_a', 'queue', FIFO_STRATEGY);
    await fill(queue, ['first', 'second']);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await observer.peek(queue))._unsafeUnwrap()).toBe('first');
      expect((await observer.peekAll(queue))._unsafeUnwrap()).toEqual(['first', 'second']);
      expect((await observer.depth(queue))._unsafeUnwrap()).toEqual({ used: 2, capacity: 5 });
    }

    expect((await store.get(queue))._unsafeUnwrap()).toBe('first');
    expect((await store.get(queue))._unsafeUnwrap()).toBe('second');
  });

  it('reads a cell through peek and, as a one-element list, through peekAll', async () => {
    const cell = loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY);
    await fill(cell, [{ ok: true }]);

    expect((await observer.peek(cell))._unsafeUnwrap()).toEqual({ ok: true });
    expect((await observer.peekAll(cell))._unsafeUnwrap()).toEqual([{ ok: true }]);
  });

  it('answers boxes that hold nothing with the empty-read message', async () => {
    const cell = loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY);
    const queue = loc(WORKSPACE, 'wf_a', 'queue', FIFO_STRATEGY);

    const expectEmpty = async (): Promise<void> => {
      expect((await observer.peek(cell))._unsafeUnwrapErr()).toBe('Value not found');
      expect((await observer.peekAll(cell))._unsafeUnwrapErr()).toBe('Value not found');
      expect((await observer.peek(queue))._unsafeUnwrapErr()).toBe('Queue empty');
      expect((await observer.peekAll(queue))._unsafeUnwrapErr()).toBe('Queue empty');
    };

    await expectEmpty();
    expect((await observer.depth(queue))._unsafeUnwrap()).toEqual({ used: 0, capacity: 5 });

    // Rows that exist but hold nothing read the same.
    await fill(cell, [1]);
    await fill(queue, [1]);
    await pgEnv.pool.query(`UPDATE rawbox_boxes SET kv_payload = NULL WHERE workspace = $1`, [
      WORKSPACE,
    ]);
    await pgEnv.pool.query(`DELETE FROM rawbox_fifo_items WHERE workspace = $1`, [WORKSPACE]);
    await expectEmpty();
  });

  it.each([
    { held: KV_STRATEGY, declared: FIFO_STRATEGY },
    { held: FIFO_STRATEGY, declared: KV_STRATEGY },
  ])('refuses to read $held.name data as $declared.name', async ({ held, declared }) => {
    await fill(loc(WORKSPACE, 'wf_a', 'shared', held), [42]);
    const location = loc(WORKSPACE, 'wf_a', 'shared', declared);
    const message = new RegExp(
      `^Key 'shared' declares strategy '${declared.name}'.* currently holds '${held.name}'`,
    );

    expect((await observer.peek(location))._unsafeUnwrapErr()).toMatch(message);
    expect((await observer.peekAll(location))._unsafeUnwrapErr()).toMatch(message);
    if (declared.name === 'pg-fifo') {
      expect((await observer.depth(location))._unsafeUnwrapErr()).toMatch(message);
    }
  });

  it('has no depth to report for a cell', async () => {
    expect(
      (await observer.depth(loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY)))._unsafeUnwrapErr(),
    ).toBe("Depth is not a property of strategy 'pg-kv'; key 'cell' has no depth to report");
  });

  it('reports one undecodable entry instead of the rest of the queue', async () => {
    const cell = loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY);
    const queue = loc(WORKSPACE, 'wf_a', 'queue', FIFO_STRATEGY);
    await fill(cell, [1]);
    await fill(queue, ['fine', 'broken']);
    const truncated = Buffer.from([0x91]); // a list of one element, cut off before it
    await pgEnv.pool.query(`UPDATE rawbox_boxes SET kv_payload = $2 WHERE workspace = $1`, [
      WORKSPACE,
      truncated,
    ]);
    await pgEnv.pool.query(
      `UPDATE rawbox_fifo_items SET payload = $2
       WHERE workspace = $1 AND id = (SELECT MAX(id) FROM rawbox_fifo_items)`,
      [WORKSPACE, truncated],
    );

    expect((await observer.peek(cell))._unsafeUnwrapErr()).toMatch(/^Failed to decode value: /);
    expect((await observer.peek(queue))._unsafeUnwrap()).toBe('fine');
    expect((await observer.peekAll(queue))._unsafeUnwrapErr()).toMatch(
      /^Failed to decode value: /,
    );
  });

  it('refuses another workspace and another backend by name', async () => {
    const elsewhere = loc('other-ws', 'wf_a', 'k', KV_STRATEGY);
    const onLmdb = loc(WORKSPACE, 'wf_a', 'k', { name: 'lmdb-kv', valueSizeMax: 1024 });

    for (const read of [
      (location: BoxLocation) => observer.peek(location),
      (location: BoxLocation) => observer.peekAll(location),
      (location: BoxLocation) => observer.depth(location),
    ]) {
      expect((await read(elsewhere))._unsafeUnwrapErr()).toBe(
        `Location addresses workspace 'other-ws' but this observer is open on '${WORKSPACE}'`,
      );
      expect((await read(onLmdb))._unsafeUnwrapErr()).toBe(
        `Unsupported strategy: 'lmdb-kv' — BoxObserverPg observes 'pg-kv' and 'pg-fifo' only. ` +
          `Open an observer for that backend instead, or declare a PostgreSQL strategy for this key.`,
      );
    }
  });

  it('names the operation when the server fails', async () => {
    let isUp = true;
    const flakyCache = new PgPoolCache(() => ({
      isOwned: false,
      pool: {
        ...pgEnv.pool,
        query: (text, values) =>
          isUp ? pgEnv.pool.query(text, values) : Promise.reject(new Error('server closed')),
      },
    }));
    const flaky = (
      await BoxObserverPg.create(WORKSPACE, pgEnv.connection, flakyCache)
    )._unsafeUnwrap();
    const cell = loc(WORKSPACE, 'wf_a', 'cell', KV_STRATEGY);
    const queue = loc(WORKSPACE, 'wf_a', 'queue', FIFO_STRATEGY);
    isUp = false;

    const messageList = [
      (await flaky.listWorkflows())._unsafeUnwrapErr(),
      (await flaky.listKeys('wf_a'))._unsafeUnwrapErr(),
      (await flaky.peek(cell))._unsafeUnwrapErr(),
      (await flaky.peekAll(cell))._unsafeUnwrapErr(),
      (await flaky.peek(queue))._unsafeUnwrapErr(),
      (await flaky.peekAll(queue))._unsafeUnwrapErr(),
      (await flaky.depth(queue))._unsafeUnwrapErr(),
    ];
    expect(messageList).toEqual([
      'PostgreSQL listWorkflows failed: server closed',
      'PostgreSQL listKeys failed: server closed',
      "PostgreSQL peek failed for key 'cell': server closed",
      "PostgreSQL peekAll failed for key 'cell': server closed",
      "PostgreSQL peek failed for key 'queue': server closed",
      "PostgreSQL peekAll failed for key 'queue': server closed",
      "PostgreSQL depth failed for key 'queue': server closed",
    ]);
  });

  it('cannot be created on a pool that cannot open', async () => {
    const result = await BoxObserverPg.create(WORKSPACE, 'http://localhost', new PgPoolCache());

    expect(result._unsafeUnwrapErr()).toContain('Invalid PostgreSQL connection string');
  });

  it('refuses every call after close(), which may be called twice', async () => {
    const closed = (
      await BoxObserverPg.create(WORKSPACE, pgEnv.connection, poolCache)
    )._unsafeUnwrap();
    await closed.close();
    await closed.close();

    const queue = loc(WORKSPACE, 'wf_a', 'k', FIFO_STRATEGY);
    const message = `Observer for workspace '${WORKSPACE}' is closed`;
    expect((await closed.listWorkflows())._unsafeUnwrapErr()).toBe(message);
    expect((await closed.listKeys('wf_a'))._unsafeUnwrapErr()).toBe(message);
    expect((await closed.peek(queue))._unsafeUnwrapErr()).toBe(message);
    expect((await closed.peekAll(queue))._unsafeUnwrapErr()).toBe(message);
    expect((await closed.depth(queue))._unsafeUnwrapErr()).toBe(message);
  });
});
