import { err, ok } from 'neverthrow';
import { Compile } from 'typebox/compile';

import type { ObjectSchemaLike } from '../contracts/contract-registry-types.js';
import type { Handler, ValidatedHandler } from './definition-types.js';
import { resolveHandlerContext } from './definition-utils.js';

interface HandlerSchemas<
  TError extends ObjectSchemaLike,
  TInput extends ObjectSchemaLike,
  TOutput extends ObjectSchemaLike,
> {
  readonly inputSchema: TInput;
  readonly outputSchema: TOutput;
  readonly errorSchema: TError;
}

/** `undefined` when `value` fits the compiled schema, else an `Error` listing every mismatch. */
function mismatch(
  validator: ReturnType<typeof Compile<ObjectSchemaLike>>,
  value: unknown,
  failure: string,
): Error | undefined {
  return validator.Check(value)
    ? undefined
    : new Error(`${failure}: ${JSON.stringify(Array.from(validator.Errors(value)), null, 2)}`);
}

/**
 * Wraps a handler so that its input, output and error record are each checked
 * against the contract. The outer `Err` means the handler broke the contract or
 * threw; a failure the handler *declared* is the inner one.
 */
export function buildValidatedHandler<
  TError extends ObjectSchemaLike,
  TInput extends ObjectSchemaLike,
  TOutput extends ObjectSchemaLike,
>(
  handler: Handler<TError, TInput, TOutput>,
  schemas: HandlerSchemas<TError, TInput, TOutput>,
): ValidatedHandler<TError, TInput, TOutput> {
  const inputValidator = Compile<ObjectSchemaLike>(schemas.inputSchema);
  const outputValidator = Compile<ObjectSchemaLike>(schemas.outputSchema);
  const errorValidator = Compile<ObjectSchemaLike>(schemas.errorSchema);

  return async (input, context) => {
    const inputError = mismatch(inputValidator, input, 'Input validation error');
    if (inputError) {
      return err(inputError);
    }

    let result;
    try {
      result = await handler(input, resolveHandlerContext(context));
    } catch (error) {
      return err(new Error(`Handler exception: ${error}`, { cause: error }));
    }

    const resultError = result.isErr()
      ? mismatch(errorValidator, result.error, 'Handler Result.Error')
      : mismatch(outputValidator, result.value, 'Output validation error');

    return resultError ? err(resultError) : ok(result);
  };
}
