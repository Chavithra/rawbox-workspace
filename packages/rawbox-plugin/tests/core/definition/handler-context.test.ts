import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vitest';
import { Type } from 'typebox';
import { ok } from 'neverthrow';

import type { HandlerContext, HostRunEvent } from '../../../src/core/definition/definition-types.js';
import {
  DEFAULT_HANDLER_CONTEXT,
  resolveHandlerContext,
} from '../../../src/core/definition/definition-utils.js';
import { setupOperationContractRegistry } from '../../../src/operation/contract/operation-contract-utils.js';
import { getOperationDefinitionBuilder } from '../../../src/operation/definition/operation-definition-builder.js';
import { OperationDynamicCaller } from '../../../src/operation/definition/operation-definition-cache.js';
import { setupControlFlowContractRegistry } from '../../../src/control-flow/contract/control-flow-contract-utils.js';
import { getControlFlowDefinitionBuilder } from '../../../src/control-flow/definition/control-flow-definition-builder.js';
import { ControlFlowDynamicCaller } from '../../../src/control-flow/definition/control-flow-definition-cache.js';
import { ReservedLabel } from '../../../src/control-flow/definition/control-flow-definition.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('HandlerContext dependency injection', () => {
  const opRegistry = setupOperationContractRegistry({
    contractRecord: {
      './emit.definition.js': {
        type: 'operation',
        description: 'Emits an event through HandlerContext',
        inputSchema: Type.Object({ message: Type.String() }),
        outputSchema: Type.Object({ routed: Type.Boolean() }),
        errorSchema: Type.Object({ message: Type.String() }),
        version: '1.0.0',
      },
    },
  });

  const cfRegistry = setupControlFlowContractRegistry({
    contractRecord: {
      './halt.definition.js': {
        type: 'control-flow',
        description: 'Emits an event and exits',
        inputSchema: Type.Object({ reason: Type.String() }),
        errorSchema: Type.Object({ message: Type.String() }),
        version: '1.0.0',
      },
    },
  });

  it('forwards context into OperationDefinition handlers', async () => {
    const createOp = getOperationDefinitionBuilder(opRegistry);
    const def = createOp('./emit.definition.js', async (input, context) => {
      const routed = context.emitRunEvent({
        event: 'log',
        level: 'info',
        message: input.message,
      });
      return ok({ routed });
    });

    const emitted: HostRunEvent[] = [];
    const context: HandlerContext = {
      emitRunEvent: (event) => {
        emitted.push(event);
        return true;
      },
    };

    const result = await def.validatedHandler({ message: 'hello' }, context);
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({ routed: true });
    expect(emitted).toEqual([
      { event: 'log', level: 'info', message: 'hello' },
    ]);
  });

  it('forwards context into ControlFlowDefinition handlers', async () => {
    const createCf = getControlFlowDefinitionBuilder(cfRegistry);
    let capturedRouted = false;
    const def = createCf('./halt.definition.js', async (input, context) => {
      capturedRouted = context.emitRunEvent({
        event: 'log',
        level: 'info',
        message: input.reason,
      });
      return ok({ label: ReservedLabel.EXIT });
    });

    const emitted: HostRunEvent[] = [];
    const result = await def.validatedHandler(
      { reason: 'done' },
      {
        emitRunEvent: (event) => {
          emitted.push(event);
          return true;
        },
      },
    );

    expect(result.isOk()).toBe(true);
    expect(capturedRouted).toBe(true);
    expect(emitted).toEqual([
      { event: 'log', level: 'info', message: 'done' },
    ]);
  });

  it('provides a default no-op context returning false when validatedHandler is called with 1 arg', async () => {
    const createOp = getOperationDefinitionBuilder(opRegistry);
    const def = createOp('./emit.definition.js', async (input, context) => {
      const routed = context.emitRunEvent({
        event: 'log',
        level: 'info',
        message: input.message,
      });
      return ok({ routed });
    });

    const result = await def.validatedHandler({ message: 'standalone' });
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({ routed: false });
    expect(DEFAULT_HANDLER_CONTEXT.emitRunEvent({ event: 'log' })).toBe(false);
  });

  it('catches exceptions thrown by context.emitRunEvent and returns false without failing the handler', async () => {
    const createOp = getOperationDefinitionBuilder(opRegistry);
    const def = createOp('./emit.definition.js', async (input, context) => {
      const routed = context.emitRunEvent({
        event: 'log',
        level: 'info',
        message: input.message,
      });
      return ok({ routed });
    });

    const throwingContext: HandlerContext = {
      emitRunEvent: () => {
        throw new Error('sink exploded');
      },
    };

    const result = await def.validatedHandler(
      { message: 'resilient' },
      throwingContext,
    );
    expect(result.isOk()).toBe(true);
    expect(result._unsafeUnwrap()._unsafeUnwrap()).toEqual({ routed: false });

    const resolved = resolveHandlerContext(throwingContext);
    expect(resolved.emitRunEvent({ event: 'log' })).toBe(false);
  });

  it('forwards context through OperationDynamicCaller and ControlFlowDynamicCaller', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rawbox-plugin-hc-'));
    tempDirs.push(dir);

    const opDefPath = join(dir, 'op.definition.mjs');
    writeFileSync(
      opDefPath,
      [
        'export default {',
        '  contract: { type: "operation", description: "op", inputSchema: {}, outputSchema: {}, errorSchema: {}, version: "1.0.0" },',
        '  handler: async () => {},',
        '  validatedHandler: async (input, context) => ({',
        '    isOk: () => true,',
        '    value: { isOk: () => true, value: { routed: context?.emitRunEvent({ event: "log", message: input.message }) ?? false } },',
        '  }),',
        '};',
      ].join('\n'),
    );

    const cfDefPath = join(dir, 'cf.definition.mjs');
    writeFileSync(
      cfDefPath,
      [
        'export default {',
        '  contract: { type: "control-flow", description: "cf", inputSchema: {}, errorSchema: {}, version: "1.0.0" },',
        '  handler: async () => {},',
        '  validatedHandler: async (input, context) => ({',
        '    isOk: () => true,',
        '    value: { isOk: () => true, value: { label: "__EXIT__", routed: context?.emitRunEvent({ event: "log", message: input.reason }) ?? false } },',
        '  }),',
        '};',
      ].join('\n'),
    );

    const registryPath = join(dir, 'registry.mjs');

    const dynamicOpRegistry = setupOperationContractRegistry({
      contractRecord: {
        './op.definition.mjs': opRegistry.contractRecord['./emit.definition.js']!,
      },
      contractRegistryPath: registryPath,
    });
    const dynamicCfRegistry = setupControlFlowContractRegistry({
      contractRecord: {
        './cf.definition.mjs': cfRegistry.contractRecord['./halt.definition.js']!,
      },
      contractRegistryPath: registryPath,
    });

    const emitted: HostRunEvent[] = [];
    const context: HandlerContext = {
      emitRunEvent: (event) => {
        emitted.push(event);
        return true;
      },
    };

    const opCaller = new OperationDynamicCaller(dynamicOpRegistry);
    const opRes = await opCaller.callDefinition(
      './op.definition.mjs',
      { message: 'via-op-caller' },
      context,
    );
    expect(opRes.isOk()).toBe(true);
    if (!opRes.isOk()) throw opRes.error;
    expect(opRes.value.isOk()).toBe(true);
    if (!opRes.value.isOk()) throw new Error('Expected inner ok');
    expect(opRes.value.value).toEqual({ routed: true });

    const cfCaller = new ControlFlowDynamicCaller(dynamicCfRegistry);
    const cfRes = await cfCaller.callDefinition(
      './cf.definition.mjs',
      { reason: 'via-cf-caller' },
      context,
    );
    expect(cfRes.isOk()).toBe(true);
    if (!cfRes.isOk()) throw cfRes.error;
    expect(cfRes.value.isOk()).toBe(true);
    if (!cfRes.value.isOk()) throw new Error('Expected inner ok');
    expect(cfRes.value.value).toEqual({
      label: '__EXIT__',
      routed: true,
    });

    expect(emitted).toEqual([
      { event: 'log', message: 'via-op-caller' },
      { event: 'log', message: 'via-cf-caller' },
    ]);
  });
});
