import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';

import { DefinitionLocation } from '../../../src/core/definition/definition-types.js';

describe('DefinitionLocation', () => {
  const complete = {
    contractRegistryHash: 'a'.repeat(64),
    definitionPath: './echo.definition.js',
    contractRegistryPath: '/plugins/echo/contract-registry.js',
  };

  it('accepts the three string members', () => {
    expect(Value.Check(DefinitionLocation, complete)).toBe(true);
  });

  it.each(['contractRegistryHash', 'definitionPath', 'contractRegistryPath'] as const)(
    'requires %s',
    (member) => {
      const { [member]: _omitted, ...rest } = complete;
      expect(Value.Check(DefinitionLocation, rest)).toBe(false);
    },
  );

  it('rejects a member that is not a string', () => {
    expect(Value.Check(DefinitionLocation, { ...complete, definitionPath: 1 })).toBe(false);
  });
});
