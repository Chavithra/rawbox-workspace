import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as p from '@clack/prompts';
import { ContractRegistryCache, type Contract, type ContractRegistry } from '@rawbox/plugin/core';

import { registryHash } from '../src/commands/registry/hash.js';

let dir: string;
let logSpy: ReturnType<typeof vi.spyOn>;

const RECORD = { './a.definition.js': { type: 'operation', version: '1.0.0' } };
const EXPECTED_HASH = ContractRegistryCache.computeHash({ contractRecord: RECORD } as unknown as ContractRegistry<Contract>);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-registry-hash-'));
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(p.log, 'error').mockImplementation((() => undefined) as never);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('registry hash', () => {
  it('prints the hash of a registry exported as default', async () => {
    const file = path.join(dir, 'registry.mjs');
    await fs.writeFile(file, `export default { contractRecord: ${JSON.stringify(RECORD)} };\n`);

    expect(await registryHash(file)).toBe(0);

    expect(logSpy).toHaveBeenCalledWith(EXPECTED_HASH);
  });

  it('reads a named contractRegistry export and prints JSON with --json', async () => {
    const file = path.join(dir, 'named.mjs');
    await fs.writeFile(file, `export const contractRegistry = { contractRecord: ${JSON.stringify(RECORD)} };\n`);

    expect(await registryHash(file, { json: true })).toBe(0);

    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ registry: file, hash: EXPECTED_HASH }));
  });

  it('loads a TypeScript registry through tsx', async () => {
    // Without "type": "module" tsx loads a .ts file as CommonJS and the default export is nested.
    await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
    const file = path.join(dir, 'registry.ts');
    await fs.writeFile(file, `const contractRecord: Record<string, unknown> = ${JSON.stringify(RECORD)};\nexport default { contractRecord };\n`);

    expect(await registryHash(file)).toBe(0);

    expect(logSpy).toHaveBeenCalledWith(EXPECTED_HASH);
  });

  it('fails when the module has no contractRecord', async () => {
    const file = path.join(dir, 'empty.mjs');
    await fs.writeFile(file, 'export default {};\n');

    expect(await registryHash(file)).toBe(1);

    expect(p.log.error).toHaveBeenCalledWith(expect.stringContaining('Failed to calculate registry hash'));
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('fails for a file that does not exist', async () => {
    expect(await registryHash(path.join(dir, 'missing.mjs'))).toBe(1);
    expect(p.log.error).toHaveBeenCalledWith(expect.stringContaining('Failed to calculate registry hash'));
  });
});

describe('registry hash — unusual paths', () => {
  it("hashes a registry whose path holds a quote and shell metacharacters", async () => {
    const odd = path.join(dir, `it's $HOME \`x\` "q"`);
    await fs.mkdir(odd);
    const file = path.join(odd, 'registry.mjs');
    await fs.writeFile(file, `export default { contractRecord: ${JSON.stringify(RECORD)} };\n`);

    expect(await registryHash(file)).toBe(0);

    expect(logSpy).toHaveBeenCalledWith(EXPECTED_HASH);
  });
});
