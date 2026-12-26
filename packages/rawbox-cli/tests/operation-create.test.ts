import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';

import { addOperationSignatureToRegistryFile, createOperation } from '../src/commands/operation/create.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = path.join(__dirname, 'temp-operation-create-test');
const originalCwd = process.cwd();

const REGISTRY_SOURCE = `export const contractRecord = {} as const;\n`;

let messageList: string[];
let exitCode: number | undefined;

function captureLog() {
  return vi.fn((...args: unknown[]) => {
    messageList.push(args.map(String).join(' '));
  });
}

function reported(): string {
  return messageList.join('\n').replace(/\[[0-9;]*m/g, '');
}

async function makePlugin(label: string, withOperationsDir: boolean): Promise<string> {
  const pluginDir = path.join(tempDir, label);
  await fs.mkdir(path.join(pluginDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(pluginDir, 'src', 'contract-registry.ts'), REGISTRY_SOURCE);
  if (withOperationsDir) {
    await fs.mkdir(path.join(pluginDir, 'src', 'operations'));
  }
  process.chdir(pluginDir);
  return pluginDir;
}

beforeEach(async () => {
  messageList = [];
  exitCode = undefined;
  vi.spyOn(p.log, 'error').mockImplementation(captureLog());
  vi.spyOn(p.log, 'warn').mockImplementation(captureLog());
  vi.spyOn(p.log, 'info').mockImplementation(captureLog());
  await fs.rm(tempDir, { recursive: true, force: true });
  await fs.mkdir(tempDir, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('operation create', () => {
  it('stops when no contract registry is found', async () => {
    process.chdir(tempDir);

    exitCode = await createOperation({ name: 'sum-numbers' });

    expect(exitCode).toBe(1);
    expect(reported()).not.toContain('Found registry file');
  });

  it('rejects an operation name that is not kebab-case, writing nothing', async () => {
    const pluginDir = await makePlugin('bad-name', true);

    exitCode = await createOperation({ name: '../escaped' });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('kebab-case');
    expect(await fs.readdir(path.join(pluginDir, 'src', 'operations'))).toEqual([]);
    expect(await fs.readdir(path.join(pluginDir, 'src'))).toEqual(['contract-registry.ts', 'operations']);
  });

  it('imports the registry relative to where the definition lands', async () => {
    const nestedDir = await makePlugin('nested', true);
    exitCode = await createOperation({ name: 'sum-numbers' });
    const nested = await fs.readFile(
      path.join(nestedDir, 'src', 'operations', 'sum-numbers.definition.ts'),
      'utf-8',
    );
    expect(nested).toContain(`from '../contract-registry.js'`);

    const flatDir = await makePlugin('flat', false);
    exitCode = await createOperation({ name: 'sum-numbers' });
    const flat = await fs.readFile(path.join(flatDir, 'src', 'sum-numbers.definition.ts'), 'utf-8');
    expect(flat).toContain(`from './contract-registry.js'`);

    expect(exitCode).toBe(0);
  });

  it('refuses to overwrite an existing definition file', async () => {
    const pluginDir = await makePlugin('twice', true);
    const definitionPath = path.join(pluginDir, 'src', 'operations', 'sum-numbers.definition.ts');
    await fs.writeFile(definitionPath, '// edited by hand\n');

    exitCode = await createOperation({ name: 'sum-numbers' });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('already exists');
    expect(await fs.readFile(definitionPath, 'utf-8')).toBe('// edited by hand\n');
  });
});

describe('operation create — registering the signature', () => {
  it('adds the definition to the registry record, names the camelCase export, and reports success', async () => {
    const pluginDir = await makePlugin('registers', true);

    exitCode = await createOperation({ name: 'sum-numbers' });

    expect(exitCode).toBe(0);
    const registry = await fs.readFile(path.join(pluginDir, 'src', 'contract-registry.ts'), 'utf-8');
    expect(registry).toContain('"./operations/sum-numbers.definition.js": {');
    expect(registry).toContain('description: "New operation: sum-numbers",');
    const definition = await fs.readFile(path.join(pluginDir, 'src', 'operations', 'sum-numbers.definition.ts'), 'utf-8');
    expect(definition).toContain('const sumNumbersDefinition = createOperationDefinition(');
    expect(definition).toContain(`'./operations/sum-numbers.definition.js'`);
  });

  it('warns, and still succeeds, when the registry already has the key', async () => {
    const pluginDir = await makePlugin('already-registered', false);
    await fs.writeFile(
      path.join(pluginDir, 'src', 'contract-registry.ts'),
      `export const contractRecord = { './sum-numbers.definition.js': {} } as const;\n`,
    );

    exitCode = await createOperation({ name: 'sum-numbers' });

    expect(exitCode).toBe(0);
    expect(reported()).toContain('Signature for ./sum-numbers.definition.js was already present in registry.');
  });

  it('writes the definition but warns when the registry has no operations record', async () => {
    const pluginDir = await makePlugin('unregisterable', false);
    await fs.writeFile(path.join(pluginDir, 'src', 'contract-registry.ts'), 'export const other = 1;\n');

    exitCode = await createOperation({ name: 'sum-numbers' });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('Could not find operations record variable inside registry file to append signature.');
    await expect(fs.access(path.join(pluginDir, 'src', 'sum-numbers.definition.ts'))).resolves.toBeUndefined();
  });

  it('finds the registry in the root of the plugin directory too', async () => {
    const pluginDir = path.join(tempDir, 'root-registry');
    await fs.mkdir(pluginDir, { recursive: true });
    await fs.writeFile(path.join(pluginDir, 'contracts-registry.ts'), REGISTRY_SOURCE);
    process.chdir(pluginDir);

    exitCode = await createOperation({ name: 'a-b' });

    expect(exitCode).toBe(0);
    expect(reported()).toContain(`Found registry file at: ${path.join(pluginDir, 'contracts-registry.ts')}`);
    await expect(fs.access(path.join(pluginDir, 'a-b.definition.ts'))).resolves.toBeUndefined();
  });
});

describe('addOperationSignatureToRegistryFile', () => {
  async function registryWith(source: string): Promise<string> {
    const file = path.join(tempDir, 'registry.ts');
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(file, source);
    return file;
  }

  it.each([
    ['a top-level variable', 'export const operationsRecord = {} as const;\n'],
    ['a plain object variable', 'export const operationsRecord = {};\n'],
    ['a property of another object', 'export default { name: "x", contractRecord: {} };\n'],
  ])('registers into %s', async (_label, source) => {
    const file = await registryWith(source);

    expect(addOperationSignatureToRegistryFile(file, 'op', './op.definition.js')).toBe('success');

    expect(await fs.readFile(file, 'utf-8')).toContain('"./op.definition.js": {');
  });

  it.each([`"./op.definition.js"`, `'./op.definition.js'`])('reports exists, leaving the file untouched, for the key %s', async (quotedKey) => {
    const source = `export const contractRecord = { ${quotedKey}: {} } as const;\n`;
    const file = await registryWith(source);

    expect(addOperationSignatureToRegistryFile(file, 'op', './op.definition.js')).toBe('exists');

    expect(await fs.readFile(file, 'utf-8')).toBe(source);
  });

  it('reports not_found, leaving the file untouched, when no record exists or it is not an object literal', async () => {
    const source = 'export const contractRecord = makeRecord();\nexport const other = {};\n';
    const file = await registryWith(source);

    expect(addOperationSignatureToRegistryFile(file, 'op', './op.definition.js')).toBe('not_found');

    expect(await fs.readFile(file, 'utf-8')).toBe(source);
  });
});
