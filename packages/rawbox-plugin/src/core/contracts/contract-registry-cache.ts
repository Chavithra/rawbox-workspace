import crypto from 'node:crypto';

import type {
  Contract,
  ContractRegistry,
} from './contract-registry-types.js';

export class ContractRegistryCache {
  protected readonly registryMap: Map<string, ContractRegistry<Contract>>;

  /**
   * Creates an instance of ContractRegistryCache.
   * @param registryMap - A map to seed loaded registries, keyed by their SHA-256 content-hash.
   *   Cloned at construction so later mutations on the caller's map cannot affect cache state.
   */
  public constructor(
    registryMap: Map<
      string,
      ContractRegistry<Contract>
    > = new Map<string, ContractRegistry<Contract>>(),
  ) {
    this.registryMap = new Map(registryMap);
  }

  /**
   * Computes a stable, deterministic SHA-256 hash for a registry based on its sorted contractRecord keys.
   * @param contractRegistry - The registry to hash.
   * @returns A 64-character SHA-256 hex string.
   */
  public static computeHash(
    contractRegistry: ContractRegistry<Contract>,
  ): string {
    // Same order as `Object.keys(...).sort()`: both compare UTF-16 code units.
    const sortedRecord: Record<string, Contract> = Object.fromEntries(
      // Keys are unique, so two never compare equal.
      Object.entries(contractRegistry.contractRecord).sort(([a], [b]) =>
        a < b ? -1 : 1,
      ),
    );
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(sortedRecord))
      .digest('hex');
  }

  /**
   * Adds a ContractRegistry instance to the cache, keying it by the SHA-256 hash of its contractRecord.
   * @param contractRegistry - The ContractRegistry instance to add.
   * @returns The computed SHA-256 hash key.
   */
  public addContractRegistry(
    contractRegistry: ContractRegistry<Contract>,
  ): string {
    const hash = ContractRegistryCache.computeHash(contractRegistry);
    this.registryMap.set(hash, contractRegistry);
    return hash;
  }

  /**
   * Retrieves a ContractRegistry instance from the cache by its SHA-256 hash.
   * @param hash - The SHA-256 hash of the registry to retrieve.
   * @returns The ContractRegistry instance if found, otherwise undefined.
   */
  public getContractRegistry<TContract extends Contract>(
    hash: string,
  ): ContractRegistry<TContract> | undefined {
    if (!/^[a-f0-9]{64}$/i.test(hash)) {
      return undefined;
    }
    return this.registryMap.get(hash) as
      | ContractRegistry<TContract>
      | undefined;
  }
}
