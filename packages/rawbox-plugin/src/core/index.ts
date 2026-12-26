// Expose what is necessary for a Plugin package (Contracts and Definitions building)
export type {
  Contract,
  ContractRecord,
  ContractRegistry,
  ObjectSchemaLike,
  SpecificContractRegistry,
  ContractRegistryPath,
  ContractType,
} from './contracts/contract-registry-types.js';
export { CONTRACT_TYPE, TIMEOUT_MS_MAX } from './contracts/contract-registry-types.js';
export { setupContractRegistry } from './contracts/contract-registry-utils.js';

export type {
  Definition,
  DefinitionFileLocation,
  Handler,
  HandlerContext,
  HandlerContextInput,
  HostRunEvent,
  ValidatedHandler,
  ValidatedResult,
} from './definition/definition-types.js';
export { DefinitionLocation } from './definition/definition-types.js';

// Expose what is necessary for a Runner package (to load and execute)
export { ContractRegistryCache } from './contracts/contract-registry-cache.js';
export { createLoadDefinition } from './definition/create-load-definition.js';
export {
  DEFAULT_HANDLER_CONTEXT,
  definitionGuard,
  resolveHandlerContext,
} from './definition/definition-utils.js';
export type { ContractHandler, ContractPath } from './definition/definition-builder.js';
export { loadDefinition, type LoadedOperationDefinition, type LoadedControlFlowDefinition } from './definition/definition-loader.js';
