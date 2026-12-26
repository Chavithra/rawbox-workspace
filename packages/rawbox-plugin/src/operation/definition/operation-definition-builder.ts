import type { OperationContract } from '../contract/operation-contract-types.js';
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
import { OperationDefinition } from './operation-definition.js';

/**
 * Builder class to create OperationDefinition instances from contracts with type-safe handler binding
 */
export class OperationDefinitionBuilder<
  TContractRecord extends ContractRecord<
    OperationContract<ObjectSchemaLike, ObjectSchemaLike, ObjectSchemaLike>
  >,
> extends DefinitionBuilderBase<TContractRecord> {
  public readonly createDefinition = <K extends ContractPath<TContractRecord>>(
    definitionPath: K,
    handler: ContractHandler<TContractRecord, K, TContractRecord[K]['outputSchema']>,
  ): OperationDefinition<TContractRecord[K]> =>
    new OperationDefinition(this.resolveContract(definitionPath), handler);
}

export function getOperationDefinitionBuilder<
  TContractRecord extends ContractRecord<
    OperationContract<ObjectSchemaLike, ObjectSchemaLike, ObjectSchemaLike>
  >,
>(
  contractRegistry: SpecificContractRegistry<TContractRecord>,
): OperationDefinitionBuilder<TContractRecord>['createDefinition'] {
  return new OperationDefinitionBuilder(
    contractRegistry.contractRecord,
  ).getDefinitionCreator();
}
