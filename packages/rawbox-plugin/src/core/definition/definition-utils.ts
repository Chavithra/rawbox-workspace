import {
  type Definition,
  type HandlerContext,
  type HandlerContextInput,
  type HostRunEvent,
} from './definition-types.js';
import type { Contract, ContractRecord } from '../contracts/contract-registry-types.js';

const NEVER_ABORTED_SIGNAL: AbortSignal = new AbortController().signal;

export const DEFAULT_HANDLER_CONTEXT: Readonly<HandlerContext> = Object.freeze({
  emitRunEvent: () => false,
  signal: NEVER_ABORTED_SIGNAL,
});

/**
 * Normalises an optional caller-supplied {@link HandlerContextInput} into one
 * safe to hand to a handler:
 * - defaults to {@link DEFAULT_HANDLER_CONTEXT} when omitted,
 * - defaults `signal` to a never-aborted `AbortSignal` when omitted, and
 * - catches any exception thrown by a host's `emitRunEvent`, returning `false`
 *   so a logging failure can never fail the step.
 */
export function resolveHandlerContext(context?: HandlerContextInput): HandlerContext {
  if (!context) {
    return DEFAULT_HANDLER_CONTEXT;
  }
  return {
    signal: context.signal ?? NEVER_ABORTED_SIGNAL,
    emitRunEvent(event: HostRunEvent): boolean {
      try {
        return context.emitRunEvent(event) === true;
      } catch {
        return false;
      }
    },
  };
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function definitionGuard(
  definition: object,
): definition is Definition<Contract> {
  if (!isNonNullObject(definition)) {
    return false;
  }
  return (
    isNonNullObject(definition['contract']) &&
    typeof definition['handler'] === 'function' &&
    typeof definition['validatedHandler'] === 'function'
  );
}

/**
 * The contract a definition is being written for. Throws, because a path the
 * registry does not declare is a mistake in the plugin's own source.
 */
export function requireContract<
  TContractRecord extends ContractRecord<Contract>,
  K extends Extract<keyof TContractRecord, string>,
>(contractRecord: TContractRecord, definitionPath: K): TContractRecord[K] {
  const contract = Object.hasOwn(contractRecord, definitionPath)
    ? contractRecord[definitionPath]
    : undefined;
  if (!contract) {
    throw new Error(`Contract for definition path "${definitionPath}" not found`);
  }
  return contract;
}
