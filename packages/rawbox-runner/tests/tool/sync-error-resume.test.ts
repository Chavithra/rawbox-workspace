import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';

import {
  OUTCOME,
  checkpointLocationFor,
  parseRunCheckpoint,
  runWorkflowInstance,
} from '../../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sandboxDir = path.join(__dirname, 'temp-sync-error-resume');

async function writeFixturePlugin(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'rawbox-plugin-sync-error-test',
        version: '1.0.0',
        type: 'module',
        exports: {
          './contract-registry': './src/contract-registry.js',
        },
        main: './src/contract-registry.js',
      },
      null,
      2,
    ),
  );
  await fs.writeFile(
    path.join(dir, 'src', 'contract-registry.js'),
    `
import { Type } from 'typebox';
import { setupPluginRegistry } from '@rawbox/plugin';

const operationsRecord = {
  './produce.definition.js': {
    type: 'operation',
    description: 'Produces a string item',
    inputSchema: Type.Object({}),
    outputSchema: Type.Object({ out: Type.String() }),
    errorSchema: Type.Object({ message: Type.String() }),
    version: '1.0.0',
  },
  './consume-gate.definition.js': {
    type: 'operation',
    description: 'Consumes a trigger item from a FIFO queue',
    inputSchema: Type.Object({ gate: Type.String() }),
    outputSchema: Type.Object({ done: Type.String() }),
    errorSchema: Type.Object({ message: Type.String() }),
    version: '1.0.0',
  },
};

export const { contractRegistry, createOperationDefinition } = setupPluginRegistry({
  operationsRecord,
});
export default contractRegistry;
`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'produce.definition.js'),
    `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';

export default createOperationDefinition('./produce.definition.js', async () => {
  return ok({ out: 'produced' });
});
`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'consume-gate.definition.js'),
    `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';

export default createOperationDefinition('./consume-gate.definition.js', async (input) => {
  return ok({ done: input.gate });
});
`,
  );
}

beforeAll(async () => {
  await fs.rm(sandboxDir, { recursive: true, force: true });
  await fs.mkdir(sandboxDir, { recursive: true });
});

afterAll(async () => {
  await fs.rm(sandboxDir, { recursive: true, force: true });
});

describe('syncDbFunc error followed by resume', () => {
  it('does not flush step 0 FIFO output when step 1 syncDbFunc fails, and produces it exactly once on resume', async () => {
    const wsDir = path.join(sandboxDir, 'sync-error-fifo');
    const pluginDir = path.join(wsDir, 'node_modules', 'rawbox-plugin-sync-error-test');
    const wfDir = path.join(wsDir, 'workflows');
    await fs.mkdir(wfDir, { recursive: true });
    await writeFixturePlugin(pluginDir);

    const workspacePath = path.join(wsDir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      [
        'kind: Workspace',
        'name: sync-err-ws',
        'workflowPathList:',
        '  - ./workflows/sync-err.workflow.yaml',
        '',
      ].join('\n'),
    );

    const workflowPath = path.join(wfDir, 'sync-err.workflow.yaml');
    await fs.writeFile(
      workflowPath,
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: sync-err-wf',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-kv',
        '    valueSizeMax: 4096',
        '  keys:',
        '    out_q:',
        '      strategy:',
        '        name: lmdb-fifo',
        '        queueSizeMax: 16',
        '        valueSizeMax: 1024',
        '    gate_q:',
        '      workflow: ext-wf',
        '      strategy:',
        '        name: lmdb-fifo',
        '        queueSizeMax: 16',
        '        valueSizeMax: 1024',
        '    done_val:',
        '      seed: ""',
        'steps:',
        '  - label: step-0',
        '    plugin: "rawbox-plugin-sync-error-test"',
        '    specifier: "file:./plugins/sync-error-test"',
        '    operation: produce',
        '    inputs: {}',
        '    outputs:',
        '      out: out_q',
        '  - label: step-1',
        '    plugin: "rawbox-plugin-sync-error-test"',
        '    specifier: "file:./plugins/sync-error-test"',
        '    operation: consume-gate',
        '    inputs:',
        '      gate: gate_q',
        '    outputs:',
        '      done: done_val',
        '',
      ].join('\n'),
    );

    const runId = 'run-sync-err-001';
    const logPath = path.join(wsDir, 'run.ndjson');
    const errLogPath = path.join(wsDir, 'run.error.ndjson');

    // Run 1: step-0 finishes returning { out: 'produced' }, then step-1's syncDbFunc fails on empty gate_q.
    const res1 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      sinkList: [],
    });
    expect(res1.isErr()).toBe(true);
    expect(res1._unsafeUnwrapErr()).toBe('Workflow execution failed: Queue empty');

    const dataDirUrl = pathToFileURL(path.join(wsDir, '.rawbox', 'data'));
    const store = BoxStoreLmdb.create('sync-err-ws', dataDirUrl)._unsafeUnwrap();
    const outLoc = {
      key: 'out_q',
      workflow: 'sync-err-wf',
      workspace: 'sync-err-ws',
      strategy: { name: 'lmdb-fifo' as const, queueSizeMax: 16, valueSizeMax: 1024 },
    };
    const gateLoc = {
      key: 'gate_q',
      workflow: 'ext-wf',
      workspace: 'sync-err-ws',
      strategy: { name: 'lmdb-fifo' as const, queueSizeMax: 16, valueSizeMax: 1024 },
    };
    const cpLoc = checkpointLocationFor({
      runId,
      workflow: 'sync-err-wf',
      workspace: 'sync-err-ws',
      strategy: { name: 'lmdb-kv', valueSizeMax: 131_072 },
    });

    // Step 0 output must NOT have been flushed when step 1 syncDbFunc failed!
    const outAfter1 = store.peekAllSync(outLoc);
    expect(outAfter1.isOk(), outAfter1.isErr() ? outAfter1.error : '').toBe(true);
    expect(outAfter1._unsafeUnwrap()).toEqual([]);
    const cp1Result = store.getSync(cpLoc);
    expect(cp1Result.isOk(), cp1Result.isErr() ? cp1Result.error : '').toBe(true);
    const cp1 = parseRunCheckpoint(cp1Result._unsafeUnwrap())._unsafeUnwrap();
    expect(cp1).toMatchObject({ status: 'pending', nextStepIndex: 0 });

    // Push a trigger item into gate_q and resume.
    (await store.put({ location: gateLoc, content: 'go' }))._unsafeUnwrap();

    const res2 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      resume: true,
      sinkList: [],
    });
    expect(res2.isOk(), res2.isErr() ? res2.error : '').toBe(true);
    expect(res2._unsafeUnwrap().outcome).toBe(OUTCOME.OK);

    // out_q must contain "produced" EXACTLY ONCE (not duplicated!).
    const outAfter2 = store.peekAllSync(outLoc);
    expect(outAfter2.isOk(), outAfter2.isErr() ? outAfter2.error : '').toBe(true);
    expect(outAfter2._unsafeUnwrap()).toEqual(['produced']);
    const doneResult = store.getSync({
      key: 'done_val',
      workflow: 'sync-err-wf',
      workspace: 'sync-err-ws',
      strategy: { name: 'lmdb-kv', valueSizeMax: 4096 },
    });
    expect(doneResult.isOk(), doneResult.isErr() ? doneResult.error : '').toBe(true);
    expect(doneResult._unsafeUnwrap()).toBe('go');
    const cp2 = parseRunCheckpoint(store.getSync(cpLoc)._unsafeUnwrap())._unsafeUnwrap();
    expect(cp2.status).toBe('completed');
  });
});
