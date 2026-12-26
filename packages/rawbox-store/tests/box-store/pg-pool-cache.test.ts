import { createServer } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { BoxStorePg, PgPoolCache, type PgPool } from '../../src/box-store/box-store-pg.js';
import { createPgTestEnvironment, type PgTestHandle } from '../pg-test-support.js';

/** PGlite behind a TCP port, so `pg` itself can connect to it. One client at a time. */
async function servePglite() {
  const pglite = await PGlite.create();
  let socketCount = 0;
  const server = createServer((socket) => {
    socketCount += 1;
    let answered: Promise<unknown> = Promise.resolve();
    socket.on('data', (message) => {
      const bytes = typeof message === 'string' ? Buffer.from(message) : message;
      answered = answered.then(async () => {
        const reply = await pglite.execProtocolRaw(bytes);
        if (!socket.destroyed) {
          socket.write(reply);
        }
      });
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      socketCount -= 1;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }

  return {
    connection: `postgresql://postgres:postgres@127.0.0.1:${address.port}/postgres`,
    socketCount: () => socketCount,
    async close(): Promise<void> {
      await new Promise((resolve) => server.close(resolve));
      await pglite.close();
    },
  };
}

describe('PgPoolCache', () => {
  let pgEnv: PgTestHandle;

  beforeAll(async () => {
    pgEnv = await createPgTestEnvironment();
  });

  afterAll(async () => {
    await pgEnv.dispose();
  });

  /** The environment's pool, counting what the cache does with it. */
  function countingPool() {
    const count = { connect: 0, end: 0 };
    const pool: PgPool = {
      ...pgEnv.pool,
      connect: () => {
        count.connect += 1;
        return pgEnv.pool.connect();
      },
      end: async () => {
        count.end += 1;
      },
    };
    return { pool, count };
  }

  it('refuses a connection string that is not a PostgreSQL URL', async () => {
    const cache = new PgPoolCache();

    expect((await cache.getOrCreatePool('http://localhost:5432/db'))._unsafeUnwrapErr()).toBe(
      'Invalid PostgreSQL connection string: expected a "postgres://" or "postgresql://" URL, ' +
        'got "http://localhost:5432/db".',
    );
  });

  it('reports a server that does not answer, and tries again on the next call', async () => {
    const cache = new PgPoolCache();
    // Port 1 is reserved, so nothing listens on it.
    const unreachable = 'postgresql://user:secret@127.0.0.1:1/db';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await cache.getOrCreatePool(unreachable))._unsafeUnwrapErr()).toBe(
        'PostgreSQL connection failed: connect ECONNREFUSED 127.0.0.1:1',
      );
    }
    await cache.closeAll();
  });

  it('runs a store over a real connection, and closes it', async () => {
    const server = await servePglite();
    try {
      const cache = new PgPoolCache();
      const store = (await BoxStorePg.create('ws', server.connection, cache))._unsafeUnwrap();
      const queue = {
        workspace: 'ws',
        workflow: 'wf',
        key: 'queue',
        strategy: { name: 'pg-fifo', backend: 'primary', queueSizeMax: 2, valueSizeMax: 64 },
      } as const;

      const written = await store.transact({
        puts: [
          { location: queue, content: { n: 1 } },
          { location: queue, content: { n: 2 } },
        ],
        gets: { head: queue },
      });
      expect(written._unsafeUnwrap()).toEqual({ head: { n: 1 } });

      const pool = (await cache.getOrCreatePool(server.connection))._unsafeUnwrap();
      const depth = await pool.query('SELECT fifo_depth FROM rawbox_boxes WHERE key = $1', [
        'queue',
      ]);
      expect(depth).toMatchObject({ rows: [{ fifo_depth: 1 }], rowCount: 1 });
      expect(server.socketCount()).toBe(1);

      await cache.closeAll();
      await vi.waitFor(() => expect(server.socketCount()).toBe(0));
    } finally {
      await server.close();
    }
  });

  it('serves a registered test pool, sets its schema up once, and never ends it', async () => {
    const connection = 'postgresql://registered/db';
    const { pool, count } = countingPool();
    PgPoolCache.registerTestPool(connection, pool);

    try {
      const cache = new PgPoolCache();
      expect((await cache.getOrCreatePool(connection))._unsafeUnwrap()).toBe(pool);
      expect((await cache.getOrCreatePool(connection))._unsafeUnwrap()).toBe(pool);
      expect(count).toEqual({ connect: 1, end: 0 });

      const tables = await pool.query<{ name: string | null }>(
        `SELECT to_regclass('rawbox_boxes')::text AS name
         UNION ALL SELECT to_regclass('rawbox_fifo_items')::text`,
      );
      expect(tables.rows).toEqual([{ name: 'rawbox_boxes' }, { name: 'rawbox_fifo_items' }]);

      await cache.closeAll();
      expect(count).toEqual({ connect: 1, end: 0 });
    } finally {
      PgPoolCache.unregisterTestPool(connection);
    }
  });

  it('asks an injected opener once per connection, and ends only the pools it gave away', async () => {
    const owned = countingPool();
    const borrowed = countingPool();
    const openedList: string[] = [];
    const cache = new PgPoolCache((connection) => {
      openedList.push(connection);
      return connection.endsWith('/owned')
        ? { pool: owned.pool, isOwned: true }
        : { pool: borrowed.pool, isOwned: false };
    });

    for (const connection of ['postgres://db/owned', 'postgres://db/lent', 'postgres://db/owned']) {
      const expected = connection.endsWith('/owned') ? owned.pool : borrowed.pool;
      expect((await cache.getOrCreatePool(connection))._unsafeUnwrap()).toBe(expected);
    }
    expect(openedList).toEqual(['postgres://db/owned', 'postgres://db/lent']);

    await cache.closeAll();
    await cache.closeAll();
    expect(owned.count).toEqual({ connect: 1, end: 1 });
    expect(borrowed.count).toEqual({ connect: 1, end: 0 });

    // A closed cache opens again rather than serve a pool that has ended.
    expect((await cache.getOrCreatePool('postgres://db/owned'))._unsafeUnwrap()).toBe(owned.pool);
    expect(openedList).toHaveLength(3);
  });

  it('opens one pool for two callers that ask at the same time', async () => {
    const { pool, count } = countingPool();
    let openCount = 0;
    const cache = new PgPoolCache(() => {
      openCount += 1;
      return { pool, isOwned: true };
    });

    const resultList = await Promise.all([
      cache.getOrCreatePool('postgres://db/shared'),
      cache.getOrCreatePool('postgres://db/shared'),
    ]);

    expect(resultList.map((result) => result._unsafeUnwrap() === pool)).toEqual([true, true]);
    expect(openCount).toBe(1);
    await cache.closeAll();
    expect(count).toEqual({ connect: 1, end: 1 });
  });

  it('ends a pool that was still opening when the cache closed', async () => {
    const { pool, count } = countingPool();
    const cache = new PgPoolCache(() => ({ pool, isOwned: true }));

    const opening = cache.getOrCreatePool('postgres://db/slow');
    await cache.closeAll();
    expect((await opening).isOk()).toBe(true);
    expect(count.end).toBe(1);
  });

  it('reports an opener that throws', async () => {
    const cache = new PgPoolCache(() => {
      throw new Error('no such backend');
    });

    expect((await cache.getOrCreatePool('postgres://db/none'))._unsafeUnwrapErr()).toBe(
      'PostgreSQL connection failed: no such backend',
    );
    await cache.closeAll();
  });

  it('does not let a pool that fails to end stop the others', async () => {
    const failing = countingPool();
    const other = countingPool();
    const cache = new PgPoolCache((connection) => ({
      isOwned: true,
      pool: connection.endsWith('/failing')
        ? { ...failing.pool, end: () => Promise.reject(new Error('already ended')) }
        : other.pool,
    }));
    (await cache.getOrCreatePool('postgres://db/failing'))._unsafeUnwrap();
    (await cache.getOrCreatePool('postgres://db/other'))._unsafeUnwrap();

    await cache.closeAll();
    expect(other.count.end).toBe(1);
  });

  it('rolls a failed schema setup back, ends the pool, and caches nothing', async () => {
    const textList: string[] = [];
    let releaseCount = 0;
    const { pool, count } = countingPool();
    let mayCreate = false;
    const cache = new PgPoolCache(() => ({
      isOwned: true,
      pool: {
        ...pool,
        connect: async () =>
          mayCreate
            ? pool.connect()
            : {
                query: async (text) => {
                  textList.push(text.trim());
                  if (text.includes('CREATE TABLE')) {
                    throw new Error('permission denied for schema public');
                  }
                  return { rows: [], rowCount: 0 };
                },
                release: () => {
                  releaseCount += 1;
                },
              },
      },
    }));

    expect((await cache.getOrCreatePool('postgres://db/no-ddl'))._unsafeUnwrapErr()).toBe(
      'PostgreSQL schema initialization failed: permission denied for schema public',
    );
    expect(textList.at(0)).toBe('BEGIN');
    expect(textList.at(-1)).toBe('ROLLBACK');
    expect(releaseCount).toBe(1);
    expect(count).toEqual({ connect: 0, end: 1 });

    mayCreate = true;
    expect((await cache.getOrCreatePool('postgres://db/no-ddl')).isOk()).toBe(true);
    expect(count).toEqual({ connect: 1, end: 1 });
  });
});
