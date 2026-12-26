import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { err } from 'neverthrow';
import { BoxObserverLmdb } from '@rawbox/store/box-observer-lmdb';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';
import type { BoxStrategy } from '@rawbox/store';

import {
  BOOTSTRAP_STAGE,
  MemoryRunEventSink,
  OUTCOME,
  RUN_EVENT,
  checkpointLocationFor,
  parseRunCheckpoint,
  runWorkflowInstance,
} from '../../src/index.js';
import { RunEventValidator } from '../../src/events/index.js';
import { checkpointKeyFor } from '../../src/machine/checkpoint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sandboxDir = path.join(__dirname, 'temp-checkpoint-resume');

async function writeResumeFixturePlugin(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify(
      {
        name: 'rawbox-plugin-resume-test',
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
  './record-step.definition.js': {
    type: 'operation',
    description: 'Records invocation and optionally mutates a KV counter',
    inputSchema: Type.Object({
      counter: Type.Number(),
      item: Type.String(),
    }),
    outputSchema: Type.Object({
      counter: Type.Number(),
      seen: Type.String(),
    }),
    errorSchema: Type.Object({ message: Type.String() }),
    version: '1.0.0',
  },
  './wait-step.definition.js': {
    type: 'operation',
    description: 'Waits until aborted or short delay finishes',
    inputSchema: Type.Object({
      ms: Type.Number(),
      counter: Type.Number(),
    }),
    outputSchema: Type.Object({
      finalCounter: Type.Number(),
    }),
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
    path.join(dir, 'src', 'record-step.definition.js'),
    `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';

export default createOperationDefinition('./record-step.definition.js', async (input) => {
  return ok({ counter: input.counter + 10, seen: input.item });
});
`,
  );
  await fs.writeFile(
    path.join(dir, 'src', 'wait-step.definition.js'),
    `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';

export default createOperationDefinition('./wait-step.definition.js', async (input, context) => {
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      context.signal.removeEventListener('abort', onAbort);
      resolve();
    }, input.ms);
    context.signal.addEventListener('abort', onAbort, { once: true });
  });
  return ok({ finalCounter: input.counter + 1 });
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

describe('crash-resume checkpointing', () => {
  it('writes checkpoint atomically with seeds, resumes without re-seeding KV or FIFO, hides checkpoint from observers, and marks completed on finish', async () => {
    const wsDir = path.join(sandboxDir, 'basic-resume');
    const pluginDir = path.join(wsDir, 'node_modules', 'rawbox-plugin-resume-test');
    const wfDir = path.join(wsDir, 'workflows');
    await fs.mkdir(wfDir, { recursive: true });
    await writeResumeFixturePlugin(pluginDir);

    const workspacePath = path.join(wsDir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      [
        'kind: Workspace',
        'name: resume-ws',
        'workflowPathList:',
        '  - ./workflows/resume.workflow.yaml',
        '',
      ].join('\n'),
    );

    const workflowPath = path.join(wfDir, 'resume.workflow.yaml');
    await fs.writeFile(
      workflowPath,
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: resume-wf',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-kv',
        '    valueSizeMax: 4096',
        '  keys:',
        '    counter:',
        '      seed: 1',
        '    wait_ms:',
        '      seed: 5000',
        '    queue:',
        '      strategy:',
        '        name: lmdb-fifo',
        '        queueSizeMax: 16',
        '        valueSizeMax: 1024',
        '      seed: ["seed-item"]',
        '    seen_item:',
        '      seed: ""',
        '    final_counter:',
        '      seed: 0',
        'steps:',
        '  - label: step-0',
        '    plugin: "rawbox-plugin-resume-test"',
        '    specifier: "file:./plugins/resume-test"',
        '    operation: record-step',
        '    inputs:',
        '      counter: counter',
        '      item: queue',
        '    outputs:',
        '      counter: counter',
        '      seen: seen_item',
        '  - label: step-1',
        '    plugin: "rawbox-plugin-resume-test"',
        '    specifier: "file:./plugins/resume-test"',
        '    operation: wait-step',
        '    inputs:',
        '      ms: wait_ms',
        '      counter: counter',
        '    outputs:',
        '      finalCounter: final_counter',
        '',
      ].join('\n'),
    );

    const runId = 'run-crash-resume-001';
    const logPath = path.join(wsDir, 'run.ndjson');
    const errLogPath = path.join(wsDir, 'run.error.ndjson');

    // Run 1: abort while step-1 is in flight (step-0 already committed & checkpointed at index 1).
    const controller = new AbortController();
    const sink1 = new MemoryRunEventSink();
    const abortOnStep1Start = {
      emit(event: { event: string; step?: { index: number } }) {
        if (event.event === RUN_EVENT.STEP_START && event.step?.index === 1) {
          setTimeout(() => controller.abort(), 20);
        }
      },
    };

    const res1 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      sinkList: [sink1, abortOnStep1Start],
      signal: controller.signal,
    });
    expect(res1.isOk()).toBe(true);
    expect(res1._unsafeUnwrap().outcome).toBe(OUTCOME.INTERRUPTED);

    // Check checkpoint in LMDB directly.
    const dataDirUrl = pathToFileURL(path.join(wsDir, '.rawbox', 'data'));
    const store = BoxStoreLmdb.create('resume-ws', dataDirUrl)._unsafeUnwrap();
    const kvStrategy: BoxStrategy = { name: 'lmdb-kv', valueSizeMax: 131_072 };
    const cpLoc = checkpointLocationFor({
      runId,
      workflow: 'resume-wf',
      workspace: 'resume-ws',
      strategy: kvStrategy,
    });
    const cp1Raw = store.getSync(cpLoc)._unsafeUnwrap();
    const cp1 = parseRunCheckpoint(cp1Raw)._unsafeUnwrap();
    expect(cp1).toMatchObject({
      status: 'pending',
      runId,
      nextStepIndex: 1,
      iterationByStepIndex: { '0': 1 },
    });

    // Check that observer hides reserved checkpoint key from listKeysSync.
    const observer = BoxObserverLmdb.openSync('resume-ws', dataDirUrl)._unsafeUnwrap();
    try {
      const keys = observer.listKeysSync('resume-wf')._unsafeUnwrap();
      expect(keys.some((k) => k.key === checkpointKeyFor(runId))).toBe(false);
      expect(keys.some((k) => k.key.startsWith('rawbox:'))).toBe(false);
      expect(keys.some((k) => k.key === 'counter')).toBe(true);
    } finally {
      observer.closeSync();
    }

    // Confirm step-0 updated counter to 11 and consumed the single FIFO entry.
    expect(
      store
        .getSync({
          key: 'counter',
          workflow: 'resume-wf',
          workspace: 'resume-ws',
          strategy: { name: 'lmdb-kv', valueSizeMax: 4096 },
        })
        ._unsafeUnwrap(),
    ).toBe(11);

    // Update workflow's wait_ms to 10 (via seed: 10 — which must NOT be re-written on resume)
    // and mutate wait_ms directly in store so step-1 finishes quickly on resume.
    await store.put({
      content: 10,
      location: {
        key: 'wait_ms',
        workflow: 'resume-wf',
        workspace: 'resume-ws',
        strategy: { name: 'lmdb-kv', valueSizeMax: 4096 },
      },
    });

    // Run 2: resume the same runId.
    const sink2 = new MemoryRunEventSink();
    const res2 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      resume: true,
      sinkList: [sink2],
      seedOverrideLayerList: [
        { source: 'the command line', blockPath: '--seed', valueRecord: { counter: 999 } },
      ],
    });
    expect(res2.isOk(), res2.isErr() ? res2.error : '').toBe(true);
    expect(res2._unsafeUnwrap().outcome).toBe(OUTCOME.OK);

    // Validate all events against schema.
    for (const ev of sink2.eventList) {
      expect(RunEventValidator.Check(ev), JSON.stringify(ev)).toBe(true);
    }

    // Must NOT have emitted storage.seed or seed.override.applied on resume!
    expect(sink2.ofKind(RUN_EVENT.STORAGE_SEED)).toHaveLength(0);
    expect(sink2.ofKind(RUN_EVENT.SEED_OVERRIDE_APPLIED)).toHaveLength(0);
    // The resumed run writes its own log, which needs the bindings too.
    expect(sink2.ofKind(RUN_EVENT.RUN_PLAN)).toHaveLength(1);

    // Must ONLY have executed step-1 (step-0 was NOT re-executed!).
    const stepStarts = sink2.ofKind(RUN_EVENT.STEP_START);
    expect(stepStarts).toHaveLength(1);
    expect(stepStarts[0]!.step.index).toBe(1);
    expect(stepStarts[0]!.step.iteration).toBe(0);

    // Final counter must be 11 + 1 = 12 (proving seedData counter: 1 did NOT overwrite it!).
    expect(
      store
        .getSync({
          key: 'final_counter',
          workflow: 'resume-wf',
          workspace: 'resume-ws',
          strategy: { name: 'lmdb-kv', valueSizeMax: 4096 },
        })
        ._unsafeUnwrap(),
    ).toBe(12);

    // FIFO queue must remain empty (seed-item was NOT re-enqueued!).
    expect(
      store.getSync({
        key: 'queue',
        workflow: 'resume-wf',
        workspace: 'resume-ws',
        strategy: { name: 'lmdb-fifo', queueSizeMax: 16, valueSizeMax: 1024 },
      }).isErr(),
    ).toBe(true);

    // Checkpoint must now be marked completed.
    const cp2 = parseRunCheckpoint(store.getSync(cpLoc)._unsafeUnwrap())._unsafeUnwrap();
    expect(cp2.status).toBe('completed');
    expect(cp2.iterationByStepIndex).toEqual({ '0': 1, '1': 1 });

    // Resuming a completed run must fail cleanly at BOOTSTRAP_STAGE.RESUME.
    const sink3 = new MemoryRunEventSink();
    const res3 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      resume: true,
      sinkList: [sink3],
    });
    expect(res3.isErr()).toBe(true);
    expect(sink3.ofKind(RUN_EVENT.BOOTSTRAP_ERROR)[0]?.stage).toBe(BOOTSTRAP_STAGE.RESUME);
    expect(res3._unsafeUnwrapErr()).toMatch(/already completed/);

    // Resuming an unknown runId must fail cleanly at BOOTSTRAP_STAGE.RESUME.
    const sink4 = new MemoryRunEventSink();
    const res4 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId: 'does-not-exist',
      resume: true,
      sinkList: [sink4],
    });
    expect(res4.isErr()).toBe(true);
    expect(sink4.ofKind(RUN_EVENT.BOOTSTRAP_ERROR)[0]?.stage).toBe(BOOTSTRAP_STAGE.RESUME);
  });

  it('requires explicit runId when resume is true', async () => {
    const wsDir = path.join(sandboxDir, 'missing-run-id');
    await fs.mkdir(wsDir, { recursive: true });
    const sink = new MemoryRunEventSink();
    const res = await runWorkflowInstance(
      path.join(wsDir, 'workspace.yaml'),
      path.join(wsDir, 'workflow.yaml'),
      path.join(wsDir, 'run.ndjson'),
      path.join(wsDir, 'run.error.ndjson'),
      { resume: true, sinkList: [sink] },
    );
    expect(res.isErr()).toBe(true);
    expect(sink.ofKind(RUN_EVENT.BOOTSTRAP_ERROR)[0]?.stage).toBe(BOOTSTRAP_STAGE.RESUME);
  });

  it('supports FIFO-only workflows by storing checkpoints in lmdb-kv on the same store', async () => {
    const wsDir = path.join(sandboxDir, 'fifo-only-resume');
    const pluginDir = path.join(wsDir, 'node_modules', 'rawbox-plugin-resume-test');
    const wfDir = path.join(wsDir, 'workflows');
    await fs.mkdir(wfDir, { recursive: true });
    await writeResumeFixturePlugin(pluginDir);

    const workspacePath = path.join(wsDir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      [
        'kind: Workspace',
        'name: fifo-only-ws',
        'workflowPathList:',
        '  - ./workflows/fifo.workflow.yaml',
        '',
      ].join('\n'),
    );

    const workflowPath = path.join(wfDir, 'fifo.workflow.yaml');
    await fs.writeFile(
      workflowPath,
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: fifo-only-wf',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-fifo',
        '    queueSizeMax: 16',
        '    valueSizeMax: 1024',
        '  keys:',
        '    counter:',
        '      seed: [5]',
        '    item:',
        '      seed: ["hello"]',
        'steps:',
        '  - label: step-0',
        '    plugin: "rawbox-plugin-resume-test"',
        '    specifier: "file:./plugins/resume-test"',
        '    operation: record-step',
        '    inputs:',
        '      counter: counter',
        '      item: item',
        '    outputs:',
        '      counter: counter',
        '      seen: item',
        '',
      ].join('\n'),
    );

    const sink = new MemoryRunEventSink();
    const res = await runWorkflowInstance(
      workspacePath,
      workflowPath,
      path.join(wsDir, 'run.ndjson'),
      path.join(wsDir, 'run.error.ndjson'),
      { runId: 'fifo-run-1', sinkList: [sink] },
    );
    expect(res.isOk(), res.isErr() ? res.error : '').toBe(true);
    expect(res._unsafeUnwrap().outcome).toBe(OUTCOME.OK);

    // A fresh (non-resume) run reusing that runId would re-seed the store and
    // overwrite the run's checkpoint; it is refused before anything is written.
    const reuseSink = new MemoryRunEventSink();
    const reuse = await runWorkflowInstance(
      workspacePath,
      workflowPath,
      path.join(wsDir, 'run.ndjson'),
      path.join(wsDir, 'run.error.ndjson'),
      { runId: 'fifo-run-1', sinkList: [reuseSink] },
    );
    expect(reuse.isErr()).toBe(true);
    expect(reuse._unsafeUnwrapErr()).toMatch(/Run "fifo-run-1" already exists/);
    expect(reuseSink.ofKind(RUN_EVENT.BOOTSTRAP_ERROR)[0]?.stage).toBe(BOOTSTRAP_STAGE.SEED);
    expect(reuseSink.ofKind(RUN_EVENT.STORAGE_SEED)).toHaveLength(0);
    expect(reuseSink.ofKind(RUN_EVENT.STEP_START)).toHaveLength(0);

    const dataDirUrl = pathToFileURL(path.join(wsDir, '.rawbox', 'data'));
    const store = BoxStoreLmdb.create('fifo-only-ws', dataDirUrl)._unsafeUnwrap();
    const cpRaw = store
      .getSync(
        checkpointLocationFor({
          runId: 'fifo-run-1',
          workflow: 'fifo-only-wf',
          workspace: 'fifo-only-ws',
          strategy: { name: 'lmdb-kv', valueSizeMax: 131_072 },
        }),
      )
      ._unsafeUnwrap();
    const cp = parseRunCheckpoint(cpRaw)._unsafeUnwrap();
    expect(cp.status).toBe('completed');
  });

  it('persists popped lmdb-fifo inputs in checkpoint across repeated aborts and resumes without losing or skipping items', async () => {
    const wsDir = path.join(sandboxDir, 'fifo-midstep-abort');
    const pluginDir = path.join(wsDir, 'node_modules', 'rawbox-plugin-resume-test');
    const wfDir = path.join(wsDir, 'workflows');
    await fs.mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await fs.mkdir(wfDir, { recursive: true });

    const workspacePath = path.join(wsDir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      [
        'kind: Workspace',
        'name: fifo-midstep-ws',
        'workflowPathList:',
        '  - ./workflows/fifo-midstep.workflow.yaml',
        '',
      ].join('\n'),
    );

    const workflowPath = path.join(wfDir, 'fifo-midstep.workflow.yaml');
    await fs.writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify(
        {
          name: 'rawbox-plugin-resume-test',
          version: '1.0.0',
          type: 'module',
          exports: { './contract-registry': './src/contract-registry.js' },
          main: './src/contract-registry.js',
        },
        null,
        2,
      ),
    );
    await fs.writeFile(
      path.join(pluginDir, 'src', 'contract-registry.js'),
      `
import { Type } from 'typebox';
import { setupPluginRegistry } from '@rawbox/plugin';

const operationsRecord = {
  './fifo-wait-step.definition.js': {
    type: 'operation',
    description: 'Waits while holding a FIFO input, then records it',
    inputSchema: Type.Object({
      ms: Type.Number(),
      item: Type.String(),
    }),
    outputSchema: Type.Object({
      seen: Type.String(),
    }),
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
      path.join(pluginDir, 'src', 'fifo-wait-step.definition.js'),
      `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';

export default createOperationDefinition('./fifo-wait-step.definition.js', async (input, context) => {
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      context.signal.removeEventListener('abort', onAbort);
      resolve();
    }, input.ms);
    context.signal.addEventListener('abort', onAbort, { once: true });
  });
  return ok({ seen: input.item });
});
`,
    );
    await fs.writeFile(
      workflowPath,
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: fifo-midstep-wf',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-kv',
        '    valueSizeMax: 4096',
        '  keys:',
        '    wait_ms:',
        '      seed: 5000',
        '    queue:',
        '      strategy:',
        '        name: lmdb-fifo',
        '        queueSizeMax: 16',
        '        valueSizeMax: 1024',
        '      seed: ["first", "second"]',
        '    seen_item:',
        '      seed: ""',
        'steps:',
        '  - label: step-0',
        '    plugin: "rawbox-plugin-resume-test"',
        '    specifier: "file:./plugins/resume-test"',
        '    operation: fifo-wait-step',
        '    inputs:',
        '      ms: wait_ms',
        '      item: queue',
        '    outputs:',
        '      seen: seen_item',
        '',
      ].join('\n'),
    );

    const runId = 'run-fifo-midstep-001';
    const logPath = path.join(wsDir, 'run.ndjson');
    const errLogPath = path.join(wsDir, 'run.error.ndjson');

    const abortDuringStep0 = () => {
      const controller = new AbortController();
      const listener = {
        emit(event: { event: string; step?: { index: number } }) {
          if (event.event === RUN_EVENT.STEP_START && event.step?.index === 0) {
            setTimeout(() => controller.abort(), 20);
          }
        },
      };
      return { controller, listener };
    };

    // Run 1: abort during step-0 after popping "first".
    const abort1 = abortDuringStep0();
    const res1 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      sinkList: [abort1.listener],
      signal: abort1.controller.signal,
    });
    expect(res1._unsafeUnwrap().outcome).toBe(OUTCOME.INTERRUPTED);

    const dataDirUrl = pathToFileURL(path.join(wsDir, '.rawbox', 'data'));
    const store = BoxStoreLmdb.create('fifo-midstep-ws', dataDirUrl)._unsafeUnwrap();
    const cpLoc = checkpointLocationFor({
      runId,
      workflow: 'fifo-midstep-wf',
      workspace: 'fifo-midstep-ws',
      strategy: { name: 'lmdb-kv', valueSizeMax: 131_072 },
    });
    const queueLoc = {
      key: 'queue',
      workflow: 'fifo-midstep-wf',
      workspace: 'fifo-midstep-ws',
      strategy: { name: 'lmdb-fifo' as const, queueSizeMax: 16, valueSizeMax: 1024 },
    };

    const cp1 = parseRunCheckpoint(store.getSync(cpLoc)._unsafeUnwrap())._unsafeUnwrap();
    expect(cp1).toMatchObject({
      status: 'pending',
      nextStepIndex: 0,
      pendingFifoInputs: { item: 'first' },
    });
    expect(store.peekAllSync(queueLoc)._unsafeUnwrap()).toEqual(['second']);

    // Run 2: abort a second time during step-0 — still idempotent, "second" still untouched.
    const abort2 = abortDuringStep0();
    const res2 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      resume: true,
      sinkList: [abort2.listener],
      signal: abort2.controller.signal,
    });
    expect(res2._unsafeUnwrap().outcome).toBe(OUTCOME.INTERRUPTED);

    const cp2 = parseRunCheckpoint(store.getSync(cpLoc)._unsafeUnwrap())._unsafeUnwrap();
    expect(cp2).toMatchObject({
      status: 'pending',
      nextStepIndex: 0,
      pendingFifoInputs: { item: 'first' },
    });
    expect(store.peekAllSync(queueLoc)._unsafeUnwrap()).toEqual(['second']);

    // Run 3: lower wait_ms (verifying KV inputs are still read fresh on resume!) and finish.
    await store.put({
      content: 10,
      location: {
        key: 'wait_ms',
        workflow: 'fifo-midstep-wf',
        workspace: 'fifo-midstep-ws',
        strategy: { name: 'lmdb-kv', valueSizeMax: 4096 },
      },
    });
    const res3 = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      resume: true,
      sinkList: [],
    });
    expect(res3.isOk(), res3.isErr() ? res3.error : '').toBe(true);
    expect(res3._unsafeUnwrap().outcome).toBe(OUTCOME.OK);

    expect(
      store
        .getSync({
          key: 'seen_item',
          workflow: 'fifo-midstep-wf',
          workspace: 'fifo-midstep-ws',
          strategy: { name: 'lmdb-kv', valueSizeMax: 4096 },
        })
        ._unsafeUnwrap(),
    ).toBe('first');
    expect(store.peekAllSync(queueLoc)._unsafeUnwrap()).toEqual(['second']);
    const cp3 = parseRunCheckpoint(store.getSync(cpLoc)._unsafeUnwrap())._unsafeUnwrap();
    expect(cp3.status).toBe('completed');
  });
});

describe('a checkpoint only resumes the run and workflow that wrote it', () => {
  const waitStep = [
    '  - label: wait',
    '    plugin: "rawbox-plugin-resume-test"',
    '    specifier: "file:./plugins/resume-test"',
    '    operation: wait-step',
    '    inputs:',
    '      ms: wait_ms',
    '      counter: counter',
    '    outputs:',
    '      finalCounter: counter',
  ];
  const recordStep = [
    '  - label: record',
    '    plugin: "rawbox-plugin-resume-test"',
    '    specifier: "file:./plugins/resume-test"',
    '    operation: record-step',
    '    inputs:',
    '      counter: counter',
    '      item: item',
    '    outputs:',
    '      counter: counter',
    '      seen: item',
  ];

  async function interruptedRun(name: string): Promise<{
    workspacePath: string;
    workflowPath: string;
    writeSteps: (stepLines: string[]) => Promise<void>;
    resume: () => ReturnType<typeof runWorkflowInstance>;
    runId: string;
  }> {
    const wsDir = path.join(sandboxDir, name);
    await fs.mkdir(path.join(wsDir, 'workflows'), { recursive: true });
    await writeResumeFixturePlugin(path.join(wsDir, 'node_modules', 'rawbox-plugin-resume-test'));
    const workspacePath = path.join(wsDir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      ['kind: Workspace', `name: ${name}`, 'workflowPathList:', '  - ./workflows/wf.workflow.yaml', ''].join('\n'),
    );
    const workflowPath = path.join(wsDir, 'workflows', 'wf.workflow.yaml');
    const writeSteps = (stepLines: string[]): Promise<void> =>
      fs.writeFile(
        workflowPath,
        [
          'kind: Workflow',
          'formatVersion: "1.0"',
          'name: wf',
          'storage:',
          '  defaultStrategy:',
          '    name: lmdb-kv',
          '    valueSizeMax: 4096',
          '  keys:',
          '    counter:',
          '      seed: 1',
          '    wait_ms:',
          '      seed: 5000',
          '    item:',
          '      seed: "x"',
          'steps:',
          ...stepLines,
          '',
        ].join('\n'),
      );
    await writeSteps(waitStep);

    const runId = `${name}-run`;
    const logPath = path.join(wsDir, 'run.ndjson');
    const errLogPath = path.join(wsDir, 'run.error.ndjson');
    const controller = new AbortController();
    const abortOnStart = {
      emit(event: { event: string }) {
        if (event.event === RUN_EVENT.STEP_START) setTimeout(() => controller.abort(), 20);
      },
    };
    const first = await runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
      runId,
      sinkList: [abortOnStart],
      signal: controller.signal,
    });
    expect(first._unsafeUnwrap().outcome).toBe(OUTCOME.INTERRUPTED);
    const store = BoxStoreLmdb.create(name, pathToFileURL(path.join(wsDir, '.rawbox', 'data')))._unsafeUnwrap();
    await store.put({
      content: 10,
      location: { key: 'wait_ms', workflow: 'wf', workspace: name, strategy: { name: 'lmdb-kv', valueSizeMax: 4096 } },
    });

    const resume = () =>
      runWorkflowInstance(workspacePath, workflowPath, logPath, errLogPath, {
        runId,
        resume: true,
        sinkList: [],
      });
    return { workspacePath, workflowPath, writeSteps, resume, runId };
  }

  it('refuses to resume once the workflow steps have changed', async () => {
    const run = await interruptedRun('changed-steps');
    await run.writeSteps([...recordStep, ...waitStep]);

    const resumed = await run.resume();

    expect(resumed.isErr()).toBe(true);
    expect(resumed._unsafeUnwrapErr()).toMatch(/steps have changed/);
  });

  it('refuses a checkpoint whose recorded runId is not the run being resumed', async () => {
    const run = await interruptedRun('foreign-run-id');
    const store = BoxStoreLmdb.create(
      'foreign-run-id',
      pathToFileURL(path.join(sandboxDir, 'foreign-run-id', '.rawbox', 'data')),
    )._unsafeUnwrap();
    const location = checkpointLocationFor({
      runId: run.runId,
      workflow: 'wf',
      workspace: 'foreign-run-id',
      strategy: { name: 'lmdb-kv', valueSizeMax: 131_072 },
    });
    const checkpoint = store.getSync(location)._unsafeUnwrap() as Record<string, unknown>;
    await store.put({ content: { ...checkpoint, runId: 'someone-else' }, location });

    const resumed = await run.resume();

    expect(resumed.isErr()).toBe(true);
    expect(resumed._unsafeUnwrapErr()).toMatch(/belongs to run "someone-else"/);
  });

  it('fails at BOOTSTRAP_STAGE.SEED when checking for an existing checkpoint returns a storage error', async () => {
    const wsDir = path.join(sandboxDir, 'seed-probe-error');
    const pluginDir = path.join(wsDir, 'node_modules', 'rawbox-plugin-resume-test');
    const wfDir = path.join(wsDir, 'workflows');
    await fs.mkdir(wfDir, { recursive: true });
    await writeResumeFixturePlugin(pluginDir);

    const workspacePath = path.join(wsDir, 'workspace.yaml');
    await fs.writeFile(
      workspacePath,
      [
        'kind: Workspace',
        'name: seed-probe-ws',
        'workflowPathList:',
        '  - ./workflows/wf.workflow.yaml',
        '',
      ].join('\n'),
    );

    const workflowPath = path.join(wfDir, 'wf.workflow.yaml');
    await fs.writeFile(
      workflowPath,
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: seed-probe-wf',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-kv',
        '    valueSizeMax: 4096',
        '  keys:',
        '    counter:',
        '      seed: 1',
        '    item:',
        '      seed: "hello"',
        'steps:',
        '  - label: step-0',
        '    plugin: "rawbox-plugin-resume-test"',
        '    specifier: "file:./plugins/resume-test"',
        '    operation: record-step',
        '    inputs:',
        '      counter: counter',
        '      item: item',
        '    outputs:',
        '      counter: counter',
        '      seen: item',
        '',
      ].join('\n'),
    );

    const getSpy = vi
      .spyOn(BoxStoreLmdb.prototype, 'get')
      .mockResolvedValueOnce(err('LMDB read failed: permission denied'));
    const sink = new MemoryRunEventSink();
    try {
      const res = await runWorkflowInstance(
        workspacePath,
        workflowPath,
        path.join(wsDir, 'run.ndjson'),
        path.join(wsDir, 'run.error.ndjson'),
        { runId: 'seed-probe-run-1', sinkList: [sink] },
      );

      expect(res.isErr()).toBe(true);
      expect(res._unsafeUnwrapErr()).toContain(
        'Failed to check existing checkpoint for run "seed-probe-run-1": LMDB read failed: permission denied',
      );
      expect(sink.ofKind(RUN_EVENT.BOOTSTRAP_ERROR)[0]?.stage).toBe(BOOTSTRAP_STAGE.SEED);
      expect(sink.ofKind(RUN_EVENT.STORAGE_SEED)).toHaveLength(0);
      expect(sink.ofKind(RUN_EVENT.STEP_START)).toHaveLength(0);
    } finally {
      getSpy.mockRestore();
    }
  });
});
