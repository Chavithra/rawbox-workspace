import { describe, it, expect } from 'vitest';
import { Type } from 'typebox';
import { ok } from 'neverthrow';
import { setupControlFlowContractRegistry } from '../../../src/control-flow/contract/control-flow-contract-utils.js';
import {
  ControlFlowDefinitionBuilder,
  getControlFlowDefinitionBuilder,
} from '../../../src/control-flow/definition/control-flow-definition-builder.js';
import {
  ControlFlowDefinition,
  OutputSchema,
  ReservedLabel,
} from '../../../src/control-flow/definition/control-flow-definition.js';

describe('ControlFlowDefinitionBuilder', () => {
  const contractRegistry = setupControlFlowContractRegistry({
    contractRecord: {
      './jump.js': {
        type: 'control-flow',
        description: 'Jumps to a label',
        inputSchema: Type.Object({ target: Type.String() }),
        errorSchema: Type.Object({ message: Type.String() }),
        version: '1.0.0',
      },
      './gate.js': {
        type: 'control-flow',
        description: 'Ends the run when told to',
        inputSchema: Type.Object({ stop: Type.Boolean() }),
        errorSchema: Type.Object({ message: Type.String() }),
        version: '1.0.0',
      },
    },
  });

  describe('getControlFlowDefinitionBuilder', () => {
    it('returns a creator bound to the registry, usable detached from the builder', () => {
      const create = getControlFlowDefinitionBuilder(contractRegistry);
      const { contract } = create('./jump.js', async () => ok({ label: 'x' }));
      expect(contract).toBe(contractRegistry.contractRecord['./jump.js']);
    });
  });

  describe('createDefinition', () => {
    const create = getControlFlowDefinitionBuilder(contractRegistry);

    it('builds a ControlFlowDefinition holding the contract and the handler', () => {
      const handler = async () => ok({ label: ReservedLabel.END });
      const definition = create('./gate.js', handler);

      expect(definition).toBeInstanceOf(ControlFlowDefinition);
      expect(definition.contract).toBe(
        contractRegistry.contractRecord['./gate.js'],
      );
      expect(definition.handler).toBe(handler);
    });

    it('validates input against the contract and passes the label through', async () => {
      const definition = create('./jump.js', async (input) =>
        ok({ label: input.target }),
      );

      const result = await definition.validatedHandler({ target: 'next' });

      expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({ label: 'next' });
    });

    it('carries the optional reason out of the handler', async () => {
      const definition = create('./gate.js', async () =>
        ok({ label: ReservedLabel.FAIL, reason: 'stopped' }),
      );

      const result = await definition.validatedHandler({ stop: true });

      expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({
        label: '__FAIL__',
        reason: 'stopped',
      });
    });

    it('rejects input that does not fit the contract with an input validation error', async () => {
      const definition = create('./gate.js', async () =>
        ok({ label: ReservedLabel.END }),
      );

      // @ts-expect-error stop must be a boolean
      const result = await definition.validatedHandler({ stop: 'yes' });

      expect(result._unsafeUnwrapErr().message).toContain(
        'Input validation error',
      );
    });

    it('rejects a handler output without a label with an output validation error', async () => {
      const definition = create(
        './gate.js',
        // @ts-expect-error the framework output requires a label
        async () => ok({ reason: 'no label' }),
      );

      const result = await definition.validatedHandler({ stop: false });

      expect(result._unsafeUnwrapErr().message).toContain(
        'Output validation error',
      );
    });

    it('rejects a non-string label', async () => {
      const definition = create(
        './gate.js',
        // @ts-expect-error label must be a string
        async () => ok({ label: 3 }),
      );

      const result = await definition.validatedHandler({ stop: false });

      expect(result._unsafeUnwrapErr().message).toContain(
        'Output validation error',
      );
    });

    it('throws naming the path when the contract is not declared', () => {
      const builder = new ControlFlowDefinitionBuilder(
        contractRegistry.contractRecord,
      );

      expect(() =>
        builder.createDefinition('./missing.js' as never, async () =>
          ok({ label: 'x' }),
        ),
      ).toThrow('Contract for definition path "./missing.js" not found');
    });
  });

  describe('OutputSchema and ReservedLabel', () => {
    it('requires label and treats reason as optional', () => {
      expect(OutputSchema.required).toEqual(['label']);
      expect(Object.keys(OutputSchema.properties).sort()).toEqual([
        'label',
        'reason',
      ]);
    });

    it('names the four reserved labels', () => {
      expect(ReservedLabel).toEqual({
        START: '__START__',
        END: '__END__',
        EXIT: '__EXIT__',
        FAIL: '__FAIL__',
      });
    });
  });
});
