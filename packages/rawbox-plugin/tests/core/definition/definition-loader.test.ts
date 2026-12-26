import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { Type } from 'typebox';

import { ContractRegistryCache } from '../../../src/core/contracts/contract-registry-cache.js';
import { loadDefinition } from '../../../src/core/definition/definition-loader.js';
import { setupControlFlowContractRegistry } from '../../../src/control-flow/contract/control-flow-contract-utils.js';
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

  it('loads a control-flow definition', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rawbox-def-loader-cf-'));
    tempDirs.push(root);
    writeFileSync(
      join(root, 'halt.definition.mjs'),
      [
        'export default {',
        '  contract: { type: "control-flow", description: "Halt", inputSchema: {}, errorSchema: {}, version: "1.0.0" },',
        '  handler: async () => {},',
        '  validatedHandler: async () => "ran",',
        '};',
      ].join('\n'),
    );
    const cache = new ContractRegistryCache();
    const hash = cache.addContractRegistry(
      setupControlFlowContractRegistry({
        contractRecord: {
          './halt.definition.mjs': {
            type: 'control-flow',
            description: 'Halt',
            inputSchema: Type.Object({}),
            errorSchema: Type.Object({}),
            version: '1.0.0',
          },
        },
        contractRegistryPath: join(root, 'contract-registry.mjs'),
      }),
    );

    const loaded = await loadDefinition(
      {
        contractRegistryHash: hash,
        definitionPath: './halt.definition.mjs',
        contractRegistryPath: join(root, 'contract-registry.mjs'),
      },
      cache,
    );

    expect(await loaded._unsafeUnwrap().validatedHandler({})).toBe('ran');
  });

  it('reports a definition file that cannot be imported as an Err, never a throw', async () => {
    const cache = new ContractRegistryCache();
    const hash = cache.addContractRegistry(
      setupOperationContractRegistry({
        contractRecord,
        contractRegistryPath: '/nonexistent/contract-registry.mjs',
      }),
    );

    const loaded = await loadDefinition(
      {
        contractRegistryHash: hash,
        definitionPath: './echo.definition.mjs',
        contractRegistryPath: '/nonexistent/contract-registry.mjs',
      },
      cache,
    );

    expect(loaded._unsafeUnwrapErr()).toContain(
      "Failed to load definition from '/nonexistent/echo.definition.mjs'",
    );
  });

  it.each(['toString', 'constructor'])(
    'reports inherited Object.prototype key %s as a missing contract instead of reading the prototype',
    async (key) => {
      const cache = new ContractRegistryCache();
      const hash = cache.addContractRegistry(
        setupOperationContractRegistry({
          contractRecord,
          contractRegistryPath: '/nonexistent/contract-registry.mjs',
        }),
      );

      const loaded = await loadDefinition(
        {
          contractRegistryHash: hash,
          definitionPath: key,
          contractRegistryPath: '/nonexistent/contract-registry.mjs',
        },
        cache,
      );

      expect(loaded._unsafeUnwrapErr()).toBe(`Contract not found in registry: ${key}`);
    },
  );

  it('loads a definition file whose path contains # under Node ESM', () => {
    const root = mkdtempSync(join(tmpdir(), 'rawbox-def-loader-hash-'));
    tempDirs.push(root);

    const hashDir = join(root, 'dir#hash');
    const registryPath = writeEchoDefinition(hashDir, 'hash-ok');

    // Run the transpiled loader in a Node subprocess because Vitest's Vite SSR
    // module runner intercepts `import()` and does not decode `%23` in `file://` URLs.
    const srcDir = fileURLToPath(new URL('../../../src/core/definition/', import.meta.url));
    const loaderDir = join(root, 'loader');
    mkdirSync(loaderDir, { recursive: true });
    const neverthrowUrl = import.meta.resolve('neverthrow');
    for (const file of ['create-load-definition', 'definition-utils']) {
      const source = readFileSync(join(srcDir, `${file}.ts`), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      writeFileSync(
        join(loaderDir, `${file}.js`),
        outputText.replace("'neverthrow'", JSON.stringify(neverthrowUrl)),
      );
    }

    const loaderUrl = pathToFileURL(join(loaderDir, 'create-load-definition.js')).href;
    const stdout = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        [
          `import { createLoadDefinition } from ${JSON.stringify(loaderUrl)};`,
          'const load = createLoadDefinition((c) => c.type === "operation");',
          `const loaded = await load({ contractRegistryPath: ${JSON.stringify(registryPath)}, definitionPath: "./echo.definition.mjs" });`,
          'if (loaded.isErr()) { console.error(loaded.error); process.exit(1); }',
          'const res = await loaded.value.validatedHandler({});',
          'console.log(JSON.stringify(res.value.value));',
        ].join('\n'),
      ],
      { encoding: 'utf8' },
    );

    expect(JSON.parse(stdout)).toEqual({ version: 'hash-ok' });
  });
});
