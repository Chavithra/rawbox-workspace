import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  RAWBOX_KEY_SIZE_MAX,
  measureValueSize,
  type BoxLocation,
  type BoxStore,
  type BoxStrategy,
} from '../../src/index.js';
import { BoxStoreLmdb } from '../../src/box-store/box-store-lmdb.js';
import { BoxStorePg } from '../../src/box-store/box-store-pg.js';
import { createPgTestEnvironment } from '../pg-test-support.js';

// ---------------------------------------------------------------------------
// What every BoxStore promises, run against each implementation.
//
// Where two stores differ on purpose, the difference is a field of
// `StoreContract`, so a test never has to know which store it is running on.
// ---------------------------------------------------------------------------

const VALUE_SIZE_MAX = 1024;

interface StoreFixture {
  readonly workspace: string;
  readonly store: BoxStore;
  close(): Promise<void>;
}

interface StoreContract {
  readonly name: string;
  open(): Promise<StoreFixture>;
  kv(valueSizeMax?: number): BoxStrategy;
  fifo(queueSizeMax: number, valueSizeMax?: number): BoxStrategy;
  /** Entries a queue declared with `queueSizeMax` holds before `put` refuses. */
  capacityOf(queueSizeMax: number): number;
  /** The smallest `queueSizeMax` the strategy's schema accepts. */
  readonly queueSizeMaxMin: number;
  /** A valid strategy that belongs to another backend. */
  readonly foreignStrategy: BoxStrategy;
  unsupportedStrategyMessage(strategyName: string): string;
  /** A key the backend itself cannot store, and how its refusal reads. */
  readonly unstorableKey: string;
  readonly unstorableKeyMessage: RegExp;
  /**
   * Whether every value in a batch is measured before the first one is written.
   * It decides which refusal a batch with two faults reports.
   */
  readonly measuresBatchFirst: boolean;
  /** What a `fifo` put answers on a key holding a cell; `undefined` when the two coexist. */
  fifoPutOnCellMessage(key: string): string | undefined;
}

const LMDB_CONTRACT: StoreContract = {
  name: 'BoxStoreLmdb',
  async open() {
    const workspace = 'contract-lmdb';
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-contract-'));
    const store = BoxStoreLmdb.create(workspace, pathToFileURL(rootDir))._unsafeUnwrap();

    return {
      workspace,
      store,
      async close() {
        await store.dbiCache.env.close();
        await fs.rm(rootDir, { recursive: true, force: true });
      },
    };
  },
  kv: (valueSizeMax = VALUE_SIZE_MAX) => ({ name: 'lmdb-kv', valueSizeMax }),
  fifo: (queueSizeMax, valueSizeMax = VALUE_SIZE_MAX) => ({
    name: 'lmdb-fifo',
    queueSizeMax,
    valueSizeMax,
  }),
  // The ring keeps one slot free.
  capacityOf: (queueSizeMax) => queueSizeMax - 1,
  queueSizeMaxMin: 2,
  foreignStrategy: { name: 'pg-kv', backend: 'primary', valueSizeMax: VALUE_SIZE_MAX },
  unsupportedStrategyMessage: (strategyName) =>
    `Unsupported strategy: '${strategyName}' — BoxStoreLmdb routes 'lmdb-kv' and ` +
    `'lmdb-fifo' only. Nothing was written and nothing fell back to LMDB: a strategy ` +
    `this store does not route is either stored by a different backend or is not a ` +
    `strategy at all, and neither one's data may land in this file. Open a store for ` +
    `that backend, or declare an LMDB strategy for this key.`,
  unstorableKey: 'k'.repeat(4000),
  unstorableKeyMessage: /exceeds LMDB's maximum key size: \d+ bytes, limit \d+$/,
  measuresBatchFirst: false,
  fifoPutOnCellMessage: () => undefined,
};

const PG_CONTRACT: StoreContract = {
  name: 'BoxStorePg',
  async open() {
    const workspacePrefix = 'contract_pg_';
    const workspace = `${workspacePrefix}${Date.now()}`;
    const pgEnv = await createPgTestEnvironment();
    const poolCache = pgEnv.createPoolCache();
    const store = (
      await BoxStorePg.create(workspace, pgEnv.connection, poolCache)
    )._unsafeUnwrap();

    return {
      workspace,
      store,
      async close() {
        await pgEnv.cleanupWorkspace(workspacePrefix);
        await poolCache.closeAll();
        await pgEnv.dispose();
      },
    };
  },
  kv: (valueSizeMax = VALUE_SIZE_MAX) => ({ name: 'pg-kv', backend: 'primary', valueSizeMax }),
  fifo: (queueSizeMax, valueSizeMax = VALUE_SIZE_MAX) => ({
    name: 'pg-fifo',
    backend: 'primary',
    queueSizeMax,
    valueSizeMax,
  }),
  capacityOf: (queueSizeMax) => queueSizeMax,
  queueSizeMaxMin: 1,
  foreignStrategy: { name: 'lmdb-kv', valueSizeMax: VALUE_SIZE_MAX },
  unsupportedStrategyMessage: (strategyName) =>
    `Unsupported strategy: '${strategyName}' — BoxStorePg routes 'pg-kv' and 'pg-fifo' only. ` +
    `Open a store for that backend, or declare a PostgreSQL strategy for this key.`,
  // Past a btree index row, and varied so the index cannot compress it back under.
  unstorableKey: Array.from({ length: 4000 }, (_, index) =>
    String.fromCodePoint(0x4e00 + ((index * 7919) % 20_000)),
  ).join(''),
  unstorableKeyMessage: /^PostgreSQL transaction failed: index row /,
  measuresBatchFirst: true,
  fifoPutOnCellMessage: (key) =>
    `Key '${key}' declares strategy 'pg-fifo', which requires PostgreSQL box ` +
    `strategy 'pg-fifo' — but PostgreSQL reports it currently holds ` +
    `'pg-kv'. Either restore this key's strategy to 'pg-kv', or delete ` +
    `the row from 'rawbox_boxes' to discard the old data and let this run start fresh.`,
};

describe.each([LMDB_CONTRACT, PG_CONTRACT])('BoxStore contract: $name', (contract) => {
  const WORKFLOW = 'wf_main';
  const OTHER_WORKFLOW = 'wf_other';

  let fixture: StoreFixture;
  let store: BoxStore;
  let testIndex = 0;

  beforeAll(async () => {
    fixture = await contract.open();
    store = fixture.store;
  });

  beforeEach(() => {
    testIndex += 1;
  });

  afterAll(async () => {
    await fixture.close();
  });

  /** A location whose key no other test uses. */
  function at(name: string, strategy: BoxStrategy, workflow = WORKFLOW): BoxLocation {
    return { workspace: fixture.workspace, workflow, key: `${name}_${testIndex}`, strategy };
  }

  async function putAll(location: BoxLocation, contentList: readonly unknown[]): Promise<void> {
    for (const content of contentList) {
      (await store.put({ location, content }))._unsafeUnwrap();
    }
  }

  /** Every entry of a queue, oldest first. Empties it. */
  async function drain(location: BoxLocation): Promise<unknown[]> {
    const contentList: unknown[] = [];
    for (;;) {
      const result = await store.get(location);
      if (result.isErr()) {
        expect(result.error).toBe('Queue empty');
        return contentList;
      }
      contentList.push(result.value);
    }
  }

  function oversizeMessage(key: string, content: unknown, valueSizeMax: number): string {
    const size = measureValueSize(content)._unsafeUnwrap();
    return `Value for key '${key}' exceeds valueSizeMax: ${size} bytes encoded, limit ${valueSizeMax}`;
  }

  describe('kv', () => {
    it.each([
      ['an object', { step: 1, nested: { list: [1, 'two', null] } }],
      ['null', null],
      ['false', false],
      ['zero', 0],
      ['an empty string', ''],
      ['an empty list', []],
    ])('returns %s as it was put, as often as asked', async (_label, content) => {
      const location = at('cell', contract.kv());

      expect((await store.put({ location, content })).isOk()).toBe(true);
      expect((await store.get(location))._unsafeUnwrap()).toEqual(content);
      expect((await store.get(location))._unsafeUnwrap()).toEqual(content);
    });

    it('replaces the value on a second put', async () => {
      const location = at('cell', contract.kv());
      await putAll(location, ['initial', 'updated']);

      expect((await store.get(location))._unsafeUnwrap()).toBe('updated');
    });

    it('answers a key nothing was put under with the empty-read message', async () => {
      const result = await store.get(at('absent', contract.kv()));

      expect(result._unsafeUnwrapErr()).toBe('Value not found');
    });

    it('keeps the same key in two workflows apart', async () => {
      const here = at('cell', contract.kv());
      const there = at('cell', contract.kv(), OTHER_WORKFLOW);
      await putAll(here, ['here']);

      expect((await store.get(there))._unsafeUnwrapErr()).toBe('Value not found');
      await putAll(there, ['there']);
      expect((await store.get(here))._unsafeUnwrap()).toBe('here');
      expect((await store.get(there))._unsafeUnwrap()).toBe('there');
    });
  });

  describe('fifo', () => {
    it('dequeues in put order, then answers with the empty-read message', async () => {
      const location = at('queue', contract.fifo(8));

      expect((await store.get(location))._unsafeUnwrapErr()).toBe('Queue empty');
      await putAll(location, ['first', 'second', 'third']);
      expect((await store.get(location))._unsafeUnwrap()).toBe('first');
      expect((await store.get(location))._unsafeUnwrap()).toBe('second');
      expect((await store.get(location))._unsafeUnwrap()).toBe('third');
      expect((await store.get(location))._unsafeUnwrapErr()).toBe('Queue empty');
    });

    it('holds exactly its capacity, and a get frees one place', async () => {
      const strategy = contract.fifo(4);
      const location = at('queue', strategy);
      const contentList = Array.from({ length: contract.capacityOf(4) }, (_, i) => `item-${i}`);
      await putAll(location, contentList);

      const overflow = await store.put({ location, content: 'overflow' });
      expect(overflow._unsafeUnwrapErr()).toBe(`Queue is full '${strategy.name}'`);

      expect((await store.get(location))._unsafeUnwrap()).toBe('item-0');
      await putAll(location, ['replacement']);
      expect((await store.put({ location, content: 'overflow' })).isErr()).toBe(true);
      expect(await drain(location)).toEqual([...contentList.slice(1), 'replacement']);
    });

    it('works at the smallest queueSizeMax', async () => {
      const location = at('queue', contract.fifo(contract.queueSizeMaxMin));
      expect(contract.capacityOf(contract.queueSizeMaxMin)).toBe(1);

      for (const content of ['a', 'b', 'c']) {
        await putAll(location, [content]);
        expect((await store.put({ location, content: 'overflow' })).isErr()).toBe(true);
        expect((await store.get(location))._unsafeUnwrap()).toBe(content);
      }
      expect((await store.get(location))._unsafeUnwrapErr()).toBe('Queue empty');
    });

    it('keeps order and capacity across repeated fills and drains', async () => {
      // Not a power of two, and wide enough for two-digit positions.
      const queueSizeMax = 13;
      const location = at('queue', contract.fifo(queueSizeMax));

      for (let round = 0; round < 3; round += 1) {
        const contentList = Array.from(
          { length: contract.capacityOf(queueSizeMax) },
          (_, i) => `round-${round}-item-${i}`,
        );
        await putAll(location, contentList);
        expect((await store.put({ location, content: 'overflow' })).isErr()).toBe(true);
        expect(await drain(location)).toEqual(contentList);
      }
    });

    it('keeps two queues apart', async () => {
      const left = at('left', contract.fifo(4));
      const right = at('right', contract.fifo(4));
      await putAll(left, ['l1']);
      await putAll(right, ['r1', 'r2']);
      await putAll(left, ['l2']);

      expect(await drain(left)).toEqual(['l1', 'l2']);
      expect(await drain(right)).toEqual(['r1', 'r2']);
    });
  });

  describe('value limits', () => {
    const LIMIT = 16;
    // A msgpack string under 32 bytes costs one header byte.
    const AT_LIMIT = 'x'.repeat(LIMIT - 1);
    const OVER_LIMIT = 'x'.repeat(LIMIT);

    it('accepts a value of exactly valueSizeMax bytes and refuses one more, for kv', async () => {
      const location = at('cell', contract.kv(LIMIT));
      await putAll(location, [AT_LIMIT]);

      expect((await store.put({ location, content: OVER_LIMIT }))._unsafeUnwrapErr()).toBe(
        oversizeMessage(location.key, OVER_LIMIT, LIMIT),
      );
      expect((await store.get(location))._unsafeUnwrap()).toBe(AT_LIMIT);
    });

    it('accepts a value of exactly valueSizeMax bytes and refuses one more, for fifo', async () => {
      const location = at('queue', contract.fifo(4, LIMIT));
      await putAll(location, [AT_LIMIT]);

      expect((await store.put({ location, content: OVER_LIMIT }))._unsafeUnwrapErr()).toBe(
        oversizeMessage(location.key, OVER_LIMIT, LIMIT),
      );
      expect(await drain(location)).toEqual([AT_LIMIT]);
    });

    it('still reads a value written before valueSizeMax shrank', async () => {
      const content = 'y'.repeat(64);
      const cell = at('cell', contract.kv());
      const queue = at('queue', contract.fifo(4));
      await putAll(cell, [content]);
      await putAll(queue, [content]);

      expect(
        (await store.get({ ...cell, strategy: contract.kv(8) }))._unsafeUnwrap(),
      ).toBe(content);
      expect(
        (await store.get({ ...queue, strategy: contract.fifo(4, 8) }))._unsafeUnwrap(),
      ).toBe(content);
    });

    it('answers a value that cannot be encoded with an Err, and stores nothing', async () => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      const location = at('cell', contract.kv());

      expect((await store.put({ location, content: cyclic }))._unsafeUnwrapErr()).toContain(
        'Failed to measure value size',
      );
      expect((await store.get(location))._unsafeUnwrapErr()).toBe('Value not found');
    });
  });

  describe('keys', () => {
    it('stores a key of RAWBOX_KEY_SIZE_MAX bytes under both strategies', async () => {
      const cell = { ...at('', contract.kv()), key: 'c'.repeat(RAWBOX_KEY_SIZE_MAX) };
      const queue = { ...at('', contract.fifo(4)), key: 'q'.repeat(RAWBOX_KEY_SIZE_MAX) };
      await putAll(cell, ['in the cell']);
      await putAll(queue, ['in the queue']);

      expect((await store.get(cell))._unsafeUnwrap()).toBe('in the cell');
      expect(await drain(queue)).toEqual(['in the queue']);
    });

    it('answers a key the backend cannot store with an Err, and stays usable', async () => {
      const kept = at('kept', contract.kv());

      for (const strategy of [contract.kv(), contract.fifo(4)]) {
        const location = { ...at('', strategy), key: contract.unstorableKey };
        const result = await store.transact({
          puts: [
            { location: kept, content: 'rolled back' },
            { location, content: 'refused' },
          ],
        });

        expect(result._unsafeUnwrapErr()).toMatch(contract.unstorableKeyMessage);
        expect((await store.get(kept))._unsafeUnwrapErr()).toBe('Value not found');
      }

      await putAll(kept, ['after']);
      expect((await store.get(kept))._unsafeUnwrap()).toBe('after');
    });
  });

  describe('unsupported strategies', () => {
    it.each([
      ['of another backend', contract.foreignStrategy],
      [
        'that does not exist',
        { name: 'invalid-strategy', valueSizeMax: 1024 } as unknown as BoxStrategy,
      ],
    ])('refuses a strategy %s on every method', async (_label, strategy) => {
      const location = at('cell', strategy);
      const message = contract.unsupportedStrategyMessage(strategy.name);

      expect((await store.put({ location, content: 1 }))._unsafeUnwrapErr()).toBe(message);
      expect((await store.get(location))._unsafeUnwrapErr()).toBe(message);
      expect(
        (await store.transact({ puts: [{ location, content: 1 }] }))._unsafeUnwrapErr(),
      ).toBe(message);
      expect((await store.transact({ gets: { value: location } }))._unsafeUnwrapErr()).toBe(
        message,
      );
    });

    it('rolls a batch back when one of its gets names one', async () => {
      const cell = at('cell', contract.kv());
      const foreign = at('foreign', contract.foreignStrategy);

      const result = await store.transact({
        puts: [{ location: cell, content: 'rolled back' }],
        gets: { foreign },
      });

      expect(result._unsafeUnwrapErr()).toBe(
        contract.unsupportedStrategyMessage(contract.foreignStrategy.name),
      );
      expect((await store.get(cell))._unsafeUnwrapErr()).toBe('Value not found');
    });
  });

  describe('transact', () => {
    it('answers an empty batch with an empty record', async () => {
      expect((await store.transact({}))._unsafeUnwrap()).toEqual({});
      expect((await store.transact({ puts: [], gets: {} }))._unsafeUnwrap()).toEqual({});
    });

    it('applies puts before gets, and returns one entry per named get', async () => {
      const cell = at('cell', contract.kv());
      const queue = at('queue', contract.fifo(4));

      const result = await store.transact({
        puts: [
          { location: cell, content: { phase: 'done' } },
          { location: queue, content: 'a' },
          { location: queue, content: 'b' },
        ],
        gets: { state: cell, again: cell, head: queue },
      });

      expect(result._unsafeUnwrap()).toEqual({
        state: { phase: 'done' },
        again: { phase: 'done' },
        head: 'a',
      });
      expect(await drain(queue)).toEqual(['b']);
    });

    it('answers a batch of puts alone with an empty record, and commits it', async () => {
      const cell = at('cell', contract.kv());

      const result = await store.transact({ puts: [{ location: cell, content: 1 }] });

      expect(result._unsafeUnwrap()).toEqual({});
      expect((await store.get(cell))._unsafeUnwrap()).toBe(1);
    });

    it('keeps the last of two puts to one cell', async () => {
      const cell = at('cell', contract.kv());
      await putAll(cell, ['before']);

      const result = await store.transact({
        puts: [
          { location: cell, content: 'first' },
          { location: cell, content: 'last' },
        ],
        gets: { cell },
      });

      expect(result._unsafeUnwrap()).toEqual({ cell: 'last' });
      expect((await store.get(cell))._unsafeUnwrap()).toBe('last');
    });

    it('queues behind what is already there, and pops once per get of one queue', async () => {
      const queue = at('queue', contract.fifo(8));
      await putAll(queue, ['old-1', 'old-2']);

      const result = await store.transact({
        puts: [
          { location: queue, content: 'new-1' },
          { location: queue, content: 'new-2' },
        ],
        gets: { first: queue, second: queue, third: queue },
      });

      expect(result._unsafeUnwrap()).toEqual({
        first: 'old-1',
        second: 'old-2',
        third: 'new-1',
      });
      expect(await drain(queue)).toEqual(['new-2']);
    });

    it('accepts a batch that fills a queue exactly, and refuses one entry more', async () => {
      const strategy = contract.fifo(4);
      const capacity = contract.capacityOf(4);
      const exact = at('exact', strategy);
      const over = at('over', strategy);
      const putsFor = (location: BoxLocation, count: number) =>
        Array.from({ length: count }, (_, index) => ({ location, content: index }));

      expect((await store.transact({ puts: putsFor(exact, capacity) }))._unsafeUnwrap()).toEqual(
        {},
      );
      expect(await drain(exact)).toEqual(Array.from({ length: capacity }, (_, index) => index));

      expect(
        (await store.transact({ puts: putsFor(over, capacity + 1) }))._unsafeUnwrapErr(),
      ).toBe(`Queue is full '${strategy.name}'`);
      expect((await store.get(over))._unsafeUnwrapErr()).toBe('Queue empty');
    });

    it('refuses a put to a full queue even when the same batch gets from it', async () => {
      const strategy = contract.fifo(contract.queueSizeMaxMin);
      const queue = at('queue', strategy);
      await putAll(queue, ['only']);

      const result = await store.transact({
        puts: [{ location: queue, content: 'next' }],
        gets: { popped: queue },
      });

      expect(result._unsafeUnwrapErr()).toBe(`Queue is full '${strategy.name}'`);
      expect(await drain(queue)).toEqual(['only']);
    });

    it('undoes every put when a later put fails', async () => {
      const kept = at('kept', contract.kv());
      const created = at('created', contract.kv());
      const strategy = contract.fifo(contract.queueSizeMaxMin);
      const full = at('full', strategy);
      const open = at('open', contract.fifo(4));
      await putAll(kept, ['before']);
      await putAll(full, ['only']);

      const result = await store.transact({
        puts: [
          { location: kept, content: 'after' },
          { location: created, content: 'new' },
          { location: open, content: 'queued' },
          { location: full, content: 'overflow' },
        ],
      });

      expect(result._unsafeUnwrapErr()).toBe(`Queue is full '${strategy.name}'`);
      expect((await store.get(kept))._unsafeUnwrap()).toBe('before');
      expect((await store.get(created))._unsafeUnwrapErr()).toBe('Value not found');
      expect(await drain(open)).toEqual([]);
      expect(await drain(full)).toEqual(['only']);
    });

    it('undoes every put and pop when a later get fails', async () => {
      const kept = at('kept', contract.kv());
      const queue = at('queue', contract.fifo(8));
      const missing = at('missing', contract.kv());
      await putAll(kept, ['before']);
      await putAll(queue, ['old-1', 'old-2']);

      const result = await store.transact({
        puts: [
          { location: kept, content: 'after' },
          { location: queue, content: 'new' },
        ],
        gets: { popped: queue, missing },
      });

      expect(result._unsafeUnwrapErr()).toBe('Value not found');
      expect((await store.get(kept))._unsafeUnwrap()).toBe('before');
      expect(await drain(queue)).toEqual(['old-1', 'old-2']);
    });

    it('undoes every pop when a batch gets more than a queue holds', async () => {
      const queue = at('queue', contract.fifo(8));
      await putAll(queue, ['old']);

      const result = await store.transact({
        puts: [{ location: queue, content: 'new' }],
        gets: { first: queue, second: queue, third: queue },
      });

      expect(result._unsafeUnwrapErr()).toBe('Queue empty');
      expect(await drain(queue)).toEqual(['old']);
    });

    it('spans workflows', async () => {
      const here = at('cell', contract.kv());
      const there = at('cell', contract.kv(), OTHER_WORKFLOW);
      await putAll(there, ['there']);

      const result = await store.transact({
        puts: [{ location: here, content: 'here' }],
        gets: { here, there },
      });

      expect(result._unsafeUnwrap()).toEqual({ here: 'here', there: 'there' });
    });

    it('reports one refusal for a batch with two faults', async () => {
      const strategy = contract.fifo(contract.queueSizeMaxMin);
      const full = at('full', strategy);
      const cell = at('cell', contract.kv(4));
      await putAll(full, ['only']);

      const result = await store.transact({
        puts: [
          { location: full, content: 'overflow' },
          { location: cell, content: 'too large' },
        ],
      });

      expect(result._unsafeUnwrapErr()).toBe(
        contract.measuresBatchFirst
          ? oversizeMessage(cell.key, 'too large', 4)
          : `Queue is full '${strategy.name}'`,
      );
    });

    it('settles a cell and a queue on one key the way the backend declares', async () => {
      const cell = at('shared', contract.kv());
      const queue = at('shared', contract.fifo(4));

      const result = await store.transact({
        puts: [
          { location: cell, content: 'cell' },
          { location: queue, content: 'entry' },
        ],
        gets: { cell, queue },
      });

      const refusal = contract.fifoPutOnCellMessage(cell.key);
      if (refusal === undefined) {
        expect(result._unsafeUnwrap()).toEqual({ cell: 'cell', queue: 'entry' });
      } else {
        expect(result._unsafeUnwrapErr()).toBe(refusal);
        expect((await store.get(cell))._unsafeUnwrapErr()).toBe('Value not found');
      }
    });

    it('writes afterGets boxes atomically in the same transaction as a fifo pop', async () => {
      const initial = at('initial', contract.kv());
      const derived = at('derived', contract.kv());
      const fresh = at('fresh', contract.kv());
      const queue = at('queue', contract.fifo(4));
      await putAll(queue, ['first', 'second']);

      const result = await store.transact({
        puts: [
          { location: initial, content: 'pending' },
          { location: derived, content: 'placeholder' },
        ],
        gets: { popped: queue },
        afterGets: (got) => [
          { location: derived, content: { saved: got['popped'] } },
          { location: fresh, content: got['popped'] },
        ],
      });

      expect(result._unsafeUnwrap()).toEqual({ popped: 'first' });
      expect((await store.get(initial))._unsafeUnwrap()).toBe('pending');
      expect((await store.get(derived))._unsafeUnwrap()).toEqual({ saved: 'first' });
      expect((await store.get(fresh))._unsafeUnwrap()).toBe('first');
      expect(await drain(queue)).toEqual(['second']);
    });

    it('rolls back initial puts and fifo pops when an afterGets write fails', async () => {
      const kept = at('kept', contract.kv());
      const small = at('small', contract.kv(8));
      const queue = at('queue', contract.fifo(4));
      await putAll(kept, ['before']);
      await putAll(queue, ['first', 'second']);

      const oversized = 'x'.repeat(32);
      const result = await store.transact({
        puts: [{ location: kept, content: 'after' }],
        gets: { popped: queue },
        afterGets: () => [{ location: small, content: oversized }],
      });

      expect(result._unsafeUnwrapErr()).toBe(oversizeMessage(small.key, oversized, 8));
      expect((await store.get(kept))._unsafeUnwrap()).toBe('before');
      expect((await store.get(small))._unsafeUnwrapErr()).toBe('Value not found');
      expect(await drain(queue)).toEqual(['first', 'second']);
    });
  });
});
