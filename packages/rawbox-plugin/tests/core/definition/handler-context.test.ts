import { describe, it, expect } from 'vitest';
import { Type } from 'typebox';
import { ok } from 'neverthrow';

import type { HandlerContext, HostRunEvent } from '../../../src/core/definition/definition-types.js';
import {
  DEFAULT_HANDLER_CONTEXT,
  definitionGuard,
  resolveHandlerContext,
} from '../../../src/core/definition/definition-utils.js';
import { setupOperationContractRegistry } from '../../../src/operation/contract/operation-contract-utils.js';
import { getOperationDefinitionBuilder } from '../../../src/operation/definition/operation-definition-builder.js';
import { setupControlFlowContractRegistry } from '../../../src/control-flow/contract/control-flow-contract-utils.js';
import { getControlFlowDefinitionBuilder } from '../../../src/control-flow/definition/control-flow-definition-builder.js';
import { ReservedLabel } from '../../../src/control-flow/definition/control-flow-definition.js';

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
      signal: new AbortController().signal,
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
      signal: new AbortController().signal,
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
});

describe('definitionGuard', () => {
  const complete = { contract: {}, handler: () => {}, validatedHandler: () => {} };

  it('accepts an object with a contract, handler and validatedHandler', () => {
    expect(definitionGuard(complete)).toBe(true);
  });

  it.each(['contract', 'handler', 'validatedHandler'] as const)(
    'rejects an object missing %s',
    (member) => {
      const { [member]: _omitted, ...rest } = complete;
      expect(definitionGuard(rest)).toBe(false);
    },
  );

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'contract handler validatedHandler'],
    ['a number', 3],
    ['an empty object', {}],
  ])('rejects %s without throwing', (_label, value) => {
    expect(definitionGuard(value as unknown as object)).toBe(false);
  });

  it.each([
    ['contract is null', { ...complete, contract: null }],
    ['contract is not an object', { ...complete, contract: 'contract' }],
    ['handler is not a function', { ...complete, handler: 'not-a-fn' }],
    ['validatedHandler is not a function', { ...complete, validatedHandler: null }],
  ])('rejects an object when %s', (_label, value) => {
    expect(definitionGuard(value)).toBe(false);
  });
});

describe('resolveHandlerContext signal', () => {
  it('supplies a never-aborted signal when the caller gave none', () => {
    const resolved = resolveHandlerContext({ emitRunEvent: () => true });

    expect(resolved.signal).toBeInstanceOf(AbortSignal);
    expect(resolved.signal.aborted).toBe(false);
  });

  it('passes the caller\'s own signal through', () => {
    const signal = new AbortController().signal;

    expect(resolveHandlerContext({ emitRunEvent: () => true, signal }).signal).toBe(signal);
  });
});
