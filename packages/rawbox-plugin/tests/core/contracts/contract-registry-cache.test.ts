import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { ContractRegistryCache } from '../../../src/core/contracts/contract-registry-cache.js';
import type { Contract, ContractRegistry } from '../../../src/core/contracts/contract-registry-types.js';

describe('ContractRegistryCache', () => {
  const mockRegistry1: ContractRegistry<Contract> = {
    contractRecord: {
      './def1.js': { type: 'operation' },
      './def2.js': { type: 'operation' },
    },
    contractRegistryPath: '/path/to/registry1.js',
    rawboxPluginVersion: '1.0.0',
  };

  const getHash = (reg: ContractRegistry<Contract>) =>
    crypto.createHash('sha256').update(JSON.stringify(reg.contractRecord)).digest('hex');

  describe('constructor and basic operations', () => {
    it('should initialize with the provided map', () => {
      const hash1 = getHash(mockRegistry1);
      const initMap = new Map<string, ContractRegistry<Contract>>([
        [hash1, mockRegistry1],
      ]);
      const cache = new ContractRegistryCache(initMap);
      expect(cache.getContractRegistry(hash1)).toBe(mockRegistry1);
    });

    it('should clone the provided map so later caller mutations do not affect the cache', () => {
      const hash1 = getHash(mockRegistry1);
      const laterHash = 'c'.repeat(64);
      const initMap = new Map<string, ContractRegistry<Contract>>([
        [hash1, mockRegistry1],
      ]);
      const cache = new ContractRegistryCache(initMap);

      initMap.set(laterHash, mockRegistry1);
      initMap.delete(hash1);

      expect(cache.getContractRegistry(hash1)).toBe(mockRegistry1);
      expect(cache.getContractRegistry(laterHash)).toBeUndefined();
    });

    it('should add registry to map', () => {
      const cache = new ContractRegistryCache();
      const hash = cache.addContractRegistry(mockRegistry1);
      expect(cache.getContractRegistry(hash)).toBe(mockRegistry1);
    });

    it('should return undefined if registry not found', () => {
      const cache = new ContractRegistryCache();
      expect(cache.getContractRegistry('non-existent')).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // `timeoutMs` and the registry hash
  //
  // The hash is the address of every step in every workflow, so what does and
  // does not move it is the whole question a new `Contract` field raises. These
  // pin the answer for `timeoutMs`:
  //
  //   - a contract that does not declare one hashes exactly as before, which is
  //     what makes shipping the field a silent, non-breaking release: no lock
  //     file is invalidated by the SDK alone;
  //   - `JSON.stringify` drops an explicitly-`undefined` property, so a plugin
  //     that computes the field and lands on `undefined` is indistinguishable
  //     from one that omitted it. That is deliberate — a later "improvement" to
  //     `computeHash` (canonicalising, deep-sorting, encoding `undefined`) would
  //     break it, and would move every hash in existence for an unrelated
  //     reason;
  //   - a *real* bound is part of the contract and must move the hash: a locked
  //     workspace whose plugin has since gained a timeout is a workspace whose
  //     steps now behave differently.
  //
  // The last case documents the pre-existing property-order sensitivity rather
  // than endorsing it: `computeHash` sorts the definition-path keys, and only
  // those, so reordering fields *inside* a contract literal re-addresses it.
  // Hence the convention that `timeoutMs` goes last, after `version`.
  // -------------------------------------------------------------------------
  describe('computeHash and timeoutMs', () => {
    /** A registry holding one contract, so only the contract varies. */
    const registryOf = (contract: Contract): ContractRegistry<Contract> => ({
      contractRecord: { './def1.js': contract },
      contractRegistryPath: '/path/to/registry1.js',
      rawboxPluginVersion: '1.0.0',
    });

    const baseline = {
      type: 'operation',
      version: '1.0.0',
    } as unknown as Contract;

    const baselineHash = ContractRegistryCache.computeHash(registryOf(baseline));

    it('leaves the hash unchanged when no contract declares a bound', () => {
      // The whole of the compatibility claim: adding the field to the type
      // moves nothing until a plugin uses it.
      expect(ContractRegistryCache.computeHash(registryOf(baseline))).toBe(
        baselineHash,
      );
    });

    it('leaves the hash unchanged when timeoutMs is explicitly undefined', () => {
      const contract = {
        type: 'operation',
        version: '1.0.0',
        timeoutMs: undefined,
      } as unknown as Contract;

      expect(ContractRegistryCache.computeHash(registryOf(contract))).toBe(
        baselineHash,
      );
    });

    it('changes the hash when a plugin declares a real bound', () => {
      const contract = {
        type: 'operation',
        version: '1.0.0',
        timeoutMs: 30_000,
      } as unknown as Contract;

      expect(ContractRegistryCache.computeHash(registryOf(contract))).not.toBe(
        baselineHash,
      );
    });

    it('changes the hash when timeoutMs moves within the contract literal', () => {
      // Not a property of `timeoutMs` — `computeHash` sorts definition-path
      // keys and serialises each contract in its own insertion order, so this
      // holds for every field. Pinned here because it is the reason the field
      // has a documented position rather than a free one.
      const last = {
        type: 'operation',
        version: '1.0.0',
        timeoutMs: 30_000,
      } as unknown as Contract;
      const first = {
        timeoutMs: 30_000,
        type: 'operation',
        version: '1.0.0',
      } as unknown as Contract;

      expect(ContractRegistryCache.computeHash(registryOf(first))).not.toBe(
        ContractRegistryCache.computeHash(registryOf(last)),
      );
    });
  });

  describe('computeHash key order', () => {
    const registryOf = (
      contractRecord: Record<string, Contract>,
    ): ContractRegistry<Contract> => ({
      contractRecord,
      contractRegistryPath: '/path/to/registry1.js',
      rawboxPluginVersion: '1.0.0',
    });

    it('hashes the record with its definition paths in code-unit order', () => {
      const registry = registryOf({
        './b.js': { type: 'operation' },
        './B.js': { type: 'control-flow' },
        './a.js': { type: 'operation' },
      });

      const expected = crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            './B.js': { type: 'control-flow' },
            './a.js': { type: 'operation' },
            './b.js': { type: 'operation' },
          }),
        )
        .digest('hex');

      expect(ContractRegistryCache.computeHash(registry)).toBe(expected);
    });

    it('gives the same hash whatever order the paths were declared in', () => {
      const forward = registryOf({
        './a.js': { type: 'operation' },
        './b.js': { type: 'operation' },
      });
      const backward = registryOf({
        './b.js': { type: 'operation' },
        './a.js': { type: 'operation' },
      });

      expect(ContractRegistryCache.computeHash(forward)).toBe(
        ContractRegistryCache.computeHash(backward),
      );
    });
  });

  describe('computeHash order over many paths', () => {
    it('hashes a shuffled record exactly as its code-unit-sorted form', () => {
      const names = ['m', 'a', 'z', 'B', 'c', 'Z', 'k', 'b', 'y', 'd', '1', '10', '2'];
      const record = Object.fromEntries(
        names.map((name) => [`./${name}.js`, { type: 'operation' } as Contract]),
      );
      const sortedRecord = Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      );

      expect(
        ContractRegistryCache.computeHash({
          contractRecord: record,
          contractRegistryPath: '/r.js',
          rawboxPluginVersion: '1.0.0',
        }),
      ).toBe(
        crypto.createHash('sha256').update(JSON.stringify(sortedRecord)).digest('hex'),
      );
    });
  });

  describe('getContractRegistry hash shape', () => {
    const registry: ContractRegistry<Contract> = {
      contractRecord: { './a.js': { type: 'operation' } },
      contractRegistryPath: '/r.js',
      rawboxPluginVersion: '1.0.0',
    };
    const hex = 'ab12'.repeat(16);

    it.each([
      ['a name that is not a hash', 'registry'],
      ['a hash one character short', hex.slice(1)],
      ['a hash one character long', hex + 'f'],
      ['a hash with a prefix', 'x' + hex],
      ['a hash with a suffix', hex + 'x'],
    ])('refuses to look up %s even when the map holds that key', (_label, key) => {
      const cache = new ContractRegistryCache(new Map([[key, registry]]));

      expect(cache.getContractRegistry(key)).toBeUndefined();
    });

    it('finds a registry stored under a 64-character hash, in either case', () => {
      const cache = new ContractRegistryCache(
        new Map([
          [hex, registry],
          [hex.toUpperCase(), registry],
        ]),
      );

      expect(cache.getContractRegistry(hex)).toBe(registry);
      expect(cache.getContractRegistry(hex.toUpperCase())).toBe(registry);
    });
  });
});
