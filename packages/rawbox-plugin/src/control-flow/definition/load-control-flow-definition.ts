import { type ControlFlowContract } from '../contract/control-flow-contract-types.js';
import { controlFlowContractGuard } from '../contract/control-flow-contract-utils.js';
import { ControlFlowDefinition } from './control-flow-definition.js';
import { createLoadDefinition } from '../../core/definition/create-load-definition.js';
import { type AnyObjectSchema } from '../../core/contracts/contract-registry-types.js';

export type ControlFlowContractAnyObjectSchema = ControlFlowContract<
  AnyObjectSchema,
  AnyObjectSchema
>;

export const loadControlFlowDefinition = createLoadDefinition<
  ControlFlowContractAnyObjectSchema,
  ControlFlowDefinition<ControlFlowContractAnyObjectSchema>
>(controlFlowContractGuard);
