import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { BoxStoreLmdb, LmdbEnvCache } from '../../src/box-store/box-store-lmdb.js';
import { type Box, type BoxLocation } from '../../src/box.js';
import {
  readMaxKeySize,
  RAWBOX_KEY_DERIVATION_OVERHEAD_MAX,
  RAWBOX_KEY_SIZE_MAX,
  type BoxStorage,
} from '../../src/box-size.js';
import { budgetForStorage } from '../../src/strategy/budget.js';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ABORT } from 'lmdb';
import { ok, err } from 'neverthrow';

const workspace = 'test-workspace';
const workflow = 'test-workflow';

// What BoxStoreLmdb does beyond the BoxStore contract, which
// `box-store-contract.test.ts` covers for every store.
describe('BoxStoreLmdb', () => {
  let dbDirUrl: URL;
  let store: BoxStoreLmdb;

  beforeAll(async () => {
    const rand = Math.floor(Math.random() * 1000000);
    dbDirUrl = new URL(
      `../../data/test-db-${Date.now()}-${rand}/`,
      import.meta.url,
    );
    await fs.mkdir(fileURLToPath(dbDirUrl), { recursive: true });
    store = BoxStoreLmdb.create(workspace, dbDirUrl)._unsafeUnwrap();
  });

  afterAll(async () => {
    try {
      store.dbiCache.env.close();
    } catch {
      void 0;
    }
    try {
      await fs.rm(fileURLToPath(dbDirUrl), { recursive: true, force: true });
    } catch {
      void 0;
    }
  });

  describe('lmdb-fifo strategy', () => {
    it('should free a dequeued slot\'s data key so a drained queue does not hold stale bytes', async () => {
      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 1024,
      };
      const key = 'fifo-key-free-slot';
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };

      const putResult = await store.put({
        content: 'to-be-dequeued',
        location: boxLocation,
      });
      expect(putResult.isOk()).toBe(true);

      const dataDbiKey = `fifo:${key}:data:0`;
      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();

      // The value is present before the dequeue.
      expect(dbi.get(dataDbiKey)).toBe('to-be-dequeued');

      const getResult = await store.get(boxLocation);
      expect(getResult.isOk()).toBe(true);
      expect(getResult._unsafeUnwrap()).toBe('to-be-dequeued');

      // getStatic must remove the slot it just consumed, not just advance
      // `tail` past it, so a drained queue's footprint tracks its depth
      // rather than holding queueSizeMax - 1 values' worth of bytes
      // indefinitely.
      expect(dbi.get(dataDbiKey)).toBeUndefined();
    });

    it('should dequeue using synchronous putSync/removeSync', () => {
      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 1024,
      };
      const key = 'fifo-key-sync-methods';
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };

      expect(store.putSync({ content: 'sync-item', location: boxLocation }).isOk()).toBe(true);

      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const putSyncSpy = vi.spyOn(dbi, 'putSync');
      const removeSyncSpy = vi.spyOn(dbi, 'removeSync');

      try {
        expect(store.getSync(boxLocation)._unsafeUnwrap()).toBe('sync-item');
        expect(putSyncSpy).toHaveBeenCalledWith(`fifo:${key}:tail`, 1);
        expect(removeSyncSpy).toHaveBeenCalledWith(`fifo:${key}:data:0`);
      } finally {
        putSyncSpy.mockRestore();
        removeSyncSpy.mockRestore();
      }
    });

    it('should return ABORT to transactionSync when a FIFO operation returns Err', () => {
      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 1024,
      };
      const key = 'fifo-key-abort-on-err';
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };

      const origTransactionSync = store.dbiCache.env.transactionSync.bind(store.dbiCache.env);
      const returnValues: unknown[] = [];
      const txnSpy = vi
        .spyOn(store.dbiCache.env, 'transactionSync')
        .mockImplementation((fn) =>
          origTransactionSync(() => {
            const ret = fn();
            returnValues.push(ret);
            return ret;
          }),
        );

      try {
        const emptyGet = store.getSync(boxLocation);
        expect(emptyGet._unsafeUnwrapErr()).toBe('Queue empty');
        expect(returnValues).toEqual([ABORT]);
      } finally {
        txnSpy.mockRestore();
      }
    });

    it('should reject a put that exceeds valueSizeMax, leaving head/tail unchanged', async () => {
      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 16,
      };
      const key = 'fifo-key-oversized';
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };

      // Put one accepted item first so head/tail are non-default, which
      // makes "unchanged" a meaningful assertion rather than "still zero".
      const seedResult = await store.put({
        content: 'ok',
        location: boxLocation,
      });
      expect(seedResult.isOk()).toBe(true);

      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const headDbiKey = `fifo:${key}:head`;
      const tailDbiKey = `fifo:${key}:tail`;

      const headBefore = dbi.get(headDbiKey);
      const tailBefore = dbi.get(tailDbiKey);

      const putResult = await store.put({
        content: 'x'.repeat(64),
        location: boxLocation,
      });

      expect(putResult.isErr()).toBe(true);
      expect(putResult._unsafeUnwrapErr()).toContain(
        `Value for key '${key}' exceeds valueSizeMax`,
      );

      // The rejection must not have mutated the queue's bookkeeping.
      expect(dbi.get(headDbiKey)).toBe(headBefore);
      expect(dbi.get(tailDbiKey)).toBe(tailBefore);
    });

    it('should not open a write transaction for an oversized FIFO put', async () => {
      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 16,
      };
      const key = 'fifo-key-no-txn';
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };

      const transactionSyncSpy = vi.spyOn(store.dbiCache.env, 'transactionSync');

      try {
        const putResult = await store.put({
          content: 'x'.repeat(64),
          location: boxLocation,
        });

        expect(putResult._unsafeUnwrapErr()).toContain(
          `Value for key '${key}' exceeds valueSizeMax`,
        );
        expect(transactionSyncSpy).not.toHaveBeenCalled();
      } finally {
        transactionSyncSpy.mockRestore();
      }
    });

    it('should return a named error, not "Transaction failed", when the derived FIFO key exceeds the LIVE maximum key size', async () => {
      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const maxKeySize = readMaxKeySize(dbi)._unsafeUnwrap();

      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 1024,
      };
      // 'fifo:' + key + ':data:' + digits(queueSizeMax - 1) must exceed the
      // limit LMDB itself reports; a key this long guarantees it regardless of
      // the digit count.
      const key = 'k'.repeat(maxKeySize);
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };

      const putResult = await store.put({
        content: 'small',
        location: boxLocation,
      });

      expect(putResult.isErr()).toBe(true);
      const errorMessage = putResult._unsafeUnwrapErr();
      expect(errorMessage).not.toContain('Transaction failed');
      expect(errorMessage).toContain("LMDB's maximum key size");
      expect(errorMessage).toContain(String(maxKeySize));
    });

    // -----------------------------------------------------------------------
    // The limit is the LIVE one, not upstream LMDB's compile-time default
    //
    // 511 is upstream LMDB's compile-time limit and is not this build's —
    // `db.maxKeySize` reports 1978 — so a guard hard-coded to 511 refuses keys
    // LMDB accepts, a static check contradicting the runtime. These two cases
    // pin the live figure from both sides.
    //
    // These write through `@rawbox/store` directly, with no workflow and no
    // runner verification, which is exactly the path on which this guard is
    // still reachable. A key arriving from a verified workflow is bounded by
    // `RAWBOX_KEY_SIZE_MAX` and cannot come near the figures here — see the
    // `is a backstop` case below.
    // -----------------------------------------------------------------------

    it('accepts a 600-byte FIFO author key — over the old 511 constant, well under the real limit', async () => {
      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const maxKeySize = readMaxKeySize(dbi)._unsafeUnwrap();

      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 1024,
      };
      const key = 'k'.repeat(600);

      // The derived key is what LMDB weighs: 'fifo:' (5) + 600 + ':data:' (6)
      // + digits(3) (1) = 612. Past the old 511 constant, so this write used to
      // be refused outright; comfortably inside the 1978 this build reports.
      expect(600).toBeGreaterThan(511);
      expect(612).toBeLessThanOrEqual(maxKeySize);

      const putResult = await store.put({
        content: 'small',
        location: { workspace, workflow, key, strategy },
      });

      expect(putResult.isOk()).toBe(true);

      const getResult = await store.get({ workspace, workflow, key, strategy });
      expect(getResult._unsafeUnwrap()).toBe('small');
    });

    it('accepts a 1000-byte lmdb-kv key, and refuses one past the live limit with a named error', async () => {
      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const maxKeySize = readMaxKeySize(dbi)._unsafeUnwrap();

      const strategy = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };

      const accepted = await store.put({
        content: 'small',
        location: { workspace, workflow, key: 'k'.repeat(1000), strategy },
      });
      expect(accepted.isOk()).toBe(true);

      // One byte past what LMDB reports. Without a key guard an over-long key
      // throws out of `dbi.putSync` and crosses the package's API boundary as
      // an exception, which nothing in this package may do.
      const refused = await store.put({
        content: 'small',
        location: {
          workspace,
          workflow,
          key: 'k'.repeat(maxKeySize + 1),
          strategy,
        },
      });

      expect(refused.isErr()).toBe(true);
      const errorMessage = refused._unsafeUnwrapErr();
      expect(errorMessage).toContain("LMDB's maximum key size");
      expect(errorMessage).toContain(String(maxKeySize + 1));
      expect(errorMessage).toContain(String(maxKeySize));
      // Not the FIFO wording: an `lmdb-kv` key is not derived.
      expect(errorMessage).not.toContain('derived');
    });

    it('is a backstop: a key inside the Rawbox contract cannot trip it, under either strategy', async () => {
      // The guard reads the linked build's real limit and keeps doing so, but
      // since `RAWBOX_KEY_SIZE_MAX` a key arriving from a verified workflow is
      // at most 79 bytes, and its worst derivation at most 32 more. Both write
      // happily here, which is what "expected never to fire" means in practice.
      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const maxKeySize = readMaxKeySize(dbi)._unsafeUnwrap();

      expect(
        RAWBOX_KEY_SIZE_MAX + RAWBOX_KEY_DERIVATION_OVERHEAD_MAX,
      ).toBeLessThanOrEqual(maxKeySize);

      const key = 'k'.repeat(RAWBOX_KEY_SIZE_MAX);

      const kvPut = await store.put({
        content: 'small',
        location: {
          workspace,
          workflow,
          key,
          strategy: { name: 'lmdb-kv', valueSizeMax: 1024 },
        },
      });
      expect(kvPut.isOk()).toBe(true);

      const fifoStrategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 2 ** 30,
        valueSizeMax: 1024,
      };
      const fifoPut = await store.put({
        content: 'small',
        location: { workspace, workflow, key: `${key.slice(1)}q`, strategy: fifoStrategy },
      });
      expect(fifoPut.isOk()).toBe(true);
    });

    it('fails closed when the build does not report db.maxKeySize', async () => {
      // `db.maxKeySize` is undocumented in lmdb-js's typings, exactly like
      // `db.encoder`, so a future release could move it. `measureValueSize`
      // has a faithful stand-in for its encoder and falls back; there is no
      // stand-in for a compile-time constant, so this refuses the write rather
      // than guessing and letting the opaque LMDB throw through.
      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const original = (dbi as unknown as { maxKeySize: number }).maxKeySize;
      Object.defineProperty(dbi, 'maxKeySize', {
        value: undefined,
        configurable: true,
        writable: true,
      });

      try {
        const result = await store.put({
          content: 'small',
          location: {
            workspace,
            workflow,
            key: 'short',
            strategy: { name: 'lmdb-kv' as const, valueSizeMax: 1024 },
          },
        });

        expect(result.isErr()).toBe(true);
        expect(result._unsafeUnwrapErr()).toContain('db.maxKeySize');
      } finally {
        Object.defineProperty(dbi, 'maxKeySize', {
          value: original,
          configurable: true,
          writable: true,
        });
      }
    });
  });

  describe('transaction', () => {
    it('should execute multiple operations and commit successfully', async () => {
      const box1: Box<unknown> = {
        content: 'tx-val-1',
        location: { workspace, workflow, key: 'tx-key-1', strategy: { name: 'lmdb-kv', valueSizeMax: 1024 } },
      };
      const box2: Box<unknown> = {
        content: 'tx-val-2',
        location: { workspace, workflow, key: 'tx-key-2', strategy: { name: 'lmdb-kv', valueSizeMax: 1024 } },
      };

      const txResult = await store.transaction((txStore) => {
        txStore.putSync(box1);
        txStore.putSync(box2);
        return ok('success');
      });

      expect(txResult.isOk()).toBe(true);
      expect(txResult._unsafeUnwrap()).toBe('success');

      // Verify data is committed
      const getResult1 = await store.get(box1.location);
      expect(getResult1.isOk()).toBe(true);
      expect(getResult1._unsafeUnwrap()).toBe('tx-val-1');

      const getResult2 = await store.get(box2.location);
      expect(getResult2.isOk()).toBe(true);
      expect(getResult2._unsafeUnwrap()).toBe('tx-val-2');
    });

    it('should rollback changes if callback throws an error', async () => {
      const box: Box<unknown> = {
        content: 'should-not-exist-throw',
        location: { workspace, workflow, key: 'tx-key-3', strategy: { name: 'lmdb-kv', valueSizeMax: 1024 } },
      };

      const txResult = await store.transaction<never>((txStore) => {
        txStore.putSync(box);
        throw new Error('Test abort error');
      });

      expect(txResult.isErr()).toBe(true);
      expect(txResult._unsafeUnwrapErr()).toContain('Test abort error');

      // Verify data is NOT committed
      const getResult = await store.get(box.location);
      expect(getResult.isErr()).toBe(true);
      expect(getResult._unsafeUnwrapErr()).toBe('Value not found');
    });

    it('should rollback changes if callback returns a Result.err', async () => {
      const box: Box<unknown> = {
        content: 'should-not-exist-result-err',
        location: { workspace, workflow, key: 'tx-key-4', strategy: { name: 'lmdb-kv', valueSizeMax: 1024 } },
      };

      const txResult = await store.transaction((txStore) => {
        txStore.putSync(box);
        return err('Custom rollback error');
      });

      expect(txResult.isErr()).toBe(true);
      expect(txResult._unsafeUnwrapErr()).toBe('Custom rollback error');

      // Verify data is NOT committed
      const getResult = await store.get(box.location);
      expect(getResult.isErr()).toBe(true);
      expect(getResult._unsafeUnwrapErr()).toBe('Value not found');
    });

    it('should work when internal operations call transactionSync (lmdb-fifo uses nested transactions)', async () => {
      const strategy = {
        name: 'lmdb-fifo' as const,
        queueSizeMax: 4,
        valueSizeMax: 1024,
      };
      const key = 'fifo-tx-key';

      const box1: Box<string> = {
        content: 'fifo-tx-1',
        location: { workspace, workflow, key, strategy },
      };
      const box2: Box<string> = {
        content: 'fifo-tx-2',
        location: { workspace, workflow, key, strategy },
      };

      const txResult = await store.transaction((txStore) => {
        // The lmdb-fifo putStatic internally calls dbiCache.env.transactionSync().
        // By calling it inside this store.transaction() block, we test lmdb's nested transaction behavior.
        const p1 = txStore.putSync(box1);
        if (p1.isErr()) return err(p1.error);
        const p2 = txStore.putSync(box2);
        if (p2.isErr()) return err(p2.error);
        return ok('fifo-success');
      });

      expect(txResult.isOk()).toBe(true);
      expect(txResult._unsafeUnwrap()).toBe('fifo-success');

      // Verify queue items are present in FIFO order
      const boxLocation: BoxLocation = {
        workspace,
        workflow,
        key,
        strategy,
      };
      const getResult1 = await store.get(boxLocation);
      expect(getResult1.isOk()).toBe(true);
      expect(getResult1._unsafeUnwrap()).toBe('fifo-tx-1');

      const getResult2 = await store.get(boxLocation);
      expect(getResult2.isOk()).toBe(true);
      expect(getResult2._unsafeUnwrap()).toBe('fifo-tx-2');
    });
  });

  // -------------------------------------------------------------------------
  // The storage budget is reported, never enforced
  //
  // The budget exists so an operator can size a container before a workflow
  // runs. It is deliberately NOT a runtime gate, and the tests here are the
  // guard against that decision being quietly reversed: a store knows nothing
  // about `budgetForStorage`, takes no budget argument, and refuses no write
  // for having grown.
  // -------------------------------------------------------------------------
  describe('storage budget is not enforced', () => {
    /** Values large enough to move the high-water mark, random so LZ4 cannot help. */
    const VALUE_BYTES = 4000;
    /** Enough writes to blow well past the declared budget computed below. */
    const WRITE_ATTEMPTS = 600;

    const kvStrategy = { name: 'lmdb-kv' as const, valueSizeMax: 8192 };

    const createdStoreList: BoxStoreLmdb[] = [];

    function createTracked(targetWorkspace: string): BoxStoreLmdb {
      const created = BoxStoreLmdb.create(targetWorkspace, dbDirUrl)._unsafeUnwrap();
      createdStoreList.push(created);

      return created;
    }

    /** Bytes `data.mdb` actually occupies for a workspace under `dbDirUrl`. */
    async function dataFileBytes(targetWorkspace: string): Promise<number> {
      const dataFileUrl = new URL(`./${targetWorkspace}/data.mdb`, dbDirUrl);

      return (await fs.stat(fileURLToPath(dataFileUrl))).size;
    }

    afterAll(async () => {
      for (const createdStore of createdStoreList) {
        try {
          await createdStore.dbiCache.env.close();
        } catch {
          void 0;
        }
      }
    });

    it('writes far past the declared budget without the store objecting', async () => {
      // A storage block declaring a single small key: its whole workspace
      // budget is a few hundred KiB. The workload below writes ~2.4 MB into it.
      const storage: BoxStorage = {
        defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900 },
        seed: { only_key: 'seeded-value' },
      };
      const budget = budgetForStorage(storage);

      const overrunWorkspace = 'budget-overrun-workspace';
      const overrunStore = createTracked(overrunWorkspace);

      for (let index = 0; index < WRITE_ATTEMPTS; index += 1) {
        const putResult = await overrunStore.put({
          content: randomBytes(VALUE_BYTES),
          location: {
            workspace: overrunWorkspace,
            workflow,
            key: `overrun-key-${index}`,
            strategy: kvStrategy,
          },
        });

        // Not `isOk()` alone: naming the error is what makes a regression here
        // readable rather than a bare `false !== true`.
        expect(
          putResult.isErr() ? putResult._unsafeUnwrapErr() : undefined,
        ).toBeUndefined();
      }

      // And it really did overshoot, so the assertion above was not vacuous.
      const fileBytes = await dataFileBytes(overrunWorkspace);
      expect(fileBytes).toBeGreaterThan(budget.recommendedVolumeBytes);
    });

    it('takes no budget argument: create(workspace, rootDirectoryUrl) is the whole API', () => {
      // A tripwire on the parameter list. `create.length` is 2, so a third
      // parameter — however innocuous — fails here, and `BoxStoreLmdb` carries
      // no budget field for a write path to consult. (The return type is a
      // `Result`; that is pinned by the `getOrCreateEnv` tests below, not here.)
      expect(BoxStoreLmdb.create.length).toBe(2);

      const plainStore = createTracked('budget-absent-workspace');
      expect(Object.keys(plainStore)).toEqual(
        expect.not.arrayContaining(['mapSizeMax']),
      );
    });

    it('opens a cached environment once, with no budget to collide over', () => {
      const envCache = new LmdbEnvCache<unknown, string>(dbDirUrl);
      const envIdentifier = 'budget-none-workspace';

      const first = envCache.getOrCreateEnv(envIdentifier);
      expect(first.isOk()).toBe(true);

      const second = envCache.getOrCreateEnv(envIdentifier);
      expect(second.isOk()).toBe(true);
      expect(second._unsafeUnwrap()).toBe(first._unsafeUnwrap());

      void first._unsafeUnwrap().close();
    });
  });

  // -------------------------------------------------------------------------
  // Nothing throws across the API boundary (README, "API Reference")
  //
  // The two failures below are the ones lmdb-js actually raises on this
  // store's open paths, and each used to escape as an exception through a
  // method whose signature promised a `Result`.
  // -------------------------------------------------------------------------

  describe('nothing throws across the API boundary', () => {
    const createdStoreList: BoxStoreLmdb[] = [];

    afterAll(async () => {
      for (const createdStore of createdStoreList) {
        try {
          await createdStore.dbiCache.env.close();
        } catch {
          void 0;
        }
      }
    });

    it('reports an environment that cannot be opened as an Err, never a throw', async () => {
      // A regular file where the root directory must be. `open()` mkdir -p's
      // `<root>/<workspace>/` on its way in (lmdb/open.js:138) and throws
      // ENOTDIR — a throw, never a falsy return, which is the whole reason the
      // opener needs a catch and not an `if (env)`.
      await fs.writeFile(
        fileURLToPath(new URL('./not-a-directory', dbDirUrl)),
        'not a directory\n',
      );
      const blockedRootUrl = new URL('./not-a-directory/', dbDirUrl);
      const envFolderPath = fileURLToPath(
        new URL('./blocked-workspace/', blockedRootUrl),
      );

      const envCache = new LmdbEnvCache<unknown, string>(blockedRootUrl);
      const envResult = envCache.getOrCreateEnv('blocked-workspace');

      expect(envResult.isErr()).toBe(true);
      const envMessage = envResult._unsafeUnwrapErr();

      // Which workspace, where, and lmdb's own reason — the three things a
      // bootstrap diagnostic quotes.
      expect(envMessage).toContain("'blocked-workspace'");
      expect(envMessage).toContain(envFolderPath);
      expect(envMessage).toContain('ENOTDIR');

      // The factory wraps the same call and must not reintroduce the throw.
      const storeResult = BoxStoreLmdb.create('blocked-workspace', blockedRootUrl);

      expect(storeResult.isErr()).toBe(true);
      expect(storeResult._unsafeUnwrapErr()).toBe(envMessage);
    });

    it('reports a thirteenth workflow database as an Err from getSync and putSync, never a throw', () => {
      // lmdb-js's default `maxDbs` is 12 (lmdb/open.js:102) and the store does
      // not raise it, so `openDB` for the thirteenth named database throws
      // MDB_DBS_FULL. `getOrCreateDbi` already turns that into an `Err`; this
      // pins that both strategies' `getSync`/`putSync` pass it through instead
      // of unwrapping it back into a throw. Measured: databases 0-11 open,
      // the 12th (zero-based) is the one refused.
      const crowdedWorkspace = 'crowded-workspace';
      const crowded = BoxStoreLmdb.create(crowdedWorkspace, dbDirUrl)._unsafeUnwrap();
      createdStoreList.push(crowded);

      const kv = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };
      const fifo = { name: 'lmdb-fifo' as const, queueSizeMax: 4, valueSizeMax: 1024 };
      const locationFor = (
        targetWorkflow: string,
        strategy: typeof kv | typeof fifo,
      ): BoxLocation => ({
        workspace: crowdedWorkspace,
        workflow: targetWorkflow,
        key: 'slot',
        strategy,
      });

      for (let index = 0; index < 12; index += 1) {
        const filled = crowded.putSync({
          content: index,
          location: locationFor(`workflow-${index}`, kv),
        });
        expect(filled.isOk()).toBe(true);
      }

      const thirteenth = 'workflow-12';

      const kvPut = crowded.putSync({ content: 'x', location: locationFor(thirteenth, kv) });
      expect(kvPut.isErr()).toBe(true);
      expect(kvPut._unsafeUnwrapErr()).toContain(`'${thirteenth}'`);
      expect(kvPut._unsafeUnwrapErr()).toContain('maxDbs');

      const kvGet = crowded.getSync(locationFor(thirteenth, kv));
      expect(kvGet.isErr()).toBe(true);
      expect(kvGet._unsafeUnwrapErr()).toContain('maxDbs');

      const fifoPut = crowded.putSync({ content: 'x', location: locationFor(thirteenth, fifo) });
      expect(fifoPut.isErr()).toBe(true);
      expect(fifoPut._unsafeUnwrapErr()).toContain('maxDbs');

      // Not mislabelled: the database failed to open, so no transaction ran.
      const fifoGet = crowded.getSync(locationFor(thirteenth, fifo));
      expect(fifoGet.isErr()).toBe(true);
      expect(fifoGet._unsafeUnwrapErr()).toContain('maxDbs');
      expect(fifoGet._unsafeUnwrapErr()).not.toContain('Transaction failed');

      // The twelve that opened are untouched by the refusal.
      expect(crowded.getSync(locationFor('workflow-11', kv))._unsafeUnwrap()).toBe(11);
    });

    it('returns Err from get/getSync and put/putSync when dbi.get or dbi.putSync throws', async () => {
      const strategy = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };
      const key = 'kv-throw-spy-key';
      const boxLocation: BoxLocation = { workspace, workflow, key, strategy };
      const box: Box<unknown> = { content: 'value', location: boxLocation };

      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();

      const getSpy = vi.spyOn(dbi, 'get').mockImplementation(() => {
        throw new Error('disk read fault');
      });
      try {
        const getSyncResult = store.getSync(boxLocation);
        expect(getSyncResult.isErr()).toBe(true);
        expect(getSyncResult._unsafeUnwrapErr()).toBe(
          `Read failed for key '${key}': disk read fault`,
        );

        const getAsyncResult = await store.get(boxLocation);
        expect(getAsyncResult.isErr()).toBe(true);
        expect(getAsyncResult._unsafeUnwrapErr()).toBe(
          `Read failed for key '${key}': disk read fault`,
        );
      } finally {
        getSpy.mockRestore();
      }

      const putSpy = vi.spyOn(dbi, 'putSync').mockImplementation(() => {
        throw new Error('disk write fault');
      });
      try {
        const putSyncResult = store.putSync(box);
        expect(putSyncResult.isErr()).toBe(true);
        expect(putSyncResult._unsafeUnwrapErr()).toBe(
          `Write failed for key '${key}': disk write fault`,
        );

        const putAsyncResult = await store.put(box);
        expect(putAsyncResult.isErr()).toBe(true);
        expect(putAsyncResult._unsafeUnwrapErr()).toBe(
          `Write failed for key '${key}': disk write fault`,
        );
      } finally {
        putSpy.mockRestore();
      }
    });

    it('returns Err from put/putSync when env.transactionSync throws, and from get/getSync and put/putSync after closing the LMDB env', async () => {
      const closedWorkspace = 'closed-env-workspace';
      const closedStore = BoxStoreLmdb.create(closedWorkspace, dbDirUrl)._unsafeUnwrap();
      createdStoreList.push(closedStore);

      const strategy = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };
      const boxLocation: BoxLocation = {
        workspace: closedWorkspace,
        workflow,
        key: 'kv-closed-key',
        strategy,
      };
      const box: Box<unknown> = { content: 'seed', location: boxLocation };

      expect(closedStore.putSync(box).isOk()).toBe(true);

      const txnSpy = vi
        .spyOn(closedStore.dbiCache.env, 'transactionSync')
        .mockImplementation(() => {
          throw new Error('txn fault');
        });
      try {
        const putSyncTxnErr = closedStore.putSync(box);
        expect(putSyncTxnErr.isErr()).toBe(true);
        expect(putSyncTxnErr._unsafeUnwrapErr()).toBe(
          'Transaction failed for put: txn fault',
        );

        const putAsyncTxnErr = await closedStore.put(box);
        expect(putAsyncTxnErr.isErr()).toBe(true);
        expect(putAsyncTxnErr._unsafeUnwrapErr()).toBe(
          'Transaction failed for put: txn fault',
        );
      } finally {
        txnSpy.mockRestore();
      }

      await closedStore.dbiCache.env.close();

      const getSyncClosed = closedStore.getSync(boxLocation);
      expect(getSyncClosed.isErr()).toBe(true);

      const getAsyncClosed = await closedStore.get(boxLocation);
      expect(getAsyncClosed.isErr()).toBe(true);

      const putSyncClosed = closedStore.putSync(box);
      expect(putSyncClosed.isErr()).toBe(true);

      const putAsyncClosed = await closedStore.put(box);
      expect(putAsyncClosed.isErr()).toBe(true);
    });

    it('returns Err for an invalid strategy on BoxStoreLmdbKv and rolls back transact cleanly when a nested put fails', async () => {
      const invalidLocation = {
        workspace,
        workflow,
        key: 'kv-invalid-strategy',
        strategy: { name: 'lmdb-fifo' as const, queueSizeMax: 4, valueSizeMax: 1024 },
      };

      expect(store.boxStoreLmdbKv.getSync(invalidLocation)._unsafeUnwrapErr()).toBe(
        "Invalid strategyName 'lmdb-fifo'",
      );
      expect(
        store.boxStoreLmdbKv.putSync({ content: 'x', location: invalidLocation })._unsafeUnwrapErr(),
      ).toBe("Invalid strategyName 'lmdb-fifo'");

      const strategy = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };
      const firstBox: Box<unknown> = {
        content: 'committed-if-not-aborted',
        location: { workspace, workflow, key: 'kv-transact-first', strategy },
      };
      const failingBox: Box<unknown> = {
        content: 'fails',
        location: { workspace, workflow, key: 'kv-transact-second', strategy },
      };

      const dbi = store.dbiCache.getOrCreateDbi(workflow)._unsafeUnwrap();
      const origPutSync = dbi.putSync.bind(dbi);
      const putSpy = vi.spyOn(dbi, 'putSync').mockImplementation((k, v) => {
        if (k === 'kv-transact-second') {
          throw new Error('injected second write failure');
        }
        return origPutSync(k, v);
      });

      try {
        const txResult = await store.transact({
          puts: [firstBox, failingBox],
        });
        expect(txResult.isErr()).toBe(true);
        expect(txResult._unsafeUnwrapErr()).toBe(
          "Write failed for key 'kv-transact-second': injected second write failure",
        );
      } finally {
        putSpy.mockRestore();
      }

      // First put must have rolled back because transact aborted the outer transaction.
      expect(store.getSync(firstBox.location).isErr()).toBe(true);
    });

    it('returns Err on workspace mismatch in getSync, putSync, get, put, and transact', async () => {
      const strategy = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };
      const mismatchMessage = `Workspace mismatch: store is for '${workspace}', box location specifies 'other-ws'`;
      const mismatchedLocation: BoxLocation = {
        workspace: 'other-ws',
        workflow: 'mismatch-workflow',
        key: 'mismatch-key',
        strategy,
      };
      const mismatchedBox: Box<unknown> = { content: 'bad', location: mismatchedLocation };
      const validBox: Box<unknown> = {
        content: 'should-not-commit',
        location: { workspace, workflow, key: 'mismatch-rollback-key', strategy },
      };

      expect(store.getSync(mismatchedLocation)._unsafeUnwrapErr()).toBe(mismatchMessage);
      expect((await store.get(mismatchedLocation))._unsafeUnwrapErr()).toBe(mismatchMessage);
      expect(store.putSync(mismatchedBox)._unsafeUnwrapErr()).toBe(mismatchMessage);
      expect((await store.put(mismatchedBox))._unsafeUnwrapErr()).toBe(mismatchMessage);

      const openDbiSpy = vi.spyOn(store.dbiCache, 'getOrCreateDbi');
      try {
        expect(
          (await store.transact({ puts: [validBox, mismatchedBox] }))._unsafeUnwrapErr(),
        ).toBe(mismatchMessage);
        expect(
          (await store.transact({ gets: { bad: mismatchedLocation } }))._unsafeUnwrapErr(),
        ).toBe(mismatchMessage);
        expect(openDbiSpy).not.toHaveBeenCalled();
      } finally {
        openDbiSpy.mockRestore();
      }
      expect(store.getSync(validBox.location).isErr()).toBe(true);

      expect(
        (
          await store.transact({
            puts: [validBox],
            afterGets: () => [mismatchedBox],
          })
        )._unsafeUnwrapErr(),
      ).toBe(mismatchMessage);
      expect(store.getSync(validBox.location).isErr()).toBe(true);
    });
  });
});
