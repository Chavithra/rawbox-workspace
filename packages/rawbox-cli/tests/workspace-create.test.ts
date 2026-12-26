import {
  describe,
  it,
  expect,
  afterAll,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '@clack/prompts';
import YAML from 'yaml';

import { createWorkspace } from '../src/commands/workspace/create.js';
import { verifyWorkflow } from '../src/commands/workflow/verify.js';
import { verifyWorkspace } from '../src/commands/workspace/verify.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = path.join(__dirname, 'temp-create-test');
const originalCwd = process.cwd();

// ---------------------------------------------------------------------------
// What these tests are for
//
// The generators are the first Rawbox document most people will ever read, so
// the bar is not "it emits something parseable": a fresh scaffold **verifies
// with no edits**, and the comments that justify emitting YAML over JSON
// actually survive into the file.
//
// Both are asserted by driving the real `workflow verify` / `workspace verify`
// over the generated tree rather than by re-checking the shape the generator
// just wrote — a structural assertion cannot tell a valid document from one
// that merely looks like the fixtures.
// ---------------------------------------------------------------------------

/** Text reported by the verify commands, and whether they failed. */
let messageList: string[];
let exitCode: number | undefined;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function captureLog(): any {
  return vi.fn((...args: unknown[]) => {
    messageList.push(args.map(String).join(' '));
  });
}

beforeEach(() => {
  messageList = [];
  exitCode = undefined;
  vi.spyOn(p.log, 'error').mockImplementation(captureLog());
  vi.spyOn(p.log, 'warn').mockImplementation(captureLog());
  vi.spyOn(p.log, 'info').mockImplementation(captureLog());
  vi.spyOn(p.log, 'step').mockImplementation(captureLog());
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** All reported text, with ANSI colouring stripped. */
function reported(): string {
  return messageList.join('\n').replace(/\[[0-9;]*m/g, '');
}

function expectVerified(): void {
  expect(exitCode, reported()).toBe(0);
}

/** Comment lines of a YAML file, `#` and leading space stripped. */
function commentText(content: string): string {
  return content
    .split('\n')
    .filter((line) => line.trimStart().startsWith('#'))
    .map((line) => line.trimStart().slice(1).trim())
    .join('\n');
}

describe('workspace create — emits annotated YAML', () => {
  const workspaceDir = path.join(tempDir, 'my-workspace');
  const workspaceYamlPath = path.join(workspaceDir, 'workspace.yaml');
  const workflowPath = path.join(
    workspaceDir,
    'workflows',
    'launch.workflow.yaml',
  );

  beforeAll(async () => {
    await fs.mkdir(tempDir, { recursive: true });
    process.chdir(tempDir);
    // Passing `name` must not prompt: this is a non-interactive shell, and a
    // prompt would hang rather than fail.
    exitCode = await createWorkspace({ name: 'my-workspace' });
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('writes a workspace document carrying kind: Workspace', async () => {
    const parsed = YAML.parse(await fs.readFile(workspaceYamlPath, 'utf-8'));

    // `kind:` is not decoration — it is what workspace auto-discovery reads
    // when it walks up from a workflow, so a workspace emitted without it is
    // undiscoverable.
    expect(parsed.kind).toBe('Workspace');
    expect(parsed.name).toBe('my-workspace');
    expect(parsed.workflowPathList).toContain(
      './workflows/launch.workflow.yaml',
    );
  });

  it('writes a workflow: kind, formatVersion, storage, steps with step specifiers', async () => {
    const parsed = YAML.parse(await fs.readFile(workflowPath, 'utf-8'));

    expect(parsed.kind).toBe('Workflow');
    expect(parsed.formatVersion).toBe('1.0');
    expect(parsed.name).toBe('launch');

    // The resolved-model keys this generator used to emit. Asserted absent
    // rather than merely "authoring keys present", because emitting both would
    // satisfy every positive assertion while still failing `additionalProperties: false`.
    expect(parsed.dependencies).toBeUndefined();
    expect(parsed.stepList).toBeUndefined();
    expect(parsed.pluginPathList).toBeUndefined();
    expect(parsed.seedData).toBeUndefined();

    expect(parsed.storage.defaultStrategy).toEqual({
      name: 'lmdb-kv',
      valueSizeMax: 1900,
    });
    expect(Array.isArray(parsed.steps)).toBe(true);
  });

  it('gives every step a plugin and non-empty specifier', async () => {
    const parsed = YAML.parse(await fs.readFile(workflowPath, 'utf-8'));

    for (const step of parsed.steps) {
      expect(typeof step.plugin).toBe('string');
      expect(step.plugin.length).toBeGreaterThan(0);
      expect(typeof step.specifier).toBe('string');
      expect(step.specifier.length).toBeGreaterThan(0);
    }
    expect(parsed.steps.map((s: { plugin: string }) => s.plugin)).toContain(
      '@rawbox/rawbox-plugin-default',
    );
  });

  it('shows the shape an author is least likely to guess', async () => {
    const parsed = YAML.parse(await fs.readFile(workflowPath, 'utf-8'));

    // A control-flow step: `inputs:`/`errors:` but never `outputs:` — pins
    // FORMAT.md, "`steps`".
    const controlFlowStep = parsed.steps.find((step: { operation: string }) =>
      step.operation.startsWith('control-flow/'),
    );
    expect(controlFlowStep, 'no control-flow step was scaffolded').toBeDefined();
    expect(controlFlowStep.outputs).toBeUndefined();

    // Its inputs are storage keys, like every other step's — there is no
    // inline-literal form, see FORMAT.md, "Bindings" — and each
    // one it names is either seeded or written by another step's `outputs:`,
    // so every read has a writer.
    const writtenKeyList = parsed.steps.flatMap(
      (step: { outputs?: Record<string, string> }) =>
        Object.values(step.outputs ?? {}),
    );
    const seededKeyList = Object.keys(parsed.storage.keys).filter(
      (key) => parsed.storage.keys[key].seed !== undefined,
    );

    for (const binding of Object.values(controlFlowStep.inputs)) {
      expect(typeof binding).toBe('string');
      expect([...seededKeyList, ...writtenKeyList]).toContain(binding);
    }

    // The jump targets in particular are seeded keys — a constant declared
    // and bound by key, never written in place.
    expect(seededKeyList).toContain(controlFlowStep.inputs.thenLabel);
    expect(seededKeyList).toContain(controlFlowStep.inputs.elseLabel);
  });

  it('keeps the comments that are the reason for emitting YAML', async () => {
    // JSON forfeits comments, which is the whole basis on which YAML was
    // chosen. A generator that emitted comment-free YAML would pass every other
    // test here and deliver none of the benefit the decision was made for.
    const workflowComments = commentText(
      await fs.readFile(workflowPath, 'utf-8'),
    );
    expect(workflowComments).toContain('format v1.0');
    expect(workflowComments).toContain('keys[key].strategy ?? defaultStrategy');
    expect(workflowComments).toContain('workflow verify');

    const workspaceComments = commentText(
      await fs.readFile(workspaceYamlPath, 'utf-8'),
    );
    expect(workspaceComments).toContain('kind: Workspace');
  });

  it('passes `workflow verify` with no edits', async () => {
    // The only assertion here that can fail for a reason the structural checks
    // above cannot see: the scaffolded `operation:` values must exist in the
    // registry the declared package actually loads.
    process.chdir(workspaceDir);
    exitCode = await verifyWorkflow('./workflows/launch.workflow.yaml');
    process.chdir(tempDir);

    expectVerified();
    expect(reported()).toContain('Auto-discovered workspace');
  });

  it('passes `workspace verify` with no edits', async () => {
    process.chdir(workspaceDir);
    exitCode = await verifyWorkspace('./workspace.yaml');
    process.chdir(tempDir);

    expectVerified();
  });

  it('emits a `.gitignore` covering `.rawbox/` and local plugin build/install artifacts', async () => {
    const gitignore = await fs.readFile(
      path.join(workspaceDir, '.gitignore'),
      'utf-8',
    );
    expect(gitignore).toContain('.rawbox/');
    expect(gitignore).toContain('node_modules/');
    expect(gitignore).toContain('dist/');
    expect(gitignore).toContain('*.tsbuildinfo');
  });

  it('creates an empty `plugins/` folder with `.gitkeep`', async () => {
    const stat = await fs.stat(path.join(workspaceDir, 'plugins'));
    expect(stat.isDirectory()).toBe(true);
    await expect(
      fs.access(path.join(workspaceDir, 'plugins', '.gitkeep')),
    ).resolves.toBeUndefined();
  });

  it('scaffolds the bundled `.agents/skills/` by default and omits `rawbox-project-creation`', async () => {
    for (const skill of [
      'rawbox-workspace-creation',
      'rawbox-plugin-creation',
      'rawbox-operation-creation',
      'rawbox-workflow-creation',
      'rawbox-observability',
    ]) {
      await expect(
        fs.access(path.join(workspaceDir, '.agents', 'skills', skill, 'SKILL.md')),
      ).resolves.toBeUndefined();
    }
    await expect(
      fs.access(path.join(workspaceDir, '.agents', 'skills', 'rawbox-project-creation')),
    ).rejects.toThrow();
  });

  it('references `file:./plugins/` in workflow comments rather than `file:../../packages/`', async () => {
    const workflowText = await fs.readFile(workflowPath, 'utf-8');
    expect(workflowText).toContain('file:./plugins/my-plugin');
    expect(workflowText).not.toContain('file:../../packages/');
  });

  it('omits `.agents/skills/` when `skills: false` (`--no-skills`) is passed', async () => {
    exitCode = await createWorkspace({ name: 'no-skills-workspace', skills: false });
    await expect(
      fs.access(path.join(tempDir, 'no-skills-workspace', '.agents')),
    ).rejects.toThrow();
  });
});

describe('--registry — scaffolds a scoped .npmrc', () => {
  const registryTempDir = path.join(__dirname, 'temp-registry-test');

  // The exact file both scaffolds emit: a comment naming its origin, then the
  // scoped line — scoped so third-party packages keep resolving from npmjs.
  const EXPECTED_NPMRC =
    '# scaffolded by --registry; scoped, so third-party packages still come from npmjs\n' +
    '@rawbox:registry=http://localhost:4873\n';

  beforeAll(async () => {
    await fs.mkdir(registryTempDir, { recursive: true });
    process.chdir(registryTempDir);
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    await fs.rm(registryTempDir, { recursive: true, force: true });
  });

  it('workspace create --registry writes `.npmrc` beside workspace.yaml', async () => {
    exitCode = await createWorkspace({
      name: 'registry-workspace',
      registry: 'http://localhost:4873',
    });

    const workspaceDir = path.join(registryTempDir, 'registry-workspace');
    // Beside workspace.yaml — the location `workspace setup` copies it from.
    await expect(
      fs.access(path.join(workspaceDir, 'workspace.yaml')),
    ).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(workspaceDir, '.npmrc'), 'utf-8')).toBe(
      EXPECTED_NPMRC,
    );
  });

  it('workspace create without --registry writes no `.npmrc`', async () => {
    exitCode = await createWorkspace({ name: 'plain-workspace' });
    await expect(
      fs.access(path.join(registryTempDir, 'plain-workspace', '.npmrc')),
    ).rejects.toThrow();
  });

  it('rejects a non-http(s) --registry URL', async () => {
    exitCode = await createWorkspace({
      name: 'bad-registry-protocol-workspace',
      registry: 'ftp://localhost:4873',
    });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('--registry expects an http:// or https:// URL');
    await expect(
      fs.access(path.join(registryTempDir, 'bad-registry-protocol-workspace')),
    ).rejects.toThrow();
  });

  it('rejects a workspace name that is not kebab-case, writing nothing', async () => {
    exitCode = await createWorkspace({ name: '../escaped-workspace' });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('kebab-case');
    await expect(
      fs.access(path.join(registryTempDir, '..', 'escaped-workspace')),
    ).rejects.toThrow();
  });

  it('refuses to overwrite a workspace that already exists', async () => {
    exitCode = await createWorkspace({ name: 'twice-workspace' });
    const workspaceYamlPath = path.join(registryTempDir, 'twice-workspace', 'workspace.yaml');
    await fs.writeFile(workspaceYamlPath, '# edited by hand\n', 'utf-8');
    expect(exitCode).toBe(0);

    exitCode = await createWorkspace({ name: 'twice-workspace' });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('already exists');
    expect(await fs.readFile(workspaceYamlPath, 'utf-8')).toBe('# edited by hand\n');
  });
});

describe('workspace create — skipped and failing workflow paths', () => {
  const stagingDir = path.join(__dirname, 'temp-create-flow-test');

  beforeAll(async () => {
    await fs.mkdir(stagingDir, { recursive: true });
    process.chdir(stagingDir);
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    await fs.rm(stagingDir, { recursive: true, force: true });
  });

  it('skips a workflow path that escapes the workspace, with a warning, and writes the rest', async () => {
    exitCode = await createWorkspace({
      name: 'skip-workspace',
      workflows: ['../escape.workflow.yaml', './workflows/kept.workflow.yaml'],
    });

    expect(exitCode).toBe(0);
    expect(reported()).toContain('Skipped "../escape.workflow.yaml": it resolves outside the workspace directory');
    await expect(fs.access(path.join(stagingDir, 'escape.workflow.yaml'))).rejects.toThrow();
    const kept = await fs.readFile(path.join(stagingDir, 'skip-workspace', 'workflows', 'kept.workflow.yaml'), 'utf-8');
    expect(kept).toContain('name: kept');
  });

  it('reports a generation failure, rolls back workspace.yaml, and allows retry', async () => {
    exitCode = await createWorkspace({
      name: 'failing-workspace',
      // The second entry needs a directory where the first one wrote a file.
      workflows: ['./a.workflow.yaml', './a.workflow.yaml/b.workflow.yaml'],
    });

    expect(exitCode).toBe(1);
    expect(reported()).toMatch(/Error generating workspace: /);
    const failingDir = path.join(stagingDir, 'failing-workspace');
    await expect(fs.access(path.join(failingDir, 'workspace.yaml'))).rejects.toThrow();
    await expect(fs.access(failingDir)).rejects.toThrow();

    exitCode = await createWorkspace({ name: 'failing-workspace' });
    expect(exitCode, reported()).toBe(0);
  });

  it('rolls back scaffolded files while preserving pre-existing entries in targetDir', async () => {
    const preExistingDir = path.join(stagingDir, 'preexisting-workspace');
    await fs.mkdir(preExistingDir, { recursive: true });
    await fs.writeFile(path.join(preExistingDir, 'keep.txt'), 'mine', 'utf-8');

    exitCode = await createWorkspace({
      name: 'preexisting-workspace',
      workflows: ['./a.workflow.yaml', './a.workflow.yaml/b.workflow.yaml'],
    });

    expect(exitCode).toBe(1);
    expect(await fs.readdir(preExistingDir)).toEqual(['keep.txt']);
    expect(await fs.readFile(path.join(preExistingDir, 'keep.txt'), 'utf-8')).toBe('mine');

    exitCode = await createWorkspace({ name: 'preexisting-workspace' });
    expect(exitCode, reported()).toBe(0);
    expect(await fs.readFile(path.join(preExistingDir, 'keep.txt'), 'utf-8')).toBe('mine');
  });
});

describe('workspace create --template multi-process', () => {
  const mpTempDir = path.join(__dirname, 'temp-create-mp-test');
  const workspaceDir = path.join(mpTempDir, 'mp-workspace');
  const workspaceYamlPath = path.join(workspaceDir, 'workspace.yaml');
  const producerPath = path.join(workspaceDir, 'workflows', 'producer.workflow.yaml');
  const guardPath = path.join(workspaceDir, 'workflows', 'guard.workflow.yaml');
  let mpExitCode: number | undefined;
  let mpReported = '';

  beforeAll(async () => {
    await fs.mkdir(mpTempDir, { recursive: true });
    process.chdir(mpTempDir);
    mpExitCode = await createWorkspace({ name: 'mp-workspace', template: 'multi-process' });
    mpReported = reported();
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    await fs.rm(mpTempDir, { recursive: true, force: true });
  });

  it('lists producer and guard workflows in workspace.yaml', async () => {
    expect(mpExitCode, mpReported).toBe(0);
    const parsed = YAML.parse(await fs.readFile(workspaceYamlPath, 'utf-8'));

    expect(parsed.kind).toBe('Workspace');
    expect(parsed.name).toBe('mp-workspace');
    expect(parsed.workflowPathList).toEqual([
      './workflows/producer.workflow.yaml',
      './workflows/guard.workflow.yaml',
    ]);
  });

  it('writes valid annotated producer and guard workflow documents', async () => {
    const producerText = await fs.readFile(producerPath, 'utf-8');
    const guardText = await fs.readFile(guardPath, 'utf-8');
    const producer = YAML.parse(producerText);
    const guard = YAML.parse(guardText);

    expect(producer.kind).toBe('Workflow');
    expect(producer.formatVersion).toBe('1.0');
    expect(producer.name).toBe('producer');
    expect(producer.storage.keys.reading).toEqual({ seed: 0, maxAgeMs: 4000 });

    expect(guard.kind).toBe('Workflow');
    expect(guard.formatVersion).toBe('1.0');
    expect(guard.name).toBe('guard');
    expect(guard.storage.keys.reading).toEqual({ workflow: 'producer' });
    expect(guard.storage.keys.alarm_active).toEqual({ seed: false, maxAgeMs: 4000 });

    for (const doc of [producer, guard]) {
      for (const step of doc.steps) {
        expect(step.plugin).toBe('@rawbox/rawbox-plugin-default');
        expect(step.specifier).toBe('^0.1.0');
        if (step.operation.startsWith('control-flow/')) {
          expect(step.outputs).toBeUndefined();
        }
      }
    }

    expect(commentText(producerText)).toContain('maxAgeMs');
    expect(commentText(producerText)).toContain('--resume');
    expect(commentText(guardText)).toContain('cross-workflow read');
    expect(commentText(guardText)).toContain('runs explain');
  });

  it('passes `workspace verify` and `workflow verify` for both workflows with no edits', async () => {
    process.chdir(workspaceDir);
    exitCode = await verifyWorkspace('./workspace.yaml');
    expectVerified();

    exitCode = await verifyWorkflow('./workflows/producer.workflow.yaml');
    expectVerified();

    exitCode = await verifyWorkflow('./workflows/guard.workflow.yaml');
    expectVerified();
    process.chdir(mpTempDir);
  });

  it('rejects combining --template multi-process with --workflows without creating files', async () => {
    exitCode = await createWorkspace({
      name: 'mp-conflict-workspace',
      template: 'multi-process',
      workflows: ['./workflows/a.workflow.yaml'],
    });

    expect(exitCode).toBe(1);
    expect(reported()).toContain('cannot be combined with `--workflows`');
    await expect(
      fs.access(path.join(mpTempDir, 'mp-conflict-workspace')),
    ).rejects.toThrow();
  });
});
