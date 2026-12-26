import { type OperationContract } from '../contract/operation-contract-types.js';
import { operationContractGuard } from '../contract/operation-contract-utils.js';
import { OperationDefinition } from './operation-definition.js';
import { createLoadDefinition } from '../../core/definition/create-load-definition.js';
import { type AnyObjectSchema } from '../../core/contracts/contract-registry-types.js';

export type OperationContractAnyObjectSchema = OperationContract<
  AnyObjectSchema,
  AnyObjectSchema,
  AnyObjectSchema
>;

export const loadOperationDefinition = createLoadDefinition<
  OperationContractAnyObjectSchema,
  OperationDefinition<OperationContractAnyObjectSchema>
>(operationContractGuard);
