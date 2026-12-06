import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Type } from 'typebox';

import { ContractRegistryCache } from '../../../src/core/contracts/contract-registry-cache.js';
import { loadDefinition } from '../../../src/core/definition/definition-loader.js';
import { setupOperationContractRegistry } from '../../../src/operation/contract/operation-contract-utils.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('loadDefinition', () => {
  const contractRecord = {
    './echo.definition.mjs': {
      type: 'operation' as const,
      description: 'Echoes a version tag',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({ version: Type.String() }),
      errorSchema: Type.Object({ message: Type.String() }),
      version: '1.0.0',
    },
  };

  function writeEchoDefinition(dir: string, versionTag: string): string {
    mkdirSync(dir, { recursive: true });
    const registryPath = join(dir, 'contract-registry.mjs');
    const defPath = join(dir, 'echo.definition.mjs');
    writeFileSync(
      defPath,
      [
        'export default {',
        '  contract: { type: "operation", description: "Echo", inputSchema: {}, outputSchema: {}, errorSchema: {}, version: "1.0.0" },',
        '  handler: async () => {},',
        `  validatedHandler: async () => ({ isOk: () => true, value: { isOk: () => true, value: { version: ${JSON.stringify(versionTag)} } } }),`,
        '};',
      ].join('\n'),
    );
    return registryPath;
  }

  it('loads from definitionLocation.contractRegistryPath when provided, distinguishing installs with identical contract hashes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rawbox-def-loader-'));
    tempDirs.push(root);

    const v1RegistryPath = writeEchoDefinition(join(root, 'v1'), '1.0.0');
    const v2RegistryPath = writeEchoDefinition(join(root, 'v2'), '1.0.1');

    const registryV1 = setupOperationContractRegistry({
      contractRecord,
      contractRegistryPath: v1RegistryPath,
    });
    const registryV2 = setupOperationContractRegistry({
      contractRecord,
      contractRegistryPath: v2RegistryPath,
    });

    const cache = new ContractRegistryCache();
    const hashV1 = cache.addContractRegistry(registryV1);
    const hashV2 = cache.addContractRegistry(registryV2);

    // Identical contracts produce the same hash, so adding v2 overwrote v1 in the hash-keyed cache.
    expect(hashV1).toBe(hashV2);

    const loadedV1 = await loadDefinition(
      {
        contractRegistryHash: hashV1,
        definitionPath: './echo.definition.mjs',
        contractRegistryPath: v1RegistryPath,
      },
      cache,
    );
    expect(loadedV1.isOk()).toBe(true);
    if (loadedV1.isErr()) throw new Error(loadedV1.error);
    const resV1 = await loadedV1.value.validatedHandler({});
    expect(resV1.isOk()).toBe(true);
    if (!resV1.isOk() || !resV1.value.isOk()) throw new Error('Expected ok');
    expect(resV1.value.value).toEqual({ version: '1.0.0' });

    const loadedV2 = await loadDefinition(
      {
        contractRegistryHash: hashV2,
        definitionPath: './echo.definition.mjs',
        contractRegistryPath: v2RegistryPath,
      },
      cache,
    );
    expect(loadedV2.isOk()).toBe(true);
    if (loadedV2.isErr()) throw new Error(loadedV2.error);
    const resV2 = await loadedV2.value.validatedHandler({});
    expect(resV2.isOk()).toBe(true);
    if (!resV2.isOk() || !resV2.value.isOk()) throw new Error('Expected ok');
    expect(resV2.value.value).toEqual({ version: '1.0.1' });
  });

  it('falls back to registry.contractRegistryPath when definitionLocation.contractRegistryPath is omitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rawbox-def-loader-fallback-'));
    tempDirs.push(root);

    const registryPath = writeEchoDefinition(join(root, 'pkg'), '2.0.0');
    const registry = setupOperationContractRegistry({
      contractRecord,
      contractRegistryPath: registryPath,
    });

    const cache = new ContractRegistryCache();
    const hash = cache.addContractRegistry(registry);

    const loaded = await loadDefinition(
      {
        contractRegistryHash: hash,
        definitionPath: './echo.definition.mjs',
      },
      cache,
    );
    expect(loaded.isOk()).toBe(true);
    if (loaded.isErr()) throw new Error(loaded.error);
    const res = await loaded.value.validatedHandler({});
    expect(res.isOk()).toBe(true);
    if (!res.isOk() || !res.value.isOk()) throw new Error('Expected ok');
    expect(res.value.value).toEqual({ version: '2.0.0' });
  });
});
