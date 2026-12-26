import { describe, it, expect } from 'vitest';
import { setupPluginRegistry } from '../src/plugin-registry-utils.js';
import { Type } from 'typebox';

describe('setupPluginRegistry', () => {
  it('should work with both operationsRecord and controlFlowRecord', () => {
    const operationsRecord = {
      './ops/hello.js': {
        type: 'operation' as const,
        description: 'Hello',
        inputSchema: Type.Object({}),
        outputSchema: Type.Object({}),
        errorSchema: Type.Object({}),
        version: '1.0.0',
      },
    };
    const controlFlowRecord = {
      './cf/jump.js': {
        type: 'control-flow' as const,
        description: 'Jump',
        inputSchema: Type.Object({}),
        errorSchema: Type.Object({}),
        version: '1.0.0',
      },
    };

    const { contractRegistry, createOperationDefinition, createControlFlowDefinition } = setupPluginRegistry({
      operationsRecord,
      controlFlowRecord,
    });

    expect(contractRegistry.contractRecord).toEqual({
      ...operationsRecord,
      ...controlFlowRecord,
    });
    expect(createOperationDefinition).toBeTypeOf('function');
    expect(createControlFlowDefinition).toBeTypeOf('function');
  });

  it('should work when only operationsRecord is provided', () => {
    const operationsRecord = {
      './ops/hello.js': {
        type: 'operation' as const,
        description: 'Hello',
        inputSchema: Type.Object({}),
        outputSchema: Type.Object({}),
        errorSchema: Type.Object({}),
        version: '1.0.0',
      },
    };

    const { contractRegistry, createOperationDefinition } = setupPluginRegistry({
      operationsRecord,
    });

    expect(contractRegistry.contractRecord).toEqual(operationsRecord);
    expect(createOperationDefinition).toBeTypeOf('function');
  });

  it('should work when only controlFlowRecord is provided', () => {
    const controlFlowRecord = {
      './cf/jump.js': {
        type: 'control-flow' as const,
        description: 'Jump',
        inputSchema: Type.Object({}),
        errorSchema: Type.Object({}),
        version: '1.0.0',
      },
    };

    const { contractRegistry, createControlFlowDefinition } = setupPluginRegistry({
      controlFlowRecord,
    });

    expect(contractRegistry.contractRecord).toEqual(controlFlowRecord);
    expect(createControlFlowDefinition).toBeTypeOf('function');
  });

  it('should work with no parameters', () => {
    const { contractRegistry } = setupPluginRegistry({});
    expect(contractRegistry.contractRecord).toEqual({});
  });

  it('snapshots caller records so later mutations do not affect the builders', () => {
    const originalOp = {
      type: 'operation' as const,
      description: 'Hello',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({}),
      errorSchema: Type.Object({}),
      version: '1.0.0',
    };
    const originalCf = {
      type: 'control-flow' as const,
      description: 'Jump',
      inputSchema: Type.Object({}),
      errorSchema: Type.Object({}),
      version: '1.0.0',
    };
    const operationsRecord = { './ops/hello.js': originalOp };
    const controlFlowRecord = { './cf/jump.js': originalCf };

    const { createOperationDefinition, createControlFlowDefinition } =
      setupPluginRegistry({ operationsRecord, controlFlowRecord });

    operationsRecord['./ops/hello.js'] = { ...originalOp, description: 'Mutated op' };
    controlFlowRecord['./cf/jump.js'] = { ...originalCf, description: 'Mutated cf' };

    const opDef = createOperationDefinition('./ops/hello.js', async () => {
      throw new Error('unused');
    });
    const cfDef = createControlFlowDefinition('./cf/jump.js', async () => {
      throw new Error('unused');
    });

    expect(opDef.contract).toBe(originalOp);
    expect(cfDef.contract).toBe(originalCf);
  });

  it('rejects a definition path declared both as an operation and as a control-flow', () => {
    expect(() =>
      setupPluginRegistry({
        operationsRecord: {
          './shared.js': {
            type: 'operation' as const,
            description: 'Op',
            inputSchema: Type.Object({}),
            outputSchema: Type.Object({}),
            errorSchema: Type.Object({}),
            version: '1.0.0',
          },
        },
        controlFlowRecord: {
          './shared.js': {
            type: 'control-flow' as const,
            description: 'Cf',
            inputSchema: Type.Object({}),
            errorSchema: Type.Object({}),
            version: '1.0.0',
          },
        },
      }),
    ).toThrow(/"\.\/shared\.js" is declared in both operationsRecord and controlFlowRecord/);
  });
});
