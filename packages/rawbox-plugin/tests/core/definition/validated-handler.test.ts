import { describe, it, expect } from 'vitest';
import { err, ok } from 'neverthrow';
import { Type } from 'typebox';

import { buildValidatedHandler } from '../../../src/core/definition/validated-handler.js';

const schemas = {
  inputSchema: Type.Object({ a: Type.Number() }),
  outputSchema: Type.Object({ value: Type.Number() }),
  errorSchema: Type.Object({ message: Type.String() }),
};

describe('buildValidatedHandler', () => {
  it('returns a declared failure as the inner Err', async () => {
    const run = buildValidatedHandler(async () => err({ message: 'declared' }), schemas);

    const result = await run({ a: 1 });

    expect(result._unsafeUnwrap()._unsafeUnwrapErr()).toEqual({ message: 'declared' });
  });

  it('refuses an error record that does not match errorSchema', async () => {
    const run = buildValidatedHandler(
      async () => err({ message: 42 as unknown as string }),
      schemas,
    );

    const result = await run({ a: 1 });

    expect(result._unsafeUnwrapErr().message).toContain('Handler Result.Error: ');
  });

  it('turns a handler exception into the outer Err', async () => {
    const boom = new Error('boom');
    const run = buildValidatedHandler(async () => {
      throw boom;
    }, schemas);

    const result = await run({ a: 1 });

    const outerError = result._unsafeUnwrapErr();
    expect(outerError.message).toBe('Handler exception: Error: boom');
    expect(outerError.cause).toBe(boom);
  });

  it('does not run the handler on invalid input', async () => {
    let ran = false;
    const run = buildValidatedHandler(async () => {
      ran = true;
      return ok({ value: 1 });
    }, schemas);

    const result = await run({ a: 'x' as unknown as number });

    expect(result._unsafeUnwrapErr().message).toContain('Input validation error: ');
    expect(ran).toBe(false);
  });
});
