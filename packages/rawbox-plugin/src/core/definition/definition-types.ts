import { type Static, Type } from 'typebox';
import type { Result } from 'neverthrow';

import {
  type Contract,
  ContractRegistryPath,
  DefinitionPath,
  type ObjectSchemaLike,
} from '../contracts/contract-registry-types.js';

/**
 * Where a resolved step's definition lives: the registry is named by its
 * content hash (a {@link ContractRegistryCache} key), and `contractRegistryPath`
 * says which copy on disk to load the definition from. The hash cannot say that:
 * two versions of a plugin with the same contracts share one.
 */
export const DefinitionLocation = Type.Object({
  contractRegistryHash: ContractRegistryPath,
  definitionPath: DefinitionPath,
  contractRegistryPath: ContractRegistryPath,
});

export type DefinitionLocation = Static<typeof DefinitionLocation>;

/** A definition file addressed relative to its registry module on disk. */
export interface DefinitionFileLocation {
  contractRegistryPath: ContractRegistryPath;
  definitionPath: DefinitionPath;
}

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
  /**
   * Cancellation signal for this handler execution. Aborted when the step's
   * deadline expires or when the host stops the run.
   */
  readonly signal: AbortSignal;
}

/**
 * Optional caller-supplied context accepted by `validatedHandler`. `signal` may be omitted in unit tests or standalone calls, in which
 * case a never-aborted signal is supplied automatically.
 */
export interface HandlerContextInput {
  emitRunEvent(event: HostRunEvent): boolean;
  readonly signal?: AbortSignal | undefined;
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
  context?: HandlerContextInput,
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
  definitionFileLocation: DefinitionFileLocation,
) => Promise<Result<TDefinition, string>>;
