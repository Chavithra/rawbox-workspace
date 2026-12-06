import { type Static, Type } from 'typebox';
import type { Result } from 'neverthrow';

import {
  type Contract,
  ContractRegistryPath,
  DefinitionPath,
  type ObjectSchemaLike,
} from '../contracts/contract-registry-types.js';

export const DefinitionLocation = Type.Object({
  contractRegistryHash: ContractRegistryPath,
  definitionPath: DefinitionPath,
  contractRegistryPath: Type.Optional(ContractRegistryPath),
});

export type DefinitionLocation = Static<typeof DefinitionLocation>;

export type LogicResult<
  TError extends ObjectSchemaLike,
  TOutput extends ObjectSchemaLike,
> = Result<Static<TOutput>, Static<TError>>;

export type ValidationError = Error;

export type ValidatedResult<
  TError extends ObjectSchemaLike,
  TOutput extends ObjectSchemaLike,
> = Result<LogicResult<TError, TOutput>, ValidationError>;

/**
 * An event a definition handler hands to its host. `event` is the discriminator
 * the host dispatches on; every other field is payload the host's schema for
 * that kind defines.
 */
export interface HostRunEvent {
  event: string;
  [field: string]: unknown;
}

/**
 * Host-provided execution context injected as the second parameter of every
 * operation and control-flow handler.
 */
export interface HandlerContext {
  /**
   * Hands one structured event to the host executing this handler.
   *
   * Best-effort and never throws: returns `true` when a host accepted the
   * event, `false` when no host is attached (standalone call / unit test) or
   * when the host rejected/threw — signalling the handler to fall back (e.g.
   * `console.<level>`) rather than failing the step.
   */
  emitRunEvent(event: HostRunEvent): boolean;
}

export type Handler<
  TError extends ObjectSchemaLike,
  TInput extends ObjectSchemaLike,
  TOutput extends ObjectSchemaLike,
> = (
  input: Static<TInput>,
  context: HandlerContext,
) => Promise<LogicResult<TError, TOutput>>;

export type ValidatedHandler<
  TError extends ObjectSchemaLike,
  TInput extends ObjectSchemaLike,
  TOutput extends ObjectSchemaLike,
> = (
  input: Static<TInput>,
  context?: HandlerContext,
) => Promise<ValidatedResult<TError, TOutput>>;

export interface Definition<
  TContract extends Contract,
  TError extends ObjectSchemaLike = ObjectSchemaLike,
  TInput extends ObjectSchemaLike = ObjectSchemaLike,
  TOutput extends ObjectSchemaLike = ObjectSchemaLike,
> {
  readonly contract: TContract;
  readonly handler: Handler<TError, TInput, TOutput>;
  readonly validatedHandler: ValidatedHandler<TError, TInput, TOutput>;
}

export type DefinitionLoader<
  TContract extends Contract,
  TDefinition extends Definition<TContract>,
> = (
  definitionLocation: DefinitionLocation,
) => Promise<Result<TDefinition, string>>;
