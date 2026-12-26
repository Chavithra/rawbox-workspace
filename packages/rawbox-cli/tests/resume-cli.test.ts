import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yargs from 'yargs';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';
import {
  CHECKPOINT_FORMAT,
  checkpointLocationFor,
  parseRunCheckpoint,
} from '@rawbox/runner';

import { runCommandDefinition, runWorkflowCommand } from '../src/commands/workflow/run.js';
import { readRegistryEntry, runsDirFor, RUN_STATUS } from '@rawbox/runner/observe';
import { clearTranscript, linesOf } from './clack-transcript.js';

vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const rootDir = path.join(__dirname, 'temp-resume-cli-test');

const PLUGIN_PACKAGE = '@rawbox/rawbox-plugin-default';
const PLUGIN_DIR = path.join(repoRoot, 'packages', 'rawbox-plugin-default');

let exitCode: number | undefined;

beforeEach(() => {
  exitCode = undefined;
  clearTranscript();
});

beforeAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterAll(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

describe('CLI --resume <runId>', () => {
  it('rejects combining --fresh and --resume', async () => {
    const parser = runCommandDefinition
      .builder(yargs([]))
      .fail(false)
      .exitProcess(false);

    await expect(
      Promise.resolve().then(() =>
        parser.parseAsync([
          'workflow.yaml',
          '--workspace-name',
          'scratch',
          '--fresh',
          '--resume',
          'run-123',
        ]),
      ),
    ).rejects.toThrow(/mutually exclusive/i);
  });

  it('rejects blank --resume runId in runWorkflowCommand', async () => {
    exitCode = await runWorkflowCommand(path.join(rootDir, 'missing.yaml'), {
      resume: '   ',
    });
    expect(exitCode).toBe(1);
    expect(linesOf('error')).toEqual([expect.stringContaining('Invalid --resume value')]);
  });

  it('rejects a --resume runId that is not a plain file name', async () => {
    exitCode = await runWorkflowCommand(path.join(rootDir, 'missing.yaml'), {
      resume: '../../outside',
    });
    expect(exitCode).toBe(1);
    expect(linesOf('error')).toEqual([expect.stringContaining('Invalid --resume value')]);
  });

  it('resumes a checkpointed run from step 1 without overwriting step 0 outputs', async () => {
    const wsDir = path.join(rootDir, 'cli-resume-ok');
    const wfDir = path.join(wsDir, 'workflows');
    await fs.mkdir(wfDir, { recursive: true });

    const workspacePath = path.join(wsDir, 'workspace.yaml');
    const workflowPath = path.join(wfDir, 'resume.workflow.yaml');

    await fs.writeFile(
      workspacePath,
      [
        'kind: Workspace',
        'name: cli-resume-ws',
        'workflowPathList:',
        '  - ./workflows/resume.workflow.yaml',
        '',
      ].join('\n'),
    );

    await fs.writeFile(
      workflowPath,
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: cli-resume-wf',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-kv',
        '    valueSizeMax: 1900',
        '  keys:',
        '    step0_in:',
        '      seed: "seed-0"',
        '    step1_in:',
        '      seed: "seed-1"',
        '    step0_out:',
        '      seed: "initial-0"',
        '    step1_out:',
        '      seed: "initial-1"',
        'steps:',
        '  - label: echo-0',
        `    plugin: "${PLUGIN_PACKAGE}"`,
        `    specifier: "file:${PLUGIN_DIR}"`,
        '    operation: value-ops/echo',
        '    inputs:',
        '      value: step0_in',
        '    outputs:',
        '      value: step0_out',
        '  - label: echo-1',
        `    plugin: "${PLUGIN_PACKAGE}"`,
        `    specifier: "file:${PLUGIN_DIR}"`,
        '    operation: value-ops/echo',
        '    inputs:',
        '      value: step1_in',
        '    outputs:',
        '      value: step1_out',
        '',
      ].join('\n'),
    );

    // Prepare a pre-crashed run state: step 0 already committed step0_out = "from-before-crash",
    // step1_in = "resumed-value", checkpoint at nextStepIndex = 1.
    const runId = 'run-cli-resume-42';
    const dataDirUrl = pathToFileURL(path.join(wsDir, '.rawbox', 'data'));
    const store = BoxStoreLmdb.create('cli-resume-ws', dataDirUrl)._unsafeUnwrap();
    const kv = { name: 'lmdb-kv' as const, valueSizeMax: 1900 };
    const cpStrategy = { name: 'lmdb-kv' as const, valueSizeMax: 131_072 };

    await store.transact({
      puts: [
        {
          content: 'from-before-crash',
          location: { key: 'step0_out', workflow: 'cli-resume-wf', workspace: 'cli-resume-ws', strategy: kv },
        },
        {
          content: 'resumed-value',
          location: { key: 'step1_in', workflow: 'cli-resume-wf', workspace: 'cli-resume-ws', strategy: kv },
        },
        // A checkpoint written before checkpoints recorded a workflow hash.
        {
          content: {
            format: CHECKPOINT_FORMAT,
            runId,
            nextStepIndex: 1,
            iterationByStepIndex: { '0': 1 },
            seeded: true,
            updatedAt: new Date().toISOString(),
          },
          location: checkpointLocationFor({
            runId,
            workflow: 'cli-resume-wf',
            workspace: 'cli-resume-ws',
            strategy: cpStrategy,
          }),
        },
      ],
    });

    exitCode = await runWorkflowCommand(workflowPath, {
      workspace: workspacePath,
      resume: runId,
      output: 'quiet',
      setup: false,
    });

    expect(exitCode).toBe(0);

    // step0_out must NOT be overwritten by seedData ("initial-0") or re-running step 0 ("seed-0").
    expect(
      store
        .getSync({ key: 'step0_out', workflow: 'cli-resume-wf', workspace: 'cli-resume-ws', strategy: kv })
        ._unsafeUnwrap(),
    ).toBe('from-before-crash');

    // step1_out must reflect the resumed state ("resumed-value"), NOT seedData ("seed-1").
    expect(
      store
        .getSync({ key: 'step1_out', workflow: 'cli-resume-wf', workspace: 'cli-resume-ws', strategy: kv })
        ._unsafeUnwrap(),
    ).toBe('resumed-value');

    // Checkpoint is marked completed.
    const cp = parseRunCheckpoint(
      store
        .getSync(
          checkpointLocationFor({
            runId,
            workflow: 'cli-resume-wf',
            workspace: 'cli-resume-ws',
            strategy: cpStrategy,
          }),
        )
        ._unsafeUnwrap(),
    )._unsafeUnwrap();
    expect(cp.status).toBe('completed');

    // Registry entry matches runId and reached OK.
    const entryPath = path.join(runsDirFor(path.join(wsDir, '.rawbox')), `${runId}.json`);
    const entry = await readRegistryEntry(entryPath);
    expect(entry?.run_id).toBe(runId);
    expect(entry?.status).toBe(RUN_STATUS.OK);
  }, 60_000);
});
