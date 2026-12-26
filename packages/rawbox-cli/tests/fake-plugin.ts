import fs from 'node:fs/promises';
import path from 'node:path';

import { ContractRegistryCache } from '@rawbox/plugin/core';
import type { RegistryHashByDependency } from '@rawbox/runner';

// ---------------------------------------------------------------------------
// A minimal plugin, on disk for the commands and in memory for their planners
//
// The contracts are plain JSON Schema objects: a registry's `contractRecord` is
// hashed as data, so nothing here needs TypeBox at authoring time.
// ---------------------------------------------------------------------------

export const FAKE_PLUGIN = 'rawbox-plugin-fake';

const ERROR_SCHEMA = { type: 'object', properties: { message: { type: 'string' } } };

const FAKE_CONTRACT_RECORD = {
  './time/sleep.definition.js': {
    type: 'operation',
    description: 'Pauses execution',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'number', minimum: 0 } },
      required: ['ms'],
    },
    outputSchema: { type: 'object', properties: { timestamp: { type: 'number' } } },
    errorSchema: ERROR_SCHEMA,
    version: '1.0.0',
  },
  './control-flow/branch.definition.js': {
    type: 'control-flow',
    description: 'Branches on a condition',
    inputSchema: {
      type: 'object',
      properties: {
        condition: { type: 'boolean' },
        thenLabel: { type: 'string' },
        elseLabel: { type: 'string' },
      },
      required: ['condition', 'thenLabel', 'elseLabel'],
    },
    errorSchema: ERROR_SCHEMA,
    version: '1.0.0',
  },
} as const;

const REGISTRY_SOURCE = `
export default {
  contractRecord: ${JSON.stringify(FAKE_CONTRACT_RECORD, null, 2)},
  contractRegistryPath: import.meta.url,
  rawboxPluginVersion: '0.1.0',
};
`.trimStart();

/**
 * Installs the fake plugin into `<directory>/node_modules`.
 *
 * `registrySource` replaces its `contract-registry.js`, for a package that is
 * installed but whose registry cannot be used.
 */
export async function installFakePlugin(
  directory: string,
  registrySource: string = REGISTRY_SOURCE,
  version: string = '1.0.0',
): Promise<void> {
  const packageDir = path.join(directory, 'node_modules', FAKE_PLUGIN);
  await fs.mkdir(packageDir, { recursive: true });

  await fs.writeFile(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: FAKE_PLUGIN,
      version,
      type: 'module',
      keywords: ['rawbox-plugin'],
      exports: { './contract-registry': './contract-registry.js' },
    }),
    'utf-8',
  );
  await fs.writeFile(path.join(packageDir, 'contract-registry.js'), registrySource, 'utf-8');
}

/** The fake plugin's registry already loaded, under each of `specifierList`. */
export function loadedFakePlugin(specifierList: readonly string[] = ['^1.0.0']): {
  registryCache: ContractRegistryCache;
  registryHashByDependency: RegistryHashByDependency;
} {
  const registryCache = new ContractRegistryCache();
  const registryHash = registryCache.addContractRegistry({
    contractRecord: FAKE_CONTRACT_RECORD,
    contractRegistryPath: 'file:///fake/contract-registry.js',
    rawboxPluginVersion: '0.1.0',
  });
  return {
    registryCache,
    registryHashByDependency: {
      [FAKE_PLUGIN]: Object.fromEntries(
        specifierList.map((specifier) => [
          specifier,
          { registryHash, registryPath: '/fake/contract-registry.js' },
        ]),
      ),
    },
  };
}
