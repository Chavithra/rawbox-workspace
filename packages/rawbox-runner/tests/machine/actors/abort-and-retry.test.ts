import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { ContractRegistryCache, type ContractRegistry, type Contract } from '@rawbox/plugin/core';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { StepTimeoutError, runFunc } from '../../../src/machine/actors/run-actor.js';
import { validateWorkflowType } from '../../../src/workflow/validation.js';
import type { ResolvedWorkflow } from '../../../src/workflow/workflow-types.js';
import type { HostRunEvent } from '@rawbox/plugin/core';
import { startRun } from '../start-run.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sandboxDir = path.join(__dirname, 'temp-abort-retry');

// Mock loadDefinition via a pre-populated definition module cache path using real temp module files.
async function makeTestEnv(name: string, handlerBody: string) {
  const dir = path.join(sandboxDir, name);
  await fs.mkdir(dir, { recursive: true });
  const registryPath = path.join(dir, 'contract-registry.js');
  const defPath = path.join(dir, 'test.definition.js');
  await fs.writeFile(
    registryPath,
    `
import { Type } from 'typebox';
import { setupPluginRegistry } from '@rawbox/plugin';
export const { contractRegistry, createOperationDefinition } = setupPluginRegistry({
  operationsRecord: {
    './test.definition.js': {
      type: 'operation',
      description: 'Test op',
      inputSchema: Type.Object({ value: Type.String() }),
      outputSchema: Type.Object({ value: Type.String() }),
      errorSchema: Type.Object({ message: Type.String() }),
      version: '1.0.0',
    },
  },
});
export default contractRegistry;
`,
  );
  await fs.writeFile(defPath, handlerBody);

  const mod = (await import(pathToFileURL(registryPath).href)) as {
    contractRegistry: ContractRegistry<Contract>;
  };
  const hash = ContractRegistryCache.computeHash(mod.contractRegistry);
  const cache = new ContractRegistryCache(new Map([[hash, mod.contractRegistry]]));
  return { dir, registryPath, defPath, hash, cache };
}

beforeEach(async () => {
  await fs.rm(sandboxDir, { recursive: true, force: true });
  await fs.mkdir(sandboxDir, { recursive: true });
});

afterAll(async () => {
  await fs.rm(sandboxDir, { recursive: true, force: true });
});

describe('retry schema validation', () => {
  const baseWorkflow = (retry?: unknown) => ({
    kind: 'Workflow',
    formatVersion: '1.0',
    name: 'retry-test',
    storage: {
      defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1024 },
    },
    steps: [
      {
        label: 'op',
        plugin: 'example-plugin',
        specifier: '1.0.0',
        operation: 'do-work',
        ...(retry === undefined ? {} : { retry }),
      },
    ],
  });

  it('accepts valid retry configuration', () => {
    const res = validateWorkflowType(
      baseWorkflow({ maxAttempts: 3, backoffMs: 250 }),
      'wf.yaml',
    );
    expect(res.isOk()).toBe(true);
  });

  it('rejects maxAttempts < 1', () => {
    const res = validateWorkflowType(
      baseWorkflow({ maxAttempts: 0, backoffMs: 100 }),
      'wf.yaml',
    );
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().message).toContain('maxAttempts');
  });

  it('rejects negative backoffMs', () => {
    const res = validateWorkflowType(
      baseWorkflow({ maxAttempts: 2, backoffMs: -1 }),
      'wf.yaml',
    );
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().message).toContain('backoffMs');
  });

  it('rejects unknown keys inside retry', () => {
    const res = validateWorkflowType(
      baseWorkflow({ maxAttempts: 2, backoffMs: 0, jitter: true }),
      'wf.yaml',
    );
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().message).toContain('jitter');
  });
});

describe('AbortSignal propagation and step retries in runFunc', () => {
  it('aborts context.signal when step timeoutMs expires and cancels underlying work', async () => {
    const env = await makeTestEnv(
      'timeout-abort',
      `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';
export let observedAbort = false;
export default createOperationDefinition('./test.definition.js', async (input, context) => {
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      observedAbort = true;
      clearTimeout(timer);
      reject(new Error('handler aborted'));
    };
    const timer = setTimeout(resolve, 10_000);
    context.signal.addEventListener('abort', onAbort, { once: true });
  });
  return ok({ value: input.value });
});
`,
    );

    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      observedAbort: boolean;
    };

    const workflow: ResolvedWorkflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: { input: {}, output: {}, error: {} },
          label: 'slow',
          timeoutMs: 40,
        },
      ],
    };

    const res = await runFunc({
      input: {
        contractRegistryCache: env.cache,
        workflow,
        execution: {
          todoStep: { index: 0, inputRecord: { value: 'hi' } },
          doneStep: null,
        },
      },
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toBeInstanceOf(StepTimeoutError);
    expect(defMod.observedAbort).toBe(true);
  });

  it('aborts context.signal when the run is stopped', async () => {
    const env = await makeTestEnv(
      'stop-abort',
      `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';
export let signalStarted = false;
export let observedStopAbort = false;
export default createOperationDefinition('./test.definition.js', async (input, context) => {
  signalStarted = !context.signal.aborted;
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      observedStopAbort = true;
      clearTimeout(timer);
      reject(new Error('stopped'));
    };
    const timer = setTimeout(resolve, 10_000);
    context.signal.addEventListener('abort', onAbort, { once: true });
  });
  return ok({ value: input.value });
});
`,
    );
    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      signalStarted: boolean;
      observedStopAbort: boolean;
    };

    const store = BoxStoreLmdb.create(
      'stop-ws',
      pathToFileURL(path.join(env.dir, 'db')),
    )._unsafeUnwrap();
    const kv = { name: 'lmdb-kv' as const, valueSizeMax: 1024 };
    await store.put({
      content: 'hello',
      location: { key: 'v', workflow: 'stop-wf', workspace: 'stop-ws', strategy: kv },
    });

    const workflow: ResolvedWorkflow = {
      name: 'stop-wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: {
            input: { value: { key: 'v', strategy: kv } },
            output: {},
            error: {},
          },
          label: 'waiter',
        },
      ],
    };

    const run = startRun({
      boxStore: store,
      contractRegistryCache: env.cache,
      workflow,
      workspace: 'stop-ws',
      execution: { todoStep: { index: 0 }, doneStep: null },
    });

    await vi.waitFor(() => expect(defMod.signalStarted).toBe(true));

    // The abort is synchronous: the handler has heard of it when `stop` returns.
    run.stop();
    expect(defMod.observedStopAbort).toBe(true);
    expect(run.phaseList.at(-1)).toBe('stopping');
  });

  it('retries thrown 502 errors with backoff, logs warnings, and succeeds', async () => {
    const env = await makeTestEnv(
      'retry-thrown',
      `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';
export let attempts = 0;
export default createOperationDefinition('./test.definition.js', async (input) => {
  attempts += 1;
  if (attempts < 3) {
    throw new Error('502 Bad Gateway');
  }
  return ok({ value: input.value + ':' + attempts });
});
`,
    );
    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      attempts: number;
    };

    const events: HostRunEvent[] = [];
    const workflow: ResolvedWorkflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: { input: {}, output: {}, error: {} },
          label: 'flaky',
          retry: { maxAttempts: 3, backoffMs: 15 },
        },
      ],
    };

    const start = Date.now();
    const res = await runFunc({
      input: {
        contractRegistryCache: env.cache,
        workflow,
        execution: {
          todoStep: { index: 0, inputRecord: { value: 'ok' } },
          doneStep: null,
        },
        createStepHandlerContext: (sig) => ({
          context: {
            signal: sig ?? new AbortController().signal,
            emitRunEvent: (ev) => {
              events.push(ev);
              return true;
            },
          },
          revoke: () => {},
        }),
      },
    });
    const elapsed = Date.now() - start;

    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap().doneStep).toMatchObject({ kind: 'ok', outputRecord: { value: 'ok:3' } });
    expect(defMod.attempts).toBe(3);
    expect(elapsed).toBeGreaterThanOrEqual(20);
    expect(events.filter((e) => e.event === 'log' && e['level'] === 'warn')).toHaveLength(2);
  });

  it('retries logical err(...) results and returns final errorRecord when exhausted', async () => {
    const env = await makeTestEnv(
      'retry-logical',
      `
import { err } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';
export let attempts = 0;
export default createOperationDefinition('./test.definition.js', async () => {
  attempts += 1;
  return err({ message: 'upstream-502-' + attempts });
});
`,
    );
    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      attempts: number;
    };

    const workflow: ResolvedWorkflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: { input: {}, output: {}, error: {} },
          label: 'logical-flaky',
          retry: { maxAttempts: 3, backoffMs: 5 },
        },
      ],
    };

    const res = await runFunc({
      input: {
        contractRegistryCache: env.cache,
        workflow,
        execution: {
          todoStep: { index: 0, inputRecord: { value: 'x' } },
          doneStep: null,
        },
      },
    });

    expect(res.isOk()).toBe(true);
    expect(res._unsafeUnwrap().doneStep).toMatchObject({
      kind: 'error',
      errorRecord: { message: 'upstream-502-3' },
    });
    expect(defMod.attempts).toBe(3);
  });

  it('retries timed-out attempts with fresh AbortControllers and fails with StepTimeoutError when exhausted', async () => {
    const env = await makeTestEnv(
      'retry-timeout',
      `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';
export const signals = [];
export const abortedCount = { n: 0 };
export default createOperationDefinition('./test.definition.js', async (input, context) => {
  signals.push(context.signal);
  await new Promise((resolve, reject) => {
    const onAbort = () => {
      abortedCount.n += 1;
      clearTimeout(timer);
      reject(new Error('timed out'));
    };
    const timer = setTimeout(resolve, 10_000);
    context.signal.addEventListener('abort', onAbort, { once: true });
  });
  return ok({ value: input.value });
});
`,
    );
    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      signals: AbortSignal[];
      abortedCount: { n: number };
    };

    const workflow: ResolvedWorkflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: { input: {}, output: {}, error: {} },
          label: 'always-times-out',
          timeoutMs: 30,
          retry: { maxAttempts: 2, backoffMs: 5 },
        },
      ],
    };

    const events: HostRunEvent[] = [];
    const res = await runFunc({
      input: {
        contractRegistryCache: env.cache,
        workflow,
        execution: {
          todoStep: { index: 0, inputRecord: { value: 'x' } },
          doneStep: null,
        },
        createStepHandlerContext: (sig) => {
          let revoked = false;
          return {
            context: {
              signal: sig ?? new AbortController().signal,
              emitRunEvent: (ev) => {
                if (revoked) return false;
                events.push(ev);
                return true;
              },
            },
            revoke: () => {
              revoked = true;
            },
          };
        },
      },
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr()).toBeInstanceOf(StepTimeoutError);
    expect(defMod.signals).toHaveLength(2);
    expect(defMod.signals[0]).not.toBe(defMod.signals[1]);
    expect(defMod.abortedCount.n).toBe(2);
    expect(events.filter((e) => e.event === 'log' && e['level'] === 'warn')).toHaveLength(1);
  });

  it('does not retry non-retriable input validation errors', async () => {
    const env = await makeTestEnv(
      'no-retry-validation',
      `
import { ok } from 'neverthrow';
import { createOperationDefinition } from './contract-registry.js';
export let attempts = 0;
export default createOperationDefinition('./test.definition.js', async (input) => {
  attempts += 1;
  return ok({ value: input.value });
});
`,
    );
    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      attempts: number;
    };

    const workflow: ResolvedWorkflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: { input: {}, output: {}, error: {} },
          retry: { maxAttempts: 4, backoffMs: 50 },
        },
      ],
    };

    const res = await runFunc({
      input: {
        contractRegistryCache: env.cache,
        workflow,
        execution: {
          // Invalid type for `value` (expects string)
          todoStep: { index: 0, inputRecord: { value: 123 } },
          doneStep: null,
        },
      },
    });

    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().message).toContain('Input validation error:');
    expect(defMod.attempts).toBe(0);
  });

  it('aborts promptly during retry backoff when parent signal fires', async () => {
    const env = await makeTestEnv(
      'retry-backoff-abort',
      `
import { createOperationDefinition } from './contract-registry.js';
export let attempts = 0;
export default createOperationDefinition('./test.definition.js', async () => {
  attempts += 1;
  throw new Error('502');
});
`,
    );
    const defMod = (await import(pathToFileURL(env.defPath).href)) as {
      attempts: number;
    };

    const controller = new AbortController();
    const workflow: ResolvedWorkflow = {
      name: 'wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: env.hash,
            definitionPath: './test.definition.js',
            contractRegistryPath: env.registryPath,
          },
          storageLocation: { input: {}, output: {}, error: {} },
          retry: { maxAttempts: 5, backoffMs: 10_000 },
        },
      ],
    };

    const start = Date.now();
    const res = await runFunc({
      input: {
        contractRegistryCache: env.cache,
        workflow,
        execution: {
          todoStep: { index: 0, inputRecord: { value: 'x' } },
          doneStep: null,
        },
        signal: controller.signal,
        createStepHandlerContext: (sig) => ({
          context: {
            signal: sig ?? new AbortController().signal,
            emitRunEvent: () => {
              // The retry warning comes just before the backoff starts, so the
              // next turn of the event loop is inside it.
              setImmediate(() => controller.abort());
              return true;
            },
          },
          revoke: () => {},
        }),
      },
    });
    const elapsed = Date.now() - start;
    expect(res.isErr()).toBe(true);
    expect(res._unsafeUnwrapErr().message).toContain('aborted');
    expect(defMod.attempts).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
  });
});
