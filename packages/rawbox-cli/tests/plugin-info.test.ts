import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDependencyEnvDir, resolvePluginLockEntries } from '@rawbox/runner';

import { pluginInfo } from '../src/commands/plugin/info.js';
import { clearTranscript, reported } from './clack-transcript.js';

vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-plugin-info-test');

// ---------------------------------------------------------------------------
// Harness
//
// `plugin info` reports through `@clack/prompts` and returns its exit code;
// each call stores it in `exitCode`, which keeps "what was reported" separable
// from "whether it failed".
// ---------------------------------------------------------------------------

let exitCode: number | undefined;

beforeEach(() => {
  clearTranscript();
  exitCode = undefined;
});

function expectFailed(): void {
  expect(exitCode, reported()).toBe(1);
}

function expectPassed(): void {
  expect(exitCode, reported()).toBe(0);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FAKE_PLUGIN = 'rawbox-plugin-fake';
const FAKE_PLUGIN_VERSION = '1.4.2';

/**
 * Installs a minimal plugin package into
 * `<directory>/.rawbox/node_modules`.
 *
 * `plugin info` resolves `<package>/contract-registry` with `createRequire`
 * rooted at the workspace's *target folder* — `<workspace directory>/.rawbox`
 * by default, since none of these fixture workspaces declare `targetFolder:`
 * (rawbox-cli README, "Workspace Initialization (`workspace setup`)") — so a hand-built `node_modules` entry has to
 * live there to exercise the real resolution path, without depending on any
 * package in this repo having been built first.
 *
 * The contracts are plain JSON Schema objects: the schemas are defined over the
 * parsed data model and a `contractRecord` is hashed as data, so nothing here
 * needs TypeBox at authoring time.
 */
async function installFakePlugin(
  directory: string,
  version: string = FAKE_PLUGIN_VERSION,
  baseDir: string = path.join(directory, '.rawbox'),
): Promise<void> {
  const packageDir = path.join(baseDir, 'node_modules', FAKE_PLUGIN);
  await fs.mkdir(packageDir, { recursive: true });

  await fs.writeFile(
    path.join(packageDir, 'package.json'),
    JSON.stringify(
      {
        name: FAKE_PLUGIN,
        version,
        type: 'module',
        keywords: ['rawbox-plugin'],
        exports: { './contract-registry': './contract-registry.js' },
      },
      null,
      2,
    ),
    'utf-8',
  );

  const registrySource = `
const contractRecord = {
  './time/sleep.definition.js': {
    type: 'operation',
    description: 'Pauses execution',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'number', minimum: 0 } },
      required: ['ms'],
    },
    outputSchema: {
      type: 'object',
      properties: { timestamp: { type: 'number' } },
    },
    errorSchema: { type: 'object', properties: { message: { type: 'string' } } },
    version: '1.0.0',
  },
  './control-flow/halt.definition.js': {
    type: 'control-flow',
    description: 'Stops the run',
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    },
    errorSchema: { type: 'object', properties: { message: { type: 'string' } } },
    version: '1.0.0',
  },
};

export default {
  contractRecord,
  contractRegistryPath: import.meta.url,
};
`.trimStart();

  await fs.writeFile(
    path.join(packageDir, 'contract-registry.js'),
    registrySource,
    'utf-8',
  );
}

interface Scenario {
  directory: string;
  workspacePath: string;
  workflowPath: string;
}

/** Builds `<root>/<name>/{workspace.yaml,workflows/main.yaml}`. */
async function makeScenario(
  name: string,
  options: { workflowYaml: string; workspaceYaml?: string },
): Promise<Scenario> {
  const directory = path.join(rootDir, name);
  const workflowDir = path.join(directory, 'workflows');
  await fs.mkdir(workflowDir, { recursive: true });

  const workspacePath = path.join(directory, 'workspace.yaml');
  const workflowPath = path.join(workflowDir, 'main.yaml');

  await fs.writeFile(
    workspacePath,
    (
      options.workspaceYaml ??
      `
kind: Workspace
name: plugin-info-test-workspace
workflowPathList:
  - ./workflows/main.yaml
`
    ).trim(),
    'utf-8',
  );
  await fs.writeFile(workflowPath, options.workflowYaml.trim(), 'utf-8');

  return { directory, workspacePath, workflowPath };
}

const KV_STORAGE = `
storage:
  defaultStrategy:
    name: lmdb-kv
    valueSizeMax: 1900
  keys:
    sleep_ms:
      seed: 500
    halt_reason:
      seed: done
`.trim();

/**
 * Three steps over one plugin: `time/sleep` twice and `control-flow/halt` once.
 * The duplication is deliberate — it is what proves the report counts *steps*
 * but lists *distinct* operations.
 */
function workflowYaml(pluginName: string = FAKE_PLUGIN): string {
  return `
kind: Workflow
formatVersion: "1.0"
name: sleep-workflow
${KV_STORAGE}
steps:
  - label: first-sleep
    plugin: ${pluginName}
    specifier: "^1.0.0"
    operation: time/sleep
    inputs:
      ms: sleep_ms
    outputs:
      timestamp: slept_at
  - label: second-sleep
    plugin: ${pluginName}
    specifier: "^1.0.0"
    operation: time/sleep
    inputs:
      ms: sleep_ms
    outputs:
      timestamp: slept_again_at
  - label: stop
    plugin: ${pluginName}
    specifier: "^1.0.0"
    operation: control-flow/halt
    inputs:
      reason: halt_reason
`;
}

/** Reads the registry hash the way the command does, for lock fixtures. */
async function actualRegistryHash(workspaceDirectory: string): Promise<string> {
  const result = await resolvePluginLockEntries([
    {
      plugin: FAKE_PLUGIN,
      specifier: '^1.0.0',
      resolveFrom: path.join(workspaceDirectory, '.rawbox'),
    },
  ]);
  if (result.isErr()) {
    throw new Error(`fixture could not resolve the fake plugin: ${result.error}`);
  }
  const entry = result.value[0];
  if (!entry) throw new Error('fixture resolved no entry');
  return entry.registryHash;
}

/** Writes a lock with one entry per package, at the `^1.0.0` specifier {@link workflowYaml} declares. */
async function writeLock(
  workspaceDirectory: string,
  plugins: Record<string, { resolved: string; registryHash: string }>,
): Promise<void> {
  const dependencies = Object.fromEntries(
    Object.entries(plugins).map(([name, entry]) => [name, { '^1.0.0': entry }]),
  );
  await fs.writeFile(
    path.join(workspaceDirectory, 'rawbox.lock'),
    JSON.stringify({ version: '1', dependencies }, null, 2),
    'utf-8',
  );
}

beforeAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('plugin info — installed package with a matching lock', () => {
  it('reports specifier, resolved version, status, hash and lock agreement', async () => {
    const scenario = await makeScenario('installed-matching-lock', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);
    const hash = await actualRegistryHash(scenario.directory);
    await writeLock(scenario.directory, {
      [FAKE_PLUGIN]: { resolved: FAKE_PLUGIN_VERSION, registryHash: hash },
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    const output = reported();

    expect(output).toContain(`Package:       ${FAKE_PLUGIN}`);
    // The specifier the workflow asked for, and what npm actually gave it.
    expect(output).toContain('^1.0.0');
    expect(output).toContain(`(resolved: ${FAKE_PLUGIN_VERSION})`);
    expect(output).toContain('✅ Installed & Compiled');
    expect(output).toContain(hash.slice(0, 12));
    expect(output).toContain('rawbox.lock: ✅ matches');
  });

  it('names the operations the workflow actually references', async () => {
    const scenario = await makeScenario('operation-names', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);

    exitCode = await pluginInfo(scenario.workflowPath, {
      workspace: scenario.workspacePath,
    });

    expectPassed();
    const output = reported();

    // Three steps, two distinct operations — the whole point of the column.
    expect(output).toContain('3 steps referenced');
    expect(output).toContain('time/sleep');
    expect(output).toContain('control-flow/halt');
    // Listed once each despite `time/sleep` being used twice.
    expect(output.match(/time\/sleep ✅/g)).toHaveLength(1);
  });

  it('marks a referenced operation the registry does not provide', async () => {
    const scenario = await makeScenario('operation-missing', {
      workflowYaml: `
kind: Workflow
formatVersion: "1.0"
name: typo-workflow
${KV_STORAGE}
steps:
  - label: typo
    plugin: ${FAKE_PLUGIN}
    specifier: "^1.0.0"
    operation: time/slep
    inputs:
      ms: sleep_ms
`,
    });
    await installFakePlugin(scenario.directory);

    exitCode = await pluginInfo(scenario.workflowPath);

    // The package resolves perfectly; the operation does not exist. Reporting
    // this as success is the exact failure mode the command exists to prevent.
    expectFailed();
    const output = reported();
    expect(output).toContain('time/slep ❌ not in registry');
    expect(output).toContain(`Plugin "${FAKE_PLUGIN}" (^1.0.0) has no operation "time/slep"`);
    // The actionable half: the contract keys that do exist.
    expect(output).toContain('./time/sleep.definition.js');
    expect(output).toContain('./control-flow/halt.definition.js');
  });
});

describe('plugin info — declared but not installed', () => {
  it('reports the package as unavailable and says how to install it', async () => {
    const scenario = await makeScenario('not-installed', {
      workflowYaml: workflowYaml(),
    });
    // Deliberately no `installFakePlugin` — nothing is in `node_modules`.

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    const output = reported();

    expect(output).toContain(`Package:       ${FAKE_PLUGIN}`);
    expect(output).toContain('(resolved: not installed)');
    expect(output).toContain('❌ Unavailable');
    expect(output).toContain(`Plugin "${FAKE_PLUGIN}" could not be resolved from`);
    expect(output).toContain('npx rawbox-cli workspace setup');
    expect(output).toContain('1 plugin(s) unavailable');
  });

  it('still names the operations the workflow references', async () => {
    const scenario = await makeScenario('not-installed-operations', {
      workflowYaml: workflowYaml(),
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    const output = reported();
    // An author diagnosing a failed install still needs to see what the
    // workflow wanted from the package.
    expect(output).toContain('3 steps referenced');
    expect(output).toContain('time/sleep');
    expect(output).toContain('control-flow/halt');
    // Without a loaded registry there is nothing to check them against, so
    // they must not be reported as missing.
    expect(output).not.toContain('not in registry');
  });

  it('surfaces what the lock recorded for a package that is now absent', async () => {
    const scenario = await makeScenario('not-installed-but-locked', {
      workflowYaml: workflowYaml(),
    });
    await writeLock(scenario.directory, {
      [FAKE_PLUGIN]: { resolved: '9.9.9', registryHash: 'a'.repeat(64) },
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    const output = reported();
    expect(output).toContain('rawbox.lock records 9.9.9');
    expect(output).toContain('nothing is installed to compare it with');
  });
});

describe('plugin info — a plugin with its own typebox', () => {
  it('flags the version difference in the block and explains it below, without failing', async () => {
    const scenario = await makeScenario('own-typebox', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);
    const typeboxDir = path.join(
      scenario.directory, '.rawbox', 'node_modules', FAKE_PLUGIN, 'node_modules', 'typebox',
    );
    await fs.mkdir(typeboxDir, { recursive: true });
    await fs.writeFile(
      path.join(typeboxDir, 'package.json'),
      JSON.stringify({ name: 'typebox', version: '0.0.1', main: 'index.js' }),
      'utf-8',
    );
    await fs.writeFile(path.join(typeboxDir, 'index.js'), '', 'utf-8');

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    expect(reported()).toMatch(/Typebox: +ℹ️ version note — see below[\s\S]*0\.0\.1/);
  });
});

describe('plugin info — rawbox.lock', () => {
  it('treats a mismatch as a hard error naming the package', async () => {
    const scenario = await makeScenario('lock-mismatch', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);
    const hash = await actualRegistryHash(scenario.directory);
    await writeLock(scenario.directory, {
      [FAKE_PLUGIN]: { resolved: '1.0.0', registryHash: 'b'.repeat(64) },
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    const output = reported();

    expect(output).toContain('rawbox.lock: ❌ MISMATCH');
    expect(output).toContain(`rawbox.lock mismatch for plugin "${FAKE_PLUGIN}"`);
    // Both sides of the comparison, in full, so the author can act on them.
    expect(output).toContain('b'.repeat(64));
    expect(output).toContain(hash);
    expect(output).toContain('npx rawbox-cli workflow lock');
    // The package itself resolved fine; only the integrity check failed.
    expect(output).toContain('✅ Installed & Compiled');
    expect(output).toContain('1 rawbox.lock mismatch(es)');
  });

  it('treats an absent lock as unlocked, not as an error', async () => {
    const scenario = await makeScenario('lock-absent', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);
    // No `rawbox.lock` is written: resolve whatever is installed.

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    const output = reported();

    expect(output).toContain('rawbox.lock: absent — unlocked, no integrity guarantee');
    expect(output).toContain('✅ Installed & Compiled');
    // Reported as the development default it is, with the remedy offered.
    expect(output).toContain('no integrity guarantee');
    expect(output).toContain('npx rawbox-cli workflow lock');
  });

  it('treats a present lock with no entry for the package as unlocked', async () => {
    const scenario = await makeScenario('lock-partial', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);
    // A lock covering only some other package: a partially locked workspace
    // stays usable, so this package is simply unlocked.
    await writeLock(scenario.directory, {
      'rawbox-plugin-other': { resolved: '2.0.0', registryHash: 'c'.repeat(64) },
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    expect(reported()).toContain('no entry — this package is unlocked');
  });

  it('treats a corrupt lock as an error rather than as unlocked', async () => {
    const scenario = await makeScenario('lock-corrupt', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);
    await fs.writeFile(
      path.join(scenario.directory, 'rawbox.lock'),
      '{ "version": "1", "plugins": { "x": { "resolved": 12 } } }',
      'utf-8',
    );

    exitCode = await pluginInfo(scenario.workflowPath);

    // Downgrading a corrupt lock to "unlocked" would turn an integrity failure
    // into a clean report.
    expectFailed();
    const output = reported();
    expect(output).toContain('rawbox.lock');
    expect(output).toContain('npx rawbox-cli workflow lock');
    expect(output).not.toContain('✅ Installed & Compiled');
  });
});

describe('plugin info — workspace location', () => {
  it('auto-discovers the workspace by `kind: Workspace` with no flag', async () => {
    const scenario = await makeScenario('auto-discovery', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    const output = reported();
    expect(output).toContain('Auto-discovered workspace');
    expect(output).toContain(scenario.workspacePath);
  });

  it('refuses to guess when one directory holds several workspace documents', async () => {
    const scenario = await makeScenario('ambiguous', {
      workflowYaml: workflowYaml(),
    });
    // `discoverWorkspace` prefers a candidate whose `workflowPathList` names
    // this workflow, so a second candidate that stays silent on the workflow
    // (as `makeScenario`'s default `workspace.yaml` does not) would not
    // reproduce ambiguity — it would just lose the tie-break. Listing the
    // same workflow here keeps both candidates tied, which is the case this
    // test means to cover.
    await fs.writeFile(
      path.join(scenario.directory, 'other-workspace.yaml'),
      'kind: Workspace\nname: second\nworkflowPathList:\n  - ./workflows/main.yaml\n',
      'utf-8',
    );

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    const output = reported();
    expect(output).toContain('Several workspace documents were found');
    expect(output).toContain('--workspace');
  });

  it('reports without a workspace when there is none, resolving from the cwd and checking no lock', async () => {
    const scenario = await makeScenario('no-workspace', {
      workflowYaml: workflowYaml(),
    });
    await fs.rm(scenario.workspacePath);

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    const output = reported();
    expect(output).toContain('No "kind: Workspace" document found in:');
    expect(output).toContain(`  - ${path.dirname(scenario.workflowPath)}`);
    expect(output).toContain('Pass --workspace <file> to include it.');
    expect(output).toContain('rawbox.lock: not located');
    expect(output).toContain(`could not be resolved from "${process.cwd()}"`);
    expect(output).not.toContain('Env:');
  });

  it('honours an explicit --workspace over discovery', async () => {
    const scenario = await makeScenario('explicit-workspace', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);

    exitCode = await pluginInfo(scenario.workflowPath, {
      workspace: scenario.workspacePath,
    });

    expectPassed();
    const output = reported();
    expect(output).toContain('✅ Installed & Compiled');
    // Discovery never ran.
    expect(output).not.toContain('Auto-discovered workspace');
  });

  it('prints the env directory computed for each step `(plugin, specifier)`', async () => {
    const scenario = await makeScenario('env-display', {
      workflowYaml: workflowYaml(),
    });
    await installFakePlugin(scenario.directory);

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    const envDir = resolveDependencyEnvDir(
      path.join(scenario.directory, '.rawbox'),
      { plugin: FAKE_PLUGIN, specifier: '^1.0.0' },
      scenario.directory,
    );
    expect(path.dirname(envDir)).toBe(path.join(scenario.directory, '.rawbox', 'envs'));
    expect(reported()).toContain(`Env:           ${envDir}`);
  });

  it('renders two distinct blocks with distinct Env paths when one workflow uses two specifiers of the same plugin', async () => {
    const scenario = await makeScenario('multi-specifier-display', {
      workflowYaml: `
kind: Workflow
formatVersion: "1.0"
name: multi-specifier-workflow
${KV_STORAGE}
steps:
  - label: first-sleep
    plugin: ${FAKE_PLUGIN}
    specifier: "^1.0.0"
    operation: time/sleep
    inputs:
      ms: sleep_ms
    outputs:
      timestamp: slept_at
  - label: stop
    plugin: ${FAKE_PLUGIN}
    specifier: "^2.0.0"
    operation: control-flow/halt
    inputs:
      reason: halt_reason
`,
    });
    const targetFolder = path.join(scenario.directory, '.rawbox');
    const envV1 = resolveDependencyEnvDir(
      targetFolder,
      { plugin: FAKE_PLUGIN, specifier: '^1.0.0' },
      scenario.directory,
    );
    const envV2 = resolveDependencyEnvDir(
      targetFolder,
      { plugin: FAKE_PLUGIN, specifier: '^2.0.0' },
      scenario.directory,
    );
    await installFakePlugin(scenario.directory, '1.0.0', envV1);
    await installFakePlugin(scenario.directory, '2.0.0', envV2);

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    expect(envV1).not.toBe(envV2);

    const output = reported();
    expect(output).toContain(`Env:           ${envV1}`);
    expect(output).toContain(`Env:           ${envV2}`);
    expect(output).toContain('^1.0.0');
    expect(output).toContain('^2.0.0');
    expect(output).toContain('time/sleep ✅');
    expect(output).toContain('control-flow/halt ✅');
  });

  it('reports unavailable and exits 1 when a plugin outside its env fails the specifier check', async () => {
    const scenario = await makeScenario('specifier-mismatch', {
      workflowYaml: workflowYaml().replace('"^1.0.0"', '"^2.0.0"'),
    });
    await installFakePlugin(scenario.directory, '1.0.0');

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    expect(reported()).toContain('Unavailable');
    expect(reported()).toContain('1.0.0');
    expect(reported()).toContain('^2.0.0');
  });

  it('warns and exits 0 when an uncomparable specifier resolves outside its env', async () => {
    const scenario = await makeScenario('specifier-uncomparable-warn', {
      workflowYaml: workflowYaml().replace('"^1.0.0"', '"latest"'),
    });
    await installFakePlugin(scenario.directory, '1.0.0');

    exitCode = await pluginInfo(scenario.workflowPath);

    expectPassed();
    expect(reported()).toContain('Warning:       ⚠️ specifier not verified — see below');
    expect(reported()).toContain('cannot be checked against specifier "latest"');
  });

  it('prints no env directory for a workflow declaring no dependencies', async () => {
    const scenario = await makeScenario('env-display-empty', {
      workflowYaml: `
kind: Workflow
formatVersion: "1.0"
name: empty-workflow
${KV_STORAGE}
steps: []
`,
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expect(reported()).toContain('declares no plugins');
    expect(reported()).not.toContain('Env:');
  });
});

describe('plugin info — document faults', () => {
  it('reports a workflow file that cannot be read', async () => {
    const absent = path.join(rootDir, 'absent.yaml');

    exitCode = await pluginInfo(absent);

    expectFailed();
    expect(reported()).toContain(`Failed to report plugins for workflow "${absent}": ENOENT`);
  });

  it('reports a document that does not parse without calling it a schema error', async () => {
    const scenario = await makeScenario('unparsable-document', { workflowYaml: 'steps: [' });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    expect(reported()).toContain(`Failed to parse "${scenario.workflowPath}" as YAML`);
    expect(reported()).not.toContain('schema is invalid');
  });

  it('rejects a document with no `kind:`, naming the line to add', async () => {
    const scenario = await makeScenario('no-kind-document', {
      workflowYaml: `
name: legacy
pluginPathList:
  - some-plugin
stepList: []
`,
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    expect(reported()).toContain('is not a Rawbox workflow document');
    expect(reported()).toContain('kind: Workflow');
  });

  it('rejects a workflow carrying a top-level `dependencies:` field', async () => {
    const scenario = await makeScenario('rejected-top-level-dependencies', {
      workflowYaml: `
kind: Workflow
formatVersion: "1.0"
name: legacy-dependencies
dependencies:
  ${FAKE_PLUGIN}: "^1.0.0"
${KV_STORAGE}
steps: []
`,
    });

    exitCode = await pluginInfo(scenario.workflowPath);

    expectFailed();
    expect(reported()).toContain('dependencies');
  });
});
