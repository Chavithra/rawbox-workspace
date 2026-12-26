import type { ObjectSchemaLike } from '../../core/contracts/contract-registry-types.js';
import type {
  Definition,
  Handler,
  ValidatedHandler,
} from '../../core/definition/definition-types.js';
import { buildValidatedHandler } from '../../core/definition/validated-handler.js';
import type { OperationContract } from '../contract/operation-contract-types.js';

export class OperationDefinition<
  TContract extends OperationContract<ObjectSchemaLike, ObjectSchemaLike, ObjectSchemaLike>,
> implements Definition<
  TContract,
  TContract['errorSchema'],
  TContract['inputSchema'],
  TContract['outputSchema']
> {
  public readonly validatedHandler: ValidatedHandler<
    TContract['errorSchema'],
    TContract['inputSchema'],
    TContract['outputSchema']
  >;

  public constructor(
    public readonly contract: TContract,
    public readonly handler: Handler<
      TContract['errorSchema'],
      TContract['inputSchema'],
      TContract['outputSchema']
    >,
  ) {
    this.validatedHandler = buildValidatedHandler(handler, contract);
  }
}
