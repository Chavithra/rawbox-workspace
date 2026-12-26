import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { err, ok } from 'neverthrow';
import { Type } from 'typebox';
import { setupPluginRegistry } from '@rawbox/plugin';
import { ContractRegistryCache, loadDefinition } from '@rawbox/plugin/core';

import {
  DEFAULT_PREFLIGHT_TIMEOUT_MS,
  PreflightTimeoutError,
  preloadStepDefinitions,
} from '../../src/machine/preflight.js';

// The preload pass with only the module import replaced, on fake time.

vi.mock('@rawbox/plugin/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@rawbox/plugin/core')>()),
  loadDefinition: vi.fn(),
}));

const { createOperationDefinition } = setupPluginRegistry({
  operationsRecord: {
    './op.definition.js': {
      type: 'operation',
      description: 'Test operation',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({}),
      errorSchema: Type.Object({}),
      version: '1.0.0',
    },
  },
});
const loaded = ok(createOperationDefinition('./op.definition.js', async () => ok({})));
const hang = (): Promise<never> => new Promise(() => {});

const step = (definitionPath: string, label?: string) => ({
  definitionLocation: {
    contractRegistryHash: 'a'.repeat(64),
    definitionPath,
    contractRegistryPath: '/plugins/registry.js',
  },
  storageLocation: { input: {}, output: {}, error: {} },
  ...(label === undefined ? {} : { label }),
});

function preload(options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
  const workflow = {
    name: 'wf',
    pluginPathList: [],
    stepList: [step('./first.js', 'first'), step('./second.js')],
  };
  return preloadStepDefinitions(
    workflow,
    new ContractRegistryCache(),
    options.timeoutMs,
    options.signal,
  );
}

const loadedPathList = () =>
  vi.mocked(loadDefinition).mock.calls.map(([location]) => location.definitionPath);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(loadDefinition).mockReset().mockResolvedValue(loaded);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('preloadStepDefinitions', () => {
  it('loads every step in order and leaves no timer behind', async () => {
    expect((await preload()).isOk()).toBe(true);

    expect(loadedPathList()).toEqual(['./first.js', './second.js']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { failing: 0, name: 'first', path: './first.js' },
    { failing: 1, name: 'unlabeled', path: './second.js' },
  ])('stops at a definition that fails to load: $path', async ({ failing, name, path }) => {
    for (let index = 0; index < failing; index += 1) {
      vi.mocked(loadDefinition).mockResolvedValueOnce(loaded);
    }
    vi.mocked(loadDefinition).mockResolvedValueOnce(err('no such module'));

    const result = await preload();

    expect(result._unsafeUnwrapErr().message).toBe(
      `Preflight Check: Failed to load step definition for step "${name}" at "${path}": no such module`,
    );
    expect(loadedPathList()).toHaveLength(failing + 1);
  });

  it('spends one bound on the whole pass, and names the step that used it up', async () => {
    vi.mocked(loadDefinition).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(loaded), 60);
        }),
    );
    vi.mocked(loadDefinition).mockImplementationOnce(hang);
    const pending = preload({ timeoutMs: 100 });

    await vi.advanceTimersByTimeAsync(100);

    const error = (await pending)._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(PreflightTimeoutError);
    expect(error).toMatchObject({ timeoutMs: 100 });
    expect(error.message).toContain(
      'timed out after 100 ms while loading the step definition for step 1 at "./second.js"',
    );
  });

  it('applies the default bound when none was given', async () => {
    vi.mocked(loadDefinition).mockImplementation(hang);
    const pending = preload();

    await vi.advanceTimersByTimeAsync(DEFAULT_PREFLIGHT_TIMEOUT_MS);

    expect((await pending)._unsafeUnwrapErr()).toMatchObject({
      timeoutMs: DEFAULT_PREFLIGHT_TIMEOUT_MS,
    });
  });

  it('arms no timer when the bound is 0', async () => {
    vi.mocked(loadDefinition).mockImplementation(hang);

    void preload({ timeoutMs: 0 });
    await vi.advanceTimersByTimeAsync(0);

    expect(loadedPathList()).toEqual(['./first.js']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('loads nothing for a run already aborted', async () => {
    const result = await preload({ signal: AbortSignal.abort() });

    expect(result._unsafeUnwrapErr()).toEqual(new Error('Preflight Check aborted.'));
    expect(loadedPathList()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on a hung import when the run is aborted, and disarms the bound', async () => {
    const controller = new AbortController();
    vi.mocked(loadDefinition).mockImplementation(hang);
    const pending = preload({ timeoutMs: 100, signal: controller.signal });

    controller.abort();

    expect((await pending)._unsafeUnwrapErr()).toEqual(new Error('Preflight Check aborted.'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports the abort, not the load failure it raced with', async () => {
    const controller = new AbortController();
    vi.mocked(loadDefinition).mockImplementation(async () => {
      controller.abort();
      return err('no such module');
    });

    const result = await preload({ signal: controller.signal });

    expect(result._unsafeUnwrapErr()).toEqual(new Error('Preflight Check aborted.'));
  });

  it('removes its abort listener from a signal that outlives it', async () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, 'addEventListener');
    const removed = vi.spyOn(signal, 'removeEventListener');

    await preload({ signal });

    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls[0]?.[1]);
  });
});
