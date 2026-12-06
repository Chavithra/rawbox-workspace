import {
  type Definition,
  type HandlerContext,
  type HostRunEvent,
} from './definition-types.js';
import type { Contract } from '../contracts/contract-registry-types.js';

export const DEFAULT_HANDLER_CONTEXT: Readonly<HandlerContext> = Object.freeze({
  emitRunEvent: () => false,
});

/**
 * Normalises an optional caller-supplied {@link HandlerContext} into one safe
 * to hand to a handler:
 * - defaults to {@link DEFAULT_HANDLER_CONTEXT} when omitted, and
 * - catches any exception thrown by a host's `emitRunEvent`, returning `false`
 *   so a logging failure can never fail the step.
 */
export function resolveHandlerContext(context?: HandlerContext): HandlerContext {
  if (!context) {
    return DEFAULT_HANDLER_CONTEXT;
  }
  return {
    emitRunEvent(event: HostRunEvent): boolean {
      try {
        return context.emitRunEvent(event) === true;
      } catch {
        return false;
      }
    },
  };
}

export function definitionGuard(
  definition: object,
): definition is Definition<Contract> {
  return (
    typeof definition === 'object' &&
    definition !== null &&
    'contract' in definition &&
    'handler' in definition &&
    'validatedHandler' in definition
  );
}
