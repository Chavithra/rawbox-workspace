import { describe, expect, it } from 'vitest';
import { Type } from 'typebox';

import { requireContract } from '../../../src/core/definition/definition-utils.js';

describe('requireContract', () => {
  const contractRecord = {
    './echo.definition.js': {
      type: 'operation' as const,
      description: 'Echo',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({}),
      errorSchema: Type.Object({ message: Type.String() }),
      version: '1.0.0',
    },
  };

  it('returns the declared contract for an own definition path', () => {
    expect(requireContract(contractRecord, './echo.definition.js')).toBe(
      contractRecord['./echo.definition.js'],
    );
  });

  it.each(['toString', 'constructor'])(
    'throws a missing-contract error for inherited Object.prototype key %s',
    (key) => {
      expect(() =>
        requireContract(contractRecord, key as keyof typeof contractRecord),
      ).toThrow(`Contract for definition path "${key}" not found`);
    },
  );
});
