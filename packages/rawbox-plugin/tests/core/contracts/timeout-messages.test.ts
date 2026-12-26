import { describe, expect, it } from 'vitest';
import { Type } from 'typebox';

import { setupContractRegistry } from '../../../src/core/contracts/contract-registry-utils.js';
import type { Contract } from '../../../src/core/contracts/contract-registry-types.js';
import { setupPluginRegistry } from '../../../src/plugin-registry-utils.js';

const PATH = './ops/fetch.definition.js';

const registryWith = (timeoutMs: unknown) =>
  setupContractRegistry({
    contractRecord: {
      [PATH]: { type: 'operation', version: '1.0.0', timeoutMs },
    } as unknown as Record<string, Contract>,
  });

const FOOTER =
  `A contract's timeoutMs is a whole number of milliseconds from 1 to 2147483647.\n` +
  `To declare this component deliberately unbounded, omit the key ` +
  `entirely — there is no "no bound" value, and absence is the ` +
  `declaration.`;

const messageFor = (problem: string) =>
  `Contract "${PATH}" declares an invalid timeoutMs: ${problem}.\n${FOOTER}`;

describe('setupContractRegistry — timeoutMs messages', () => {
  it.each([
    [Number.POSITIVE_INFINITY, 'it is Infinity'],
    [Number.NEGATIVE_INFINITY, 'it is -Infinity'],
    [Number.NaN, 'it is NaN'],
    [1.5, 'it is 1.5, which is not a whole number of milliseconds'],
    [0, 'it is 0, and a bound must be at least 1ms'],
    [-3, 'it is -3, and a bound must be at least 1ms'],
    ['5000', 'it is of type string'],
    [true, 'it is of type boolean'],
    [null, 'it is null'],
    [
      2147483648,
      'it is 2147483648, which exceeds 2147483647 — Node clamps a larger ' +
        'setTimeout delay to 1ms with a TimeoutOverflowWarning, so such a bound ' +
        'fires immediately instead of never',
    ],
  ])('says exactly what is wrong with %j', (timeoutMs, problem) => {
    expect(() => registryWith(timeoutMs)).toThrow(
      new Error(messageFor(problem)),
    );
  });

  it('skips a record entry that is itself undefined', () => {
    const contractRecord = { [PATH]: undefined } as unknown as Record<string, Contract>;

    expect(setupContractRegistry({ contractRecord }).contractRecord).toBe(contractRecord);
  });

  it('builds a registry that names the version of the SDK contract it follows', () => {
    expect(registryWith(undefined).rawboxPluginVersion).toBe('1.0.0');
  });
});

describe('setupPluginRegistry — duplicate definition path', () => {
  it('names the path and says a path names exactly one contract', () => {
    const operation = {
      type: 'operation' as const,
      description: 'd',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({}),
      errorSchema: Type.Object({}),
      version: '1.0.0',
    };
    const controlFlow = {
      type: 'control-flow' as const,
      description: 'd',
      inputSchema: Type.Object({}),
      errorSchema: Type.Object({}),
      version: '1.0.0',
    };

    expect(() =>
      setupPluginRegistry({
        operationsRecord: { './same.js': operation },
        controlFlowRecord: { './same.js': controlFlow },
      }),
    ).toThrow(
      new Error(
        '"./same.js" is declared in both operationsRecord and controlFlowRecord; ' +
          'a definition path names exactly one contract.',
      ),
    );
  });
});
