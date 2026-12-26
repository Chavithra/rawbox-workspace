import { describe, it, expect } from 'vitest';
import { Type } from 'typebox';
import {
  controlFlowContractGuard,
  setupControlFlowContract,
  setupControlFlowContractRegistry,
} from '../../../src/control-flow/contract/control-flow-contract-utils.js';
import type { ControlFlowContract } from '../../../src/control-flow/contract/control-flow-contract-types.js';

describe('control-flow-contract-utils', () => {
  const validContract: ControlFlowContract = {
    type: 'control-flow',
    description: 'Halts when asked',
    inputSchema: Type.Object({ stop: Type.Boolean() }),
    errorSchema: Type.Object({ message: Type.String() }),
    version: '1.0.0',
  };

  describe('controlFlowContractGuard', () => {
    it('accepts a complete control-flow contract', () => {
      expect(controlFlowContractGuard(validContract)).toBe(true);
    });

    it('accepts a contract carrying extra fields', () => {
      expect(
        controlFlowContractGuard({ ...validContract, timeoutMs: 10 }),
      ).toBe(true);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['a string', 'control-flow'],
      ['a number', 7],
      ['an empty object', {}],
    ])('rejects %s without throwing', (_label, value) => {
      expect(controlFlowContractGuard(value as unknown as object)).toBe(false);
    });

    it('rejects an operation contract', () => {
      expect(
        controlFlowContractGuard({ ...validContract, type: 'operation' }),
      ).toBe(false);
    });

    it('rejects a contract without a type', () => {
      const { type: _type, ...rest } = validContract;
      expect(controlFlowContractGuard(rest)).toBe(false);
    });

    it.each(['description', 'inputSchema', 'errorSchema', 'version'] as const)(
      'rejects a contract missing %s',
      (field) => {
        const { [field]: _omitted, ...rest } = validContract;
        expect(controlFlowContractGuard(rest)).toBe(false);
      },
    );

    it.each([
      ['description is not a string', { ...validContract, description: 42 }],
      ['version is not a string', { ...validContract, version: 1 }],
      ['inputSchema is null', { ...validContract, inputSchema: null }],
      ['errorSchema is not an object', { ...validContract, errorSchema: 'schema' }],
    ])('rejects a contract when %s', (_label, value) => {
      expect(controlFlowContractGuard(value)).toBe(false);
    });

    it('does not require an outputSchema', () => {
      expect('outputSchema' in validContract).toBe(false);
      expect(controlFlowContractGuard(validContract)).toBe(true);
    });
  });

  describe('setupControlFlowContract', () => {
    it('returns the contract it was given', () => {
      expect(setupControlFlowContract(validContract)).toBe(validContract);
    });
  });

  describe('setupControlFlowContractRegistry', () => {
    it('keeps the record and the explicit registry path', () => {
      const contractRecord = { './halt.js': validContract };
      const registry = setupControlFlowContractRegistry({
        contractRecord,
        contractRegistryPath: '/some/registry.js',
      });
      expect(registry.contractRecord).toEqual(contractRecord);
      expect(registry.contractRegistryPath).toBe('/some/registry.js');
    });

    it('defaults the registry path to the file that called it', () => {
      const registry = setupControlFlowContractRegistry({ contractRecord: {} });
      expect(registry.contractRegistryPath).toMatch(
        /control-flow-contract-utils\.test\.ts$/,
      );
    });
  });
});
