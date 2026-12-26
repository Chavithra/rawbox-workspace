import type {
  Contract,
  ContractRecord,
  ObjectSchemaLike,
} from '../contracts/contract-registry-types.js';
import type { Handler } from './definition-types.js';
import { requireContract } from './definition-utils.js';

export type ContractPath<TContractRecord extends ContractRecord<Contract>> = Extract<
  keyof TContractRecord,
  string
>;

type SchemaBearingContract = Contract & {
  errorSchema: ObjectSchemaLike;
  inputSchema: ObjectSchemaLike;
};

export type ContractHandler<
  TContractRecord extends ContractRecord<SchemaBearingContract>,
  K extends ContractPath<TContractRecord>,
  TOutput extends ObjectSchemaLike,
> = Handler<
  TContractRecord[K]['errorSchema'],
  TContractRecord[K]['inputSchema'],
  TOutput
>;

/**
 * Shared base for plugin definition builders. Holds the contract record,
 * exposes contract lookup, and returns the concrete builder's bound creator
 * without erasing its generic signature via `.bind()`.
 */
export abstract class DefinitionBuilderBase<
  TContractRecord extends ContractRecord<Contract>,
> {
  public abstract readonly createDefinition: unknown;

  public constructor(protected readonly contractRecord: TContractRecord) {}

  public getDefinitionCreator(): this['createDefinition'] {
    return this.createDefinition;
  }

  protected resolveContract<K extends ContractPath<TContractRecord>>(
    definitionPath: K,
  ): TContractRecord[K] {
    return requireContract(this.contractRecord, definitionPath);
  }
}
