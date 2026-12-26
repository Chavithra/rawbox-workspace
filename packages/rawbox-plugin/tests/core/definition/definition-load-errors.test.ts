import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Type } from 'typebox';

import { ContractRegistryCache } from '../../../src/core/contracts/contract-registry-cache.js';
import type { Contract } from '../../../src/core/contracts/contract-registry-types.js';
import { loadDefinition } from '../../../src/core/definition/definition-loader.js';
import { loadControlFlowDefinition } from '../../../src/control-flow/definition/load-control-flow-definition.js';
import { loadOperationDefinition } from '../../../src/operation/definition/load-operation-definition.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rawbox-load-errors-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const operationSource = [
  'export default {',
  '  contract: { type: "operation", description: "Operation", inputSchema: {}, outputSchema: {}, errorSchema: {}, version: "1.0.0" },',
  '  handler: async () => {},',
  '  validatedHandler: async () => {},',
  '};',
].join('\n');

const registryPath = () => join(root, 'contract-registry.mjs');

describe('loading a definition file', () => {
  it('refuses a path that does not resolve to an absolute one, naming it', async () => {
    const loaded = await loadOperationDefinition({
      contractRegistryPath: 'relative/contract-registry.mjs',
      definitionPath: './echo.mjs',
    });

    expect(loaded._unsafeUnwrapErr()).toBe(
      "Parameter 'definitionAbsolutePath' should be absolute: 'relative/echo.mjs'",
    );
  });

  it.each([
    ['null', 'export default null;'],
    ['a string', 'export default "nope";'],
    ['an object without the definition members', 'export default { contract: {} };'],
    ['no default export at all', 'export const named = 1;'],
  ])('refuses a module whose default export is %s', async (_label, source) => {
    writeFileSync(join(root, 'bad.mjs'), source);

    const loaded = await loadOperationDefinition({
      contractRegistryPath: registryPath(),
      definitionPath: './bad.mjs',
    });

    expect(loaded._unsafeUnwrapErr()).toBe(
      `Module default export from '${join(root, 'bad.mjs')}' is not a valid Definition.`,
    );
  });

  it('refuses a definition whose contract is of the other kind', async () => {
    writeFileSync(join(root, 'op.mjs'), operationSource);

    const loaded = await loadControlFlowDefinition({
      contractRegistryPath: registryPath(),
      definitionPath: './op.mjs',
    });

    expect(loaded._unsafeUnwrapErr()).toBe(
      `Contract in '${join(root, 'op.mjs')}' is not a valid contract for this loader.`,
    );
  });

  it('accepts a definition whose contract is of the loader\'s own kind', async () => {
    writeFileSync(join(root, 'op.mjs'), operationSource);

    const loaded = await loadOperationDefinition({
      contractRegistryPath: registryPath(),
      definitionPath: './op.mjs',
    });

    expect(loaded._unsafeUnwrap().contract.type).toBe('operation');
  });

  it('reports a module that throws while evaluating, with the thrown message', async () => {
    writeFileSync(join(root, 'boom.mjs'), 'throw new Error("evaluation failed");');

    const loaded = await loadOperationDefinition({
      contractRegistryPath: registryPath(),
      definitionPath: './boom.mjs',
    });

    expect(loaded._unsafeUnwrapErr()).toBe(
      `Failed to load definition from '${join(root, 'boom.mjs')}': evaluation failed`,
    );
  });

  it('reports a module that throws a non-Error by its string form', async () => {
    writeFileSync(join(root, 'boom.mjs'), 'throw "plain string";');

    const loaded = await loadOperationDefinition({
      contractRegistryPath: registryPath(),
      definitionPath: './boom.mjs',
    });

    expect(loaded._unsafeUnwrapErr()).toBe(
      `Failed to load definition from '${join(root, 'boom.mjs')}': plain string`,
    );
  });

  it('takes an absolute definitionPath as it is, ignoring the registry directory', async () => {
    writeFileSync(join(root, 'op.mjs'), operationSource);

    const loaded = await loadOperationDefinition({
      contractRegistryPath: '/somewhere/else/contract-registry.mjs',
      definitionPath: join(root, 'op.mjs'),
    });

    expect(loaded.isOk()).toBe(true);
  });
});

describe('loadDefinition routing', () => {
  const location = (contractRegistryHash: string) => ({
    contractRegistryHash,
    definitionPath: './op.mjs',
    contractRegistryPath: join('/', 'nowhere', 'contract-registry.mjs'),
  });

  const cacheHolding = (contractRecord: Record<string, Contract>) => {
    const cache = new ContractRegistryCache();
    const hash = cache.addContractRegistry({
      contractRecord,
      contractRegistryPath: '/nowhere/contract-registry.mjs',
      rawboxPluginVersion: '1.0.0',
    });
    return { cache, hash };
  };

  it('reports a registry hash the cache does not hold', async () => {
    const unknown = 'a'.repeat(64);

    const loaded = await loadDefinition(location(unknown), new ContractRegistryCache());

    expect(loaded._unsafeUnwrapErr()).toBe(
      `Registry with hash "${unknown}" is not loaded in the cache. Make sure the plugin is registered/loaded in your workspace config.`,
    );
  });

  it('reports a definition path the registry does not declare', async () => {
    const { cache, hash } = cacheHolding({ './other.mjs': { type: 'operation' } });

    const loaded = await loadDefinition(location(hash), cache);

    expect(loaded._unsafeUnwrapErr()).toBe('Contract not found in registry: ./op.mjs');
  });

  it('reports a contract of a type it has no loader for', async () => {
    const { cache, hash } = cacheHolding({
      './op.mjs': { type: 'mystery' } as unknown as Contract,
    });

    const loaded = await loadDefinition(location(hash), cache);

    expect(loaded._unsafeUnwrapErr()).toBe('Unknown contract type: mystery');
  });

  it('sends a control-flow contract to the control-flow loader, not the operation one', async () => {
    writeFileSync(join(root, 'op.mjs'), operationSource);
    const { cache, hash } = cacheHolding({
      './op.mjs': {
        type: 'control-flow',
        description: 'x',
        inputSchema: Type.Object({}),
        errorSchema: Type.Object({}),
        version: '1.0.0',
      } as unknown as Contract,
    });

    const loaded = await loadDefinition(
      { ...location(hash), contractRegistryPath: registryPath() },
      cache,
    );

    expect(loaded._unsafeUnwrapErr()).toBe(
      `Contract in '${join(root, 'op.mjs')}' is not a valid contract for this loader.`,
    );
  });
});
