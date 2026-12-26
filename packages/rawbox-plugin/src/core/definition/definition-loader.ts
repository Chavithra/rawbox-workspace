import { err, type Result } from 'neverthrow';
import type { ContractRegistryCache } from '../contracts/contract-registry-cache.js';
import type { DefinitionLocation } from './definition-types.js';
import {
  loadOperationDefinition,
} from '../../operation/definition/load-operation-definition.js';
import {
  loadControlFlowDefinition,
} from '../../control-flow/definition/load-control-flow-definition.js';

type ExtractOk<T> = T extends Result<infer OkType, unknown> ? OkType : never;

export type LoadedOperationDefinition = ExtractOk<Awaited<ReturnType<typeof loadOperationDefinition>>>;
export type LoadedControlFlowDefinition = ExtractOk<Awaited<ReturnType<typeof loadControlFlowDefinition>>>;

/**
 * Dynamically loads a definition (either operation or control-flow) based on the contract registry type.
 */
export async function loadDefinition(
  definitionLocation: DefinitionLocation,
  contractRegistryCache: ContractRegistryCache,
): Promise<Result<LoadedOperationDefinition | LoadedControlFlowDefinition, string>> {
  const registry = contractRegistryCache.getContractRegistry(
    definitionLocation.contractRegistryHash,
  );
  if (!registry) {
    return err(
      `Registry with hash "${definitionLocation.contractRegistryHash}" is not loaded in the cache. Make sure the plugin is registered/loaded in your workspace config.`,
    );
  }
  const contract = Object.hasOwn(registry.contractRecord, definitionLocation.definitionPath)
    ? registry.contractRecord[definitionLocation.definitionPath]
    : undefined;
  if (!contract) {
    return err(`Contract not found in registry: ${definitionLocation.definitionPath}`);
  }

  const definitionFileLocation = {
    // Never `registry.contractRegistryPath`: the cache holds one registry per
    // hash, so that may be another version's copy.
    contractRegistryPath: definitionLocation.contractRegistryPath,
    definitionPath: definitionLocation.definitionPath,
  };

  if (contract.type === 'operation') {
    return await loadOperationDefinition(definitionFileLocation);
  }

  if (contract.type === 'control-flow') {
    return await loadControlFlowDefinition(definitionFileLocation);
  }

  return err(`Unknown contract type: ${contract.type}`);
}
