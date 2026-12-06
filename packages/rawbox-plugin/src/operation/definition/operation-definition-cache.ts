import { err } from 'neverthrow';

import { type OperationContract } from '../contract/operation-contract-types.js';
import { operationContractGuard } from '../contract/operation-contract-utils.js';
import { OperationDefinition } from './operation-definition.js';
import {
  createLoadDefinition,
  createDefinitionCache,
} from '../../core/definition/definition-cache.js';
import {
  type AnyObjectSchema,
  type ContractRegistry,
} from '../../core/contracts/contract-registry-types.js';
import { type Static } from 'typebox';
import type {
  DefinitionLocation,
  HandlerContext,
  ValidatedResult,
  ValidatedHandler,
} from '../../core/definition/definition-types.js';

export type OperationContractAnyObjectSchema = OperationContract<
  AnyObjectSchema,
  AnyObjectSchema,
  AnyObjectSchema
>;

export const loadOperationDefinition = createLoadDefinition<
  OperationContractAnyObjectSchema,
  OperationDefinition<OperationContractAnyObjectSchema>
>(operationContractGuard);

export const OperationDefinitionCache = createDefinitionCache<
  OperationContractAnyObjectSchema,
  OperationDefinition<OperationContractAnyObjectSchema>
>(loadOperationDefinition);

export type OperationDefinitionCache = InstanceType<
  typeof OperationDefinitionCache
>;

export class OperationDynamicCaller<
  TContractRegistry extends ContractRegistry<OperationContract>,
> {
  public constructor(private contractRegistry: TContractRegistry) {}

  public async callDefinition<
    TDefinitionPath extends Extract<
      keyof TContractRegistry['contractRecord'],
      string
    >,
  >(
    definitionPath: TDefinitionPath,
    input: Static<
      TContractRegistry['contractRecord'][TDefinitionPath]['inputSchema']
    >,
    context?: HandlerContext,
  ): Promise<
    ValidatedResult<
      TContractRegistry['contractRecord'][TDefinitionPath]['errorSchema'],
      TContractRegistry['contractRecord'][TDefinitionPath]['outputSchema']
    >
  > {
    const registry = this.contractRegistry;

    const contractRegistryPath = registry.contractRegistryPath;

    const definitionLocation: DefinitionLocation = {
      contractRegistryHash: contractRegistryPath,
      definitionPath,
    };

    const resultOfLoadOperationDefinition =
      await loadOperationDefinition(definitionLocation);

    if (resultOfLoadOperationDefinition.isOk()) {
      const definition = resultOfLoadOperationDefinition.value;
      const validatedHandler =
        definition.validatedHandler as unknown as ValidatedHandler<
          TContractRegistry['contractRecord'][TDefinitionPath]['errorSchema'],
          TContractRegistry['contractRecord'][TDefinitionPath]['inputSchema'],
          TContractRegistry['contractRecord'][TDefinitionPath]['outputSchema']
        >;

      return await validatedHandler(input, context);
    }
    // An `Err`, never a throw: the signature promises a `ValidatedResult`, whose
    // error channel is an `Error`, and a definition that cannot be loaded is
    // exactly what that channel is for.
    return err(
      new Error(
        `Failed to load operation definition from path "${definitionPath}": ${resultOfLoadOperationDefinition.error}`,
      ),
    );
  }
}
