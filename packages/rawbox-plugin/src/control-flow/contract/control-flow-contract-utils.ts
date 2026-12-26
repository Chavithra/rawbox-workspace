import type {
  ContractRecord,
  ContractRegistryPath,
  ObjectSchemaLike,
  SpecificContractRegistry,
} from '../../core/contracts/contract-registry-types.js';
import {
  hasContractShape,
  setupContractRegistry,
} from '../../core/contracts/contract-registry-utils.js';
import { type ControlFlowContract } from './control-flow-contract-types.js';

export function controlFlowContractGuard(
  contract: object,
): contract is ControlFlowContract {
  return hasContractShape(contract, 'control-flow', ['inputSchema', 'errorSchema', 'version']);
}

export const setupControlFlowContractRegistry = <
  TContractRecord extends ContractRecord<ControlFlowContract>,
>(options: {
  contractRecord: TContractRecord;
  contractRegistryPath?: ContractRegistryPath;
}): SpecificContractRegistry<TContractRecord> =>
  setupContractRegistry<TContractRecord>(options, 3);

export function setupControlFlowContract<
  TInputSchema extends ObjectSchemaLike = ObjectSchemaLike,
  TErrorSchema extends ObjectSchemaLike = ObjectSchemaLike,
>(controlFlowContract: ControlFlowContract<TInputSchema, TErrorSchema>) {
  return controlFlowContract;
}
