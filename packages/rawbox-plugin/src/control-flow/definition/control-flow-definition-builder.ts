import type { ControlFlowContract } from '../contract/control-flow-contract-types.js';
import type {
  ContractRecord,
  ObjectSchemaLike,
  SpecificContractRegistry,
} from '../../core/contracts/contract-registry-types.js';
import {
  DefinitionBuilderBase,
  type ContractHandler,
  type ContractPath,
} from '../../core/definition/definition-builder.js';
import { ControlFlowDefinition, OutputSchema } from './control-flow-definition.js';

export class ControlFlowDefinitionBuilder<
  TContractRecord extends ContractRecord<
    ControlFlowContract<ObjectSchemaLike, ObjectSchemaLike>
  >,
> extends DefinitionBuilderBase<TContractRecord> {
  public readonly createDefinition = <K extends ContractPath<TContractRecord>>(
    definitionPath: K,
    handler: ContractHandler<TContractRecord, K, typeof OutputSchema>,
  ): ControlFlowDefinition<TContractRecord[K]> =>
    new ControlFlowDefinition(this.resolveContract(definitionPath), handler);
}

export function getControlFlowDefinitionBuilder<
  TContractRecord extends ContractRecord<
    ControlFlowContract<ObjectSchemaLike, ObjectSchemaLike>
  >,
>(
  contractRegistry: SpecificContractRegistry<TContractRecord>,
): ControlFlowDefinitionBuilder<TContractRecord>['createDefinition'] {
  return new ControlFlowDefinitionBuilder(
    contractRegistry.contractRecord,
  ).getDefinitionCreator();
}
