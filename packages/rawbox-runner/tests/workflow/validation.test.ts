import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';
import { Compile } from 'typebox/compile';

import { ContractRegistryCache } from '@rawbox/plugin/core';
import {
  WriteBoxLocation,
  ReadBoxLocation,
  budgetForStorage,
  RAWBOX_KEY_SIZE_MAX,
} from '@rawbox/store';

import { parseConfig } from '../../src/utils/config.js';
import { boxStorageFor } from '../../src/workflow/key-table.js';
import { resolveWorkflow } from '../../src/workflow/resolver.js';
import type { ResolvedWorkflow, Workflow } from '../../src/workflow/workflow-types.js';
import {
  checkKeySize,
  collectBoundStorageKeys,
  collectStorageBindingList,
  validateWorkflowType,
  validateResolvedWorkflow,
  validateCoTransactionalStore,
  validateStorageBoundaries,
  validateStorageSizes,
  validateSeedData,
  collectTimeoutWarnings,
} from '../../src/workflow/validation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(__dirname, '..', 'fixtures');

async function loadFixture(name: string): Promise<unknown> {
  const filePath = path.join(fixtures, name);
  return parseConfig(await fs.readFile(filePath, 'utf-8'), filePath)._unsafeUnwrap();
}

const KV = { name: 'lmdb-kv' as const, valueSizeMax: 100 };

/** A minimal valid authoring document, cloned and mutated per case. */
function baseDocument(): Record<string, unknown> {
  return {
    kind: 'Workflow',
    formatVersion: '1.0',
    name: 'example',
    // `sleep_ms` is seeded because the step below reads it, and a key that no
    // step writes and no seed sets is rejected. A base document every other
    // case is spliced from has to be valid on its own.
    storage: {
      defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900 },
      keys: { sleep_ms: { seed: 500 } },
    },
    steps: [
      {
        label: 'sleep-step',
        plugin: '@rawbox/rawbox-plugin-default',
        specifier: '^1.0.0',
        operation: 'time/sleep',
        inputs: { ms: 'sleep_ms' },
        outputs: { timestamp: 'sleep_done_at' },
      },
    ],
  };
}

/** A minimal valid *resolved* workflow, cloned and mutated per case. */
function baseResolved(): ResolvedWorkflow {
  return {
    name: 'simple',
    pluginPathList: [],
    stepList: [
      {
        definitionLocation: {
          contractRegistryHash: 'hash-0',
          definitionPath: './time/sleep.definition.js',
          contractRegistryPath: '/plugins/contract-registry.js',
        },
        storageLocation: {
          input: { ms: { key: 'sleep_ms', strategy: KV } },
          output: { timestamp: { key: 'sleep_done_at', strategy: KV } },
          error: {},
        },
        label: 'sleep-step',
      },
    ],
  } as unknown as ResolvedWorkflow;
}

// ---------------------------------------------------------------------------
// validateWorkflowType — the authoring model and document identity
// ---------------------------------------------------------------------------

describe('validateWorkflowType', () => {
  it('accepts the YAML fixture, and refuses it once a step list is not a list', async () => {
    const document = await loadFixture('example.workflow.yaml');

    expect(validateWorkflowType(document)._unsafeUnwrap()).toBe(document);

    const broken = { ...(document as object), steps: 'not-a-list' };
    expect(validateWorkflowType(broken)._unsafeUnwrapErr().message).toContain(
      'Workflow validation failed',
    );
  });

  it('accepts the JSON fixture — the schema is over the parsed data model', async () => {
    const document = await loadFixture('example.workflow.json');

    expect(validateWorkflowType(document)._unsafeUnwrap()).toBe(document);

    const broken = { ...(document as object), steps: 'not-a-list' };
    expect(validateWorkflowType(broken).isErr()).toBe(true);
  });

  it('returns the accepted document as the workflow', async () => {
    const document = await loadFixture('example.workflow.yaml');

    const workflow = validateWorkflowType(document)._unsafeUnwrap();

    expect(workflow).toBe(document);
    expect(workflow?.name).toBe((document as { name: string }).name);
  });

  it('rejects a document with no `kind:` and says what was expected', async () => {
    const result = validateWorkflowType(await loadFixture('not-a-workflow-document.yaml'));

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toBe(
      '<file> is not a Rawbox workflow document: it has no "kind:" field.\n' +
        '  Expected "kind: Workflow" at the top level, alongside "formatVersion: 1.0".',
    );
  });

  it('decides on the absence of `kind:` alone, not on a shape heuristic', () => {
    // Nothing else about this document is wrong — the missing `kind` is the
    // whole test.
    const result = validateWorkflowType({ name: 'anything' });

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('is not a Rawbox workflow document');
    expect(message).toContain('no "kind:" field');
    expect(message).toContain('kind: Workflow');
  });

  it('names the offending file when a path is supplied', () => {
    const result = validateWorkflowType({ name: 'old' }, 'workflows/old.workflow.yaml');

    expect(result._unsafeUnwrapErr().message).toBe(
      'workflows/old.workflow.yaml is not a Rawbox workflow document: it has no "kind:" field.\n' +
        '  Expected "kind: Workflow" at the top level, alongside "formatVersion: 1.0".',
    );
  });

  it('rejects an unrecognised kind and names the valid kinds', () => {
    const document = { ...baseDocument(), kind: 'Pipeline' };
    const result = validateWorkflowType(document);

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('Unrecognised document kind "Pipeline"');
    expect(message).toContain('"Workflow"');
    expect(message).toContain('"Workspace"');
    // A wrong kind is a different failure from a missing one.
    expect(message).not.toContain('no "kind:" field');
  });

  it('rejects a valid-but-wrong kind with its own message', () => {
    const result = validateWorkflowType({ kind: 'Workspace', name: 'ws' });

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('Expected a document of kind "Workflow"');
    expect(message).toContain('"Workspace"');
    expect(message).not.toContain('Unrecognised');
  });

  it('rejects an unsupported formatVersion by name', () => {
    const document = { ...baseDocument(), formatVersion: '3.0' };
    const result = validateWorkflowType(document);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Unsupported formatVersion "3.0"');
  });

  it('rejects a document that did not parse into an object', () => {
    expect(validateWorkflowType(null).isErr()).toBe(true);
    expect(validateWorkflowType([]).isErr()).toBe(true);
    expect(validateWorkflowType('kind: Workflow').isErr()).toBe(true);
  });

  it('reports schema violations once the document is identified as a workflow', () => {
    const document = baseDocument();
    delete document.steps;

    const result = validateWorkflowType(document);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Workflow validation failed');
  });
});

// ---------------------------------------------------------------------------
// The removed `{ value: … }` binding
// pins FORMAT.md, "Bindings"
//
// The schema alone rejects the shape, but as a union failure listing the
// branches it is not. This is the layer that turns it into the migration path,
// and it runs before the schema for that reason — the reader is someone holding
// an example written before this change, and what they need is the
// replacement, not a list of what `{ value: … }` failed to be.
// ---------------------------------------------------------------------------

describe('validateWorkflowType — a { value: … } input is rejected', () => {
  /** The document as an author who copied an older example would have it. */
  function withLiteral(
    field: string,
    value: unknown,
    label?: string,
  ): Record<string, unknown> {
    return {
      ...baseDocument(),
      steps: [
        {
          ...(label === undefined ? {} : { label }),
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'control-flow/branch',
          inputs: { condition: 'is_ready', [field]: { value } },
        },
      ],
    };
  }

  function errorOf(document: Record<string, unknown>): string {
    const result = validateWorkflowType(document);
    expect(result.isErr()).toBe(true);
    return result._unsafeUnwrapErr().message;
  }

  it('names the step and the field, as a path the author can go to', () => {
    const message = errorOf(withLiteral('thenLabel', 'sleep-step', 'check-ready'));

    expect(message).toContain('steps[0].inputs.thenLabel');
    expect(message).toContain('check-ready');
    expect(message).toContain('{ value: … } inline literal');
    expect(message).toContain('has been removed from the workflow format');
  });

  it('shows the keys: entry plus key binding that replaces it', () => {
    const message = errorOf(withLiteral('thenLabel', 'sleep-step', 'check-ready'));

    // The snippet is the format as it stands, not as it stood: a suggestion
    // naming the removed `storage.seed` block would send an author from one
    // rejected document to another.
    expect(message).toContain(
      '      storage:\n' +
        '        keys:\n' +
        '          then_label:\n' +
        '            seed: "sleep-step"',
    );
    expect(message).toContain('thenLabel: then_label');
  });

  it('says the type check follows the value, and that a seed is writable', () => {
    // The one guarantee the migration could have dropped, and the one
    // difference it introduces: both are stated once, here, so an author does
    // not have to discover either.
    const message = errorOf(withLiteral('thenLabel', 'sleep-step'));

    expect(message).toContain("checked against the contract's inputSchema");
    expect(message).toContain("writable by a later step's outputs");
  });

  it('reports the literal before the schema does, not as a union failure', () => {
    const message = errorOf(withLiteral('thenLabel', 'sleep-step'));

    // The wall of branch mismatches the schema would otherwise emit.
    expect(message).not.toContain('Path: "/steps/0/inputs/thenLabel"');
  });

  it('works on an unlabelled step, where the path is the whole identity', () => {
    const message = errorOf(withLiteral('thenLabel', 'sleep-step'));

    expect(message).toContain('steps[0].inputs.thenLabel');
    expect(message).not.toContain('(step ');
  });

  it('renders the suggested seed as valid YAML, whatever the value is', () => {
    // JSON is a subset of YAML 1.2, so the rendered value can be pasted as-is.
    expect(errorOf(withLiteral('thenLabel', 500))).toContain('seed: 500');
    expect(errorOf(withLiteral('thenLabel', true))).toContain('seed: true');
    expect(errorOf(withLiteral('thenLabel', { a: 1 }))).toContain('seed: {"a":1}');
  });

  it('falls back to a placeholder rather than inlining an unreadable value', () => {
    const message = errorOf(withLiteral('thenLabel', 'x'.repeat(200)));

    expect(message).toContain('seed: <the value you wrote>');
  });

  it('leaves an output or error binding to the schema — nothing to migrate there', () => {
    // `{ value: … }` was never legal on a write, so there is no replacement to
    // show and the schema's own error is the honest one.
    const document = {
      ...baseDocument(),
      steps: [
        {
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          outputs: { timestamp: { value: 1 } },
        },
      ],
    };

    const message = errorOf(document);

    expect(message).not.toContain('has been removed from the workflow format');
    expect(message).toContain('Workflow validation failed');
  });

  it('accepts the migrated form', () => {
    const document = {
      ...baseDocument(),
      storage: {
        defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900 },
        // `is_ready` is seeded as well as `then_label`: an `inputs:` binding
        // reads it, and a key nothing writes is rejected.
        keys: { then_label: { seed: 'sleep-step' }, is_ready: { seed: true } },
      },
      steps: [
        {
          label: 'check-ready',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'control-flow/branch',
          inputs: { condition: 'is_ready', thenLabel: 'then_label' },
        },
      ],
    };

    expect(validateWorkflowType(document)._unsafeUnwrap()).toBe(document);

    // Near miss: a control-flow step may not declare `outputs:`.
    const withOutputs = {
      ...document,
      steps: [{ ...document.steps[0]!, outputs: { result: 'is_ready' } }],
    };
    expect(validateWorkflowType(withOutputs).isErr()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// How a bounded step is spelled
//
// `StepTimeout` is a union, so the schema alone reports every one of these as a
// branch dump. Each of these mistakes is a *reasonable guess* at how the field
// works rather than a typo, so the message has to print the spelling that is
// right — these pin that, not merely the rejection.
// ---------------------------------------------------------------------------

describe('validateWorkflowType — how timeoutMs is spelled', () => {
  function withTimeout(
    timeoutMs: unknown,
    label = 'sleep-step',
  ): Record<string, unknown> {
    const document = baseDocument();
    return {
      ...document,
      steps: [{ ...(document.steps as Record<string, unknown>[])[0]!, label, timeoutMs }],
    };
  }

  function errorOf(document: Record<string, unknown>): string {
    const result = validateWorkflowType(document);
    expect(result.isErr()).toBe(true);
    return result._unsafeUnwrapErr().message;
  }

  it('accepts a whole number of milliseconds and the `unbounded` literal', () => {
    for (const timeoutMs of [30_000, 'unbounded', 1, 2147483647]) {
      const workflow = validateWorkflowType(withTimeout(timeoutMs))._unsafeUnwrap();
      expect(workflow.steps[0]?.timeoutMs).toBe(timeoutMs);
    }

    // The values one step either side of the accepted range are refused.
    expect(errorOf(withTimeout(0))).toContain('is 0');
    expect(errorOf(withTimeout(2147483648))).toContain('exceeds the maximum of 2147483647');
  });

  it('accepts a step that declares nothing — absence inherits the contract', () => {
    const workflow = validateWorkflowType(baseDocument())._unsafeUnwrap();

    expect(workflow.steps[0]).not.toHaveProperty('timeoutMs');
    // Written but empty, it is a spelling error rather than an absence.
    expect(errorOf(withTimeout(null))).toContain('is null');
  });

  it('rejects 0 and says why it is not "no bound"', () => {
    const message = errorOf(withTimeout(0));

    expect(message).toContain('steps[0].timeoutMs');
    expect(message).toContain('is 0, which is not "no bound"');
    expect(message).toContain('timeoutMs: unbounded');
  });

  it('rejects a negative bound', () => {
    expect(errorOf(withTimeout(-1))).toContain('A duration cannot be negative');
  });

  it('rejects null, and names the bare `timeoutMs:` that produces it in YAML', () => {
    const message = errorOf(withTimeout(null));

    expect(message).toContain('is null');
    expect(message).toContain('bare "timeoutMs:"');
    expect(message).toContain('timeoutMs: unbounded');
  });

  it('rejects a bare `timeoutMs:` written in real YAML', () => {
    // The mistake as an author actually makes it: the key typed, the value not
    // yet. YAML parses it to null, which is why null cannot mean "no bound".
    const document = parseConfig(
      [
        'kind: Workflow',
        'formatVersion: "1.0"',
        'name: example',
        'storage:',
        '  defaultStrategy:',
        '    name: lmdb-kv',
        '    valueSizeMax: 1900',
        '  keys:',
        '    sleep_ms:',
        '      seed: 500',
        'steps:',
        '  - label: sleep-step',
        '    plugin: "@rawbox/rawbox-plugin-default"',
        '    specifier: "^1.0.0"',
        '    operation: time/sleep',
        '    timeoutMs:',
        '    inputs:',
        '      ms: sleep_ms',
      ].join('\n'),
      'inline.yaml',
    )._unsafeUnwrap();

    expect(errorOf(document as Record<string, unknown>)).toContain('is null');
  });

  it('rejects a boolean', () => {
    expect(errorOf(withTimeout(false))).toContain('is the boolean false');
  });

  it('rejects a fraction', () => {
    expect(errorOf(withTimeout(1.5))).toContain('not a whole number of milliseconds');
  });

  it('rejects a quoted number and shows it unquoted', () => {
    const message = errorOf(withTimeout('5000'));

    expect(message).toContain('is the string "5000", not a number');
    expect(message).toContain('timeoutMs: 5000');
  });

  it('rejects a bound past the setTimeout ceiling, which would invert it', () => {
    const message = errorOf(withTimeout(2147483648));

    expect(message).toContain('exceeds the maximum of 2147483647');
    expect(message).toContain('TimeoutOverflowWarning');
    expect(message).toContain('timeoutMs: unbounded');
  });

  it('rejects the words an author reaches for meaning "no bound"', () => {
    for (const word of ['never', 'none', 'off', 'infinity']) {
      const message = errorOf(withTimeout(word));
      expect(message).toContain(`is ${JSON.stringify(word)}`);
      expect(message).toContain('The only word this field accepts is unbounded');
    }
  });

  it('corrects the case of an almost-right `Unbounded`', () => {
    expect(errorOf(withTimeout('Unbounded'))).toContain(
      'The literal is exactly unbounded, lower-case and unpadded',
    );
  });

  it('reports every offending step, not the first', () => {
    const document = baseDocument();
    const step = (document.steps as Record<string, unknown>[])[0]!;
    const message = errorOf({
      ...document,
      steps: [
        { ...step, label: 'first', timeoutMs: 0 },
        { ...step, label: 'second', timeoutMs: 'never' },
      ],
    });

    expect(message).toContain('steps[0].timeoutMs (step "first")');
    expect(message).toContain('steps[1].timeoutMs (step "second")');
  });

  it('reports it before the schema does, not as a union branch dump', () => {
    const message = errorOf(withTimeout(0));

    expect(message).not.toContain('Path: "/steps/0/timeoutMs"');
    expect(message).not.toContain('anyOf');
  });
});

// ---------------------------------------------------------------------------
// A field belonging to the other strategy
// pins FORMAT.md, "Validation"
//
// `LmdbKV` and `LmdbFIFO` are closed, so the stray field is rejected either
// way. But they are closed inside a *union*, so the schema alone reports it as
// a branch dump over both variants — the same trap the `{ value: … }` check
// above exists to avoid. These pin the message, not just the rejection.
// ---------------------------------------------------------------------------

describe('validateWorkflowType — a field from the other strategy', () => {
  /**
   * The example from "Validation and errors": a queue the author declared as a
   * key-value cell.
   */
  function withStrategies(strategies: Record<string, unknown>): Record<string, unknown> {
    return {
      ...baseDocument(),
      storage: {
        defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900 },
        keys: {
          ...Object.fromEntries(
            Object.entries(strategies).map(([key, strategy]) => [key, { strategy }]),
          ),
          sleep_ms: { seed: 500 },
        },
      },
    };
  }

  function errorOf(document: Record<string, unknown>): string {
    const result = validateWorkflowType(document);
    expect(result.isErr()).toBe(true);
    return result._unsafeUnwrapErr().message;
  }

  const crossStrategy = () =>
    withStrategies({
      queue_items: { name: 'lmdb-kv', valueSizeMax: 1900, queueSizeMax: 4 },
    });

  it('names the field, the strategy it belongs to, and asks whether that was meant', () => {
    const message = errorOf(crossStrategy());

    expect(message).toContain('storage.keys.queue_items.strategy');
    expect(message).toContain('sets "queueSizeMax"');
    expect(message).toContain('but declares name: lmdb-kv');
    expect(message).toContain('"queueSizeMax" is a field of lmdb-fifo');
    expect(message).toContain('Did you mean name: lmdb-fifo?');
  });

  it('gives the other remedy too — remove it — and says it used to be ignored', () => {
    const message = errorOf(crossStrategy());

    expect(message).toContain('If lmdb-kv is what you meant, remove "queueSizeMax"');
    expect(message).toContain('dropped it silently');
    expect(message).toContain('may have been running as lmdb-kv all along');
    expect(message).toContain('The lmdb-kv strategy takes exactly: name, valueSizeMax.');
  });

  it('is not a union dump: neither variant is listed as a failed branch', () => {
    const message = errorOf(crossStrategy());

    expect(message).not.toContain('anyOf');
    expect(message).not.toContain('must not have additional properties');
    expect(message).not.toContain('must be equal to constant');
    expect(message).not.toContain('Path: "/storage/keys/queue_items/strategy"');
  });

  it('reports the same field on `defaultStrategy`, naming that path', () => {
    const document = {
      ...baseDocument(),
      storage: {
        defaultStrategy: { name: 'lmdb-kv', valueSizeMax: 1900, queueSizeMax: 4 },
        keys: { sleep_ms: { seed: 500 } },
      },
    };

    const message = errorOf(document);

    expect(message).toContain('storage.defaultStrategy sets "queueSizeMax"');
    expect(message).toContain('Did you mean name: lmdb-fifo?');
  });

  it('reports an unknown field as a typo rather than as the other strategy', () => {
    const message = errorOf(
      withStrategies({ queue_items: { name: 'lmdb-fifo', queueSizeMax: 4, valueSizeMax: 1900, ttl: 30 } }),
    );

    expect(message).toContain('storage.keys.queue_items.strategy sets "ttl"');
    expect(message).toContain('which is not a field of lmdb-fifo');
    expect(message).toContain('The lmdb-fifo strategy takes exactly: name, queueSizeMax, valueSizeMax.');
    expect(message).toContain('never silently ignored');
    expect(message).not.toContain('Did you mean name:');
  });

  it('reports every stray field in one pass, not one per run', () => {
    const message = errorOf(
      withStrategies({
        queue_items: { name: 'lmdb-kv', valueSizeMax: 1900, queueSizeMax: 4 },
        other_key: { name: 'lmdb-kv', valueSizeMax: 1900, ttl: 30 },
      }),
    );

    expect(message).toContain('storage.keys.queue_items.strategy');
    expect(message).toContain('storage.keys.other_key.strategy');
  });

  it('leaves an unrecognised `name:` to the schema — there is nothing to compare against', () => {
    const message = errorOf(
      withStrategies({ queue_items: { name: 'nonesuch-kv', valueSizeMax: 1900 } }),
    );

    expect(message).toContain('Workflow validation failed');
    expect(message).not.toContain('takes exactly');
  });

  it('accepts each strategy carrying exactly its own fields', () => {
    // Both LMDB strategies share one store (`validateCoTransactionalStore`,
    // FORMAT.md, "Strategies"), so one document exercises both and asserts that
    // every field is accepted on the strategy that owns it.
    const workflow = validateWorkflowType(
      withStrategies({
        queue_items: { name: 'lmdb-fifo', queueSizeMax: 4, valueSizeMax: 1900 },
        plain_key: { name: 'lmdb-kv', valueSizeMax: 1900 },
      }),
    )._unsafeUnwrap();

    expect(workflow.storage.keys?.queue_items?.strategy).toEqual({
      name: 'lmdb-fifo',
      queueSizeMax: 4,
      valueSizeMax: 1900,
    });
    expect(workflow.storage.keys?.plain_key?.strategy?.name).toBe('lmdb-kv');

    // The same two blocks with the fields swapped are each refused.
    const swapped = errorOf(
      withStrategies({
        queue_items: { name: 'lmdb-fifo', queueSizeMax: 4, valueSizeMax: 1900 },
        plain_key: { name: 'lmdb-kv', valueSizeMax: 1900, queueSizeMax: 4 },
      }),
    );
    expect(swapped).toContain('storage.keys.plain_key.strategy sets "queueSizeMax"');
    expect(swapped).not.toContain('storage.keys.queue_items');
  });

  it('rejects unknown strategy names through schema validation', () => {
    for (const strategy of [
      { name: 'unknown-kv', valueSizeMax: 1900, backend: 'main' },
      { name: 'unknown-fifo', queueSizeMax: 8, valueSizeMax: 1900, backend: 'main' },
    ]) {
      const message = errorOf(withStrategies({ target_key: strategy }));
      expect(message).toContain('Workflow validation failed');
      expect(message).not.toContain('takes exactly');
    }
  });
});

// ---------------------------------------------------------------------------
// Structural storage boundaries at the authoring layer
//
// The schema's `additionalProperties: false` makes a boundary violation
// unrepresentable in an authored *file*. These pin that down so a future schema
// edit cannot quietly relax it.
// ---------------------------------------------------------------------------

describe('validateWorkflowType — structural storage boundaries', () => {
  function withStep(step: Record<string, unknown>): Record<string, unknown> {
    return { ...baseDocument(), steps: [step] };
  }

  const step = () => ({
    label: 's',
    plugin: '@rawbox/rawbox-plugin-default',
    specifier: '^1.0.0',
    operation: 'time/sleep',
    inputs: {} as Record<string, unknown>,
    outputs: {} as Record<string, unknown>,
  });

  it('rejects `workspace:` on an output — writes never leave the workspace', () => {
    const s = step();
    s.outputs = { timestamp: { key: 'k', workspace: 'other-workspace' } };

    expect(validateWorkflowType(withStep(s)).isErr()).toBe(true);
  });

  it('rejects `workflow:` on an output — a step only writes into its own workflow', () => {
    const s = step();
    s.outputs = { timestamp: { key: 'k', workflow: 'other-workflow' } };

    expect(validateWorkflowType(withStep(s)).isErr()).toBe(true);
  });

  it('rejects `workspace:` on an input — reads never cross a workspace', () => {
    const s = step();
    s.inputs = { ms: { key: 'k', workspace: 'other-workspace' } };

    expect(validateWorkflowType(withStep(s)).isErr()).toBe(true);
  });

  it('accepts `workflow:` on an input — cross-workflow reads are the one exception', () => {
    const s = step();
    s.inputs = { ms: { key: 'k', workflow: 'upstream-workflow' } };

    const workflow = validateWorkflowType(withStep(s))._unsafeUnwrap();
    expect(workflow.steps[0]?.inputs).toEqual({
      ms: { key: 'k', workflow: 'upstream-workflow' },
    });

    // `workspace:` beside it is the one thing that is not.
    s.inputs = { ms: { key: 'k', workflow: 'upstream-workflow', workspace: 'w' } };
    expect(validateWorkflowType(withStep(s)).isErr()).toBe(true);
  });

  it('rejects a stray `strategy:` on a location — strategy belongs to the key table', () => {
    const s = step();
    s.inputs = { ms: { key: 'k', strategy: { name: 'lmdb-kv', valueSizeMax: 10 } } };

    expect(validateWorkflowType(withStep(s)).isErr()).toBe(true);
  });

  it('rejects unknown top-level properties — `metadata:`/`settings:` are reserved', () => {
    expect(validateWorkflowType({ ...baseDocument(), metadata: {} }).isErr()).toBe(true);
  });

  it('names the unknown property, which the schema message alone does not', () => {
    // A stray field at the root reports at path "", so "must not have
    // additional properties" would otherwise name nothing at all.
    const result = validateWorkflowType({ ...baseDocument(), metadata: {}, settings: {} });

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain(
      'must not have additional properties: "metadata", "settings"',
    );
  });
});

// ---------------------------------------------------------------------------
// validateStorageSizes — the declared byte budget
//
// The over-limit seed value is the whole of the check. An over-limit
// `{ value: … }` literal used to be measured against the key the resolver
// synthesised for it; with that form removed, a constant is a seed like any
// other and there is nothing left for a separate case to cover.
//
// "A FIFO seed list longer than `queueSizeMax - 1` fails validation" is
// implemented below. It was previously backed out, because the runtime stored a
// FIFO seed as one queue entry and a validator must never reject a document the
// runtime would run. That conflict has since been resolved the other way: an
// `lmdb-fifo` seed MUST be a list and each element becomes one queue entry, so
// the element count *is* the queue's initial depth and the check is sound
// again.
// ---------------------------------------------------------------------------

describe('validateStorageSizes', () => {
  /** A document with a `storage:` block spliced in, and no steps to distract. */
  function withStorage(storage: Record<string, unknown>): Record<string, unknown> {
    return { ...baseDocument(), storage, steps: [] };
  }

  const kv = (valueSizeMax: number) => ({ name: 'lmdb-kv', valueSizeMax });
  const fifo = (queueSizeMax: number, valueSizeMax: number) => ({
    name: 'lmdb-fifo',
    queueSizeMax,
    valueSizeMax,
  });

  function errorOf(storage: Record<string, unknown>): string {
    const result = validateStorageSizes(withStorage(storage) as unknown as Workflow);
    expect(result.isErr()).toBe(true);
    return result._unsafeUnwrapErr().message;
  }

  it('accepts the shipped fixtures', async () => {
    for (const name of ['example.workflow.yaml', 'example.workflow.json']) {
      const document = (await loadFixture(name)) as Workflow;
      expect(validateStorageSizes(document).isOk()).toBe(true);

      // The same document with one seed far past valueSizeMax is refused, so
      // acceptance above is the size rules running, not their absence.
      const oversized = {
        ...document,
        storage: {
          ...document.storage,
          keys: { ...document.storage.keys, huge: { seed: 'x'.repeat(5000) } },
        },
      } as Workflow;
      expect(validateStorageSizes(oversized)._unsafeUnwrapErr().message).toContain(
        'storage.keys.huge.seed',
      );
    }
  });

  it('accepts a seed that fits, and a seed for a key with no strategy override', () => {
    const result = validateStorageSizes(
      withStorage({
        defaultStrategy: kv(1900),
        keys: { sleep_ms: { seed: 500 }, greeting: { seed: 'hello' } },
      }) as unknown as Workflow,
    );

    expect(result.isOk()).toBe(true);

    // Near miss: the same seed, one that no longer fits.
    expect(
      errorOf({
        defaultStrategy: kv(1900),
        keys: { sleep_ms: { seed: 500 }, greeting: { seed: 'h'.repeat(2000) } },
      }),
    ).toContain('storage.keys.greeting.seed');
  });

  it('T10: rejects an over-limit seed value, naming the key and both sizes', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: { ticker: { strategy: kv(100), seed: 'x'.repeat(200) } },
    });

    expect(message).toContain('Storage validation failed');
    expect(message).toContain('storage.keys.ticker.seed');
    expect(message).toContain('202 bytes');
    expect(message).toContain('valueSizeMax of 100');
    expect(message).toContain('storage.keys.ticker.strategy');
    // The value that would be right, not just the one that is wrong.
    expect(message).toContain('Raise storage.keys.ticker.strategy.valueSizeMax to at least 202');
  });

  it('T10: an over-limit seed fails validateWorkflowType, so `verify` catches it', () => {
    const document = withStorage({
      defaultStrategy: kv(10),
      keys: { greeting: { seed: 'x'.repeat(200) } },
    });

    const result = validateWorkflowType(document, 'workflows/big.workflow.yaml');

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('workflows/big.workflow.yaml');
    expect(message).toContain('storage.keys.greeting.seed');
    expect(message).toContain('storage.defaultStrategy');
  });

  it('names storage.defaultStrategy when the key has no override', () => {
    const message = errorOf({
      defaultStrategy: kv(10),
      keys: { greeting: { seed: 'x'.repeat(200) } },
    });

    expect(message).toContain('declared at storage.defaultStrategy');
    expect(message).toContain('Raise storage.defaultStrategy.valueSizeMax to at least 202');
    expect(message).not.toContain('storage.strategies');
  });

  it('reports every over-limit seed in one pass, not just the first', () => {
    const message = errorOf({
      defaultStrategy: kv(10),
      keys: { a: { seed: 'x'.repeat(200) }, b: { seed: 'y'.repeat(300) } },
    });

    expect(message).toContain('storage.keys.a.seed');
    expect(message).toContain('storage.keys.b.seed');
  });

  // -- FIFO seeds: one entry per element -------------------------------------

  it('an lmdb-fifo seed MUST be a list — naming the key, the strategy and the fix', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: { queue_items: { strategy: fifo(1000, 1900), seed: 5 } },
    });

    expect(message).toContain('storage.keys.queue_items.seed is a number');
    expect(message).toContain('lmdb-fifo');
    expect(message).toContain('declared at storage.keys.queue_items.strategy');
    expect(message).toContain('MUST be a list: each element becomes one queue entry');
    // The text that would be right, not just the text that is wrong.
    expect(message).toContain('Write [5] to seed a single entry');
    expect(message).toContain('[] to seed an empty queue');
  });

  it('names the offending kind, not just "invalid"', () => {
    const cases: [unknown, string][] = [
      ['abc', 'a string'],
      [{ a: 1 }, 'a map'],
      [true, 'a boolean'],
      [null, 'null'],
    ];

    for (const [value, kind] of cases) {
      const message = errorOf({
        defaultStrategy: kv(1900),
        keys: { q: { strategy: fifo(1000, 1900), seed: value } },
      });
      expect(message).toContain(`storage.keys.q.seed is ${kind}`);
    }
  });

  it('accepts an empty list — a queue seeded with nothing is legal', () => {
    expect(
      validateStorageSizes(
        withStorage({
          defaultStrategy: kv(1900),
          keys: { q: { strategy: fifo(1000, 1900), seed: [] } },
        }) as unknown as Workflow,
      ).isOk(),
    ).toBe(true);

    // The one thing that is not a list is refused, so `[]` is accepted as a list.
    expect(
      errorOf({
        defaultStrategy: kv(1900),
        keys: { q: { strategy: fifo(1000, 1900), seed: 'not-a-list' } },
      }),
    ).toContain('storage.keys.q.seed is');
  });

  it('leaves an lmdb-kv seed free to be any shape — the rule is the strategy’s', () => {
    expect(
      validateStorageSizes(
        withStorage({
          defaultStrategy: kv(1900),
          keys: { not_a_queue: { seed: 5 }, still_not: { seed: { a: 1 } } },
        }) as unknown as Workflow,
      ).isOk(),
    ).toBe(true);

    // The same scalar under lmdb-fifo is refused: the strategy decides.
    expect(
      errorOf({
        defaultStrategy: kv(1900),
        keys: { not_a_queue: { strategy: fifo(1000, 1900), seed: 5 } },
      }),
    ).toContain('storage.keys.not_a_queue.seed is');
  });

  // -- The list length against the ring's usable capacity --------------------

  it('T12: rejects a FIFO seed list longer than queueSizeMax - 1', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: {
        queue_items: {
          strategy: fifo(4, 1900),
          seed: Array.from({ length: 50 }, (_, i) => `item-${i}`),
        },
      },
    });

    expect(message).toContain('storage.keys.queue_items.seed has 50 elements');
    expect(message).toContain('holds 3 entries');
    expect(message).toContain('queueSizeMax is 4');
    // The reserved slot is the reason, and the author is told it.
    expect(message).toContain('one slot is permanently reserved');
    expect(message).toContain(
      'Raise storage.keys.queue_items.strategy.queueSizeMax to at least 51',
    );
    expect(message).toContain('or seed at most 3 entries');
  });

  it('T12: accepts exactly queueSizeMax - 1 elements, and rejects one more', () => {
    const storageFor = (count: number) => ({
      defaultStrategy: kv(1900),
      keys: {
        q: { strategy: fifo(4, 1900), seed: Array.from({ length: count }, (_, i) => i) },
      },
    });

    expect(
      validateStorageSizes(withStorage(storageFor(3)) as unknown as Workflow).isOk(),
    ).toBe(true);
    expect(errorOf(storageFor(4))).toContain('has 4 elements');
  });

  it('T12: says "entry", not "entries", at the singular capacity of queueSizeMax 2', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: { q: { strategy: fifo(2, 1900), seed: ['a', 'b'] } },
    });

    expect(message).toContain('holds 1 entry');
    expect(message).toContain('or seed at most 1 entry');
  });

  // -- valueSizeMax bounds an element, not the list --------------------------

  it('measures each element of a FIFO seed individually, not the list whole', () => {
    // Three 49-character strings: each packs to 51 bytes and fits in 100, but
    // the array they form packs to 154. It is the elements that get stored, so
    // it is the elements that must fit — this list is fine.
    const item = 'x'.repeat(49);

    expect(
      validateStorageSizes(
        withStorage({
          defaultStrategy: kv(1900),
          keys: { q: { strategy: fifo(1000, 100), seed: [item, item, item] } },
        }) as unknown as Workflow,
      ).isOk(),
    ).toBe(true);

    // One element that no longer fits is refused, whatever the others weigh.
    expect(
      errorOf({
        defaultStrategy: kv(1900),
        keys: { q: { strategy: fifo(1000, 100), seed: [item, 'x'.repeat(100)] } },
      }),
    ).toContain('storage.keys.q.seed');
  });

  it('reports the over-limit element by index, with the per-element rationale', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: { q: { strategy: fifo(1000, 100), seed: ['ok', 'x'.repeat(200), 'ok'] } },
    });

    expect(message).toContain('storage.keys.q.seed[1] is 202 bytes');
    expect(message).toContain('valueSizeMax of 100');
    expect(message).toContain(
      'Each element of an lmdb-fifo seed becomes one queue entry',
    );
    expect(message).toContain('Raise storage.keys.q.strategy.valueSizeMax to at least 202');
    // The elements that fit are not mentioned.
    expect(message).not.toContain('storage.keys.q.seed[0]');
    expect(message).not.toContain('storage.keys.q.seed[2]');
  });

  it('reports every over-limit element in one pass, not just the first', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: {
        q: { strategy: fifo(1000, 10), seed: ['x'.repeat(200), 'ok', 'y'.repeat(300)] },
      },
    });

    expect(message).toContain('storage.keys.q.seed[0]');
    expect(message).toContain('storage.keys.q.seed[2]');
  });

  it('measures a nested element whole — [[a, b, c]] is one entry holding the list', () => {
    const item = 'x'.repeat(49);

    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: { q: { strategy: fifo(1000, 100), seed: [[item, item, item]] } },
    });

    expect(message).toContain('storage.keys.q.seed[0] is 154 bytes');
    expect(message).toContain('valueSizeMax of 100');
  });

  it('does not consult queueSizeMax when sizing an element', () => {
    // Same seed, same valueSizeMax, different queueSizeMax — both large enough
    // to hold the list, so only the size diagnostic fires and it must be
    // identical: capacity has no bearing on how big one entry may be.
    const seed = ['a'.repeat(200)];
    const small = errorOf({
      defaultStrategy: kv(1900),
      keys: { q: { strategy: fifo(2, 4), seed } },
    });
    const large = errorOf({
      defaultStrategy: kv(1900),
      keys: { q: { strategy: fifo(100000, 4), seed } },
    });

    expect(small).toBe(large);
    expect(small).not.toContain('queueSizeMax');
  });

  // -- Key lengths — Rawbox's portability contract ---------------------------
  //
  // pins FORMAT.md, "Storage keys"
  //
  // The limit is `RAWBOX_KEY_SIZE_MAX` (79 bytes), measured on the **author's**
  // key, and it is the same number for every strategy and every `queueSizeMax`.
  // Its predecessor compared the *derived* key against LMDB's 1978, so the
  // cutoff moved: 1978 under `lmdb-kv`, 1964 at `queueSizeMax: 1000`. That
  // movement is what the `queueSizeMax` case below exists to prevent coming
  // back.

  function acceptsKey(key: string, strategy: Record<string, unknown>): boolean {
    return validateStorageSizes(
      withStorage({
        defaultStrategy: kv(1900),
        keys: { [key]: { strategy } },
      }) as unknown as Workflow,
    ).isOk();
  }

  it('K1: accepts a 79-byte key and rejects an 80-byte one, identically for both strategies', () => {
    expect(RAWBOX_KEY_SIZE_MAX).toBe(79);

    for (const strategy of [kv(10), fifo(1000, 10)]) {
      expect(acceptsKey('k'.repeat(RAWBOX_KEY_SIZE_MAX), strategy)).toBe(true);
      expect(acceptsKey('k'.repeat(RAWBOX_KEY_SIZE_MAX + 1), strategy)).toBe(false);
    }
  });

  it('K1: the cutoff is bytes, not characters — though no legal key can show it', () => {
    // `measureKeySize` is UTF-8 byte length, and the rule is still written over
    // bytes: a 40-character key of 2-byte characters is 80 bytes and is over
    // the limit; 39 of them is 78 and is not.
    const keyLabel = 'Storage key';
    expect(checkKeySize({ key: 'é'.repeat(39), keyLabel })).toBeUndefined();
    expect(checkKeySize({ key: 'é'.repeat(40), keyLabel })).toContain('80 bytes');

    // But neither key survives the character set, which admits ASCII
    // only — so every key a document may actually contain measures one byte per
    // character, and the byte/character distinction is unobservable through a
    // key that passes. The 79 stays a byte count regardless; that is what the
    // two assertions above pin, and they call `checkKeySize` directly because
    // nothing else can reach it with a multi-byte key any more.
    expect(acceptsKey('é'.repeat(39), kv(10))).toBe(false);
    expect(acceptsKey('é'.repeat(40), kv(10))).toBe(false);
  });

  it('K2: queueSizeMax does not move the cutoff', () => {
    const key = 'q'.repeat(RAWBOX_KEY_SIZE_MAX);
    const tooLong = 'q'.repeat(RAWBOX_KEY_SIZE_MAX + 1);

    // Under the old rule the derived key grew with the digit count, so a key
    // acceptable at `queueSizeMax: 2` could be refused at `2 ** 30`. Both ends
    // of that range now answer the same, and so does `lmdb-kv`.
    for (const queueSizeMax of [2, 1000, 2 ** 30]) {
      expect(acceptsKey(key, fifo(queueSizeMax, 10))).toBe(true);
      expect(acceptsKey(tooLong, fifo(queueSizeMax, 10))).toBe(false);
    }

    // And the diagnostic itself is byte-identical across the range: nothing in
    // it can be a function of the strategy.
    const at2 = errorOf({
      defaultStrategy: kv(1900),
      keys: { [tooLong]: { strategy: fifo(2, 10) } },
    });
    const atHuge = errorOf({
      defaultStrategy: kv(1900),
      keys: { [tooLong]: { strategy: fifo(2 ** 30, 10) } },
    });
    const atKv = errorOf({
      defaultStrategy: kv(1900),
      keys: { [tooLong]: { strategy: kv(10) } },
    });

    expect(at2).toBe(atHuge);
    expect(at2).toBe(atKv);
  });

  it('K4: the diagnostic names the key, its length and the limit — and not the derivation', () => {
    const key = 'k'.repeat(80);
    const message = errorOf({ defaultStrategy: kv(1900), keys: { [key]: { strategy: fifo(1000, 10) } } });

    expect(message).toContain(JSON.stringify(key));
    expect(message).toContain('storage.keys');
    expect(message).toContain('80 bytes long');
    expect(message).toContain("Rawbox's maximum storage key size of 79 bytes");
    expect(message).toContain('Shorten the key to at most 79 bytes');
    expect(message).toContain('not configurable');

    // The derivation is no longer the author's concern, and neither is LMDB:
    // an author must not go looking for a backend setting to change.
    expect(message).not.toContain('fifo:');
    expect(message).not.toContain('derived');
    expect(message).not.toContain('queueSizeMax');
    expect(message).not.toContain('LMDB');
    expect(message).not.toContain('1978');
    expect(message).not.toContain('511');
  });

  it('reports a value that cannot be msgpack-encoded rather than throwing', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    const message = errorOf({ defaultStrategy: kv(1900), keys: { bad: { seed: cyclic } } });

    expect(message).toContain('storage.keys.bad.seed cannot be stored');
    expect(message).toContain('cycles, out-of-range BigInt and Symbol');
  });

  // -- Keys bound only by a step ---------------------------------------------
  //
  // A key named in a binding and declared nowhere is legal — it resolves
  // through `strategies[key] ?? defaultStrategy` — and is written at run time.
  // It used to be swept by neither static check, so an over-long one passed
  // `verify` and failed hard at the first write.

  it('K3: checks the length of a key bound only by a step', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900), keys: { sleep_ms: { seed: 500 } } },
      steps: [
        {
          label: 'sleep-step',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'sleep_ms' },
          outputs: { timestamp: 'k'.repeat(RAWBOX_KEY_SIZE_MAX + 1) },
        },
      ],
    };

    const result = validateStorageSizes(document as unknown as Workflow);

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('bound at steps[0].outputs.timestamp');
    expect(message).toContain('declared nowhere in storage:');
    expect(message).toContain("Rawbox's maximum storage key size of 79 bytes");
  });

  it('does not check a cross-workflow input as one of its own keys', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          label: 'drain-step',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: {
            prev: {
              key: 'k'.repeat(RAWBOX_KEY_SIZE_MAX + 1),
              workflow: 'upstream-workflow',
            },
          },
        },
      ],
    };

    // The key is over-long, but it is another workflow's key: this document
    // only reads it, and the workflow that declares it is where it must be
    // checked and charged.
    expect(validateStorageSizes(document as unknown as Workflow).isOk()).toBe(true);

    // Bare, the same over-long key is this workflow's own and is refused.
    const bare = {
      ...document,
      steps: [{ ...document.steps[0]!, inputs: { prev: 'k'.repeat(RAWBOX_KEY_SIZE_MAX + 1) } }],
    };
    expect(validateStorageSizes(bare as unknown as Workflow).isErr()).toBe(true);
  });

  // -- The key character set -------------------------------------------------
  // pins FORMAT.md, "Storage keys"
  //
  // The point is portability: length alone does not make a key usable as a
  // filename, a path segment or a column value. `:` is excluded because it
  // separates the parts of `fifo:<key>:data:<n>`.

  it('rejects a key outside [A-Za-z0-9_.-]+, naming the offending characters', () => {
    for (const [key, offending] of [
      ['user/profile', '"/"'],
      ['fifo:queue', '":"'],
      ['two words', '" "'],
      ['tab\there', '"\\t"'],
      ['nul\0key', '"\\u0000"'],
      ['café', '"é"'],
    ] as const) {
      const message = errorOf({
        defaultStrategy: kv(1900),
        keys: { [key]: { strategy: kv(10) } },
      });

      expect(message).toContain(JSON.stringify(key));
      expect(message).toContain(`contains ${offending}`);
      expect(message).toContain('MUST match [A-Za-z0-9_.-]+');
      expect(message).toContain('using only those');
      expect(message).toContain('not configurable');
    }
  });

  it('names the empty key as empty rather than listing no characters', () => {
    const message = errorOf({ defaultStrategy: kv(1900), keys: { '': { seed: 1 } } });

    expect(message).toContain('is empty');
    expect(message).toContain('MUST match [A-Za-z0-9_.-]+');
    expect(message).not.toContain('contains ,');
  });

  it('explains why ":" is excluded, since nothing else would say so', () => {
    const message = errorOf({
      defaultStrategy: kv(1900),
      keys: { 'a:b': { strategy: kv(10) } },
    });

    expect(message).toContain('fifo:<key>:data:<n>');
  });

  it('accepts every character the set admits, in either case', () => {
    const key = 'Abc.def-ghi_JKL.0123456789';

    expect(
      validateStorageSizes(
        withStorage({
          defaultStrategy: kv(1900),
          keys: { [key]: { seed: 1 } },
        }) as unknown as Workflow,
      ).isOk(),
    ).toBe(true);

    // One character past the set is refused, so the set is what is checked.
    expect(
      errorOf({ defaultStrategy: kv(1900), keys: { [`${key}!`]: { seed: 1 } } }),
    ).toContain('contains "!"');
  });

  it('checks the character set of a key bound only by a step, too', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900), keys: { sleep_ms: { seed: 500 } } },
      steps: [
        {
          label: 'sleep-step',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'sleep_ms' },
          outputs: { timestamp: 'slept/at' },
        },
      ],
    };

    const result = validateStorageSizes(document as unknown as Workflow);

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('bound at steps[0].outputs.timestamp');
    expect(message).toContain('contains "/"');
  });

  it('leaves a cross-workflow read out of the character-set check as well', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          label: 'drain-step',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { prev: { key: 'their/key', workflow: 'upstream-workflow' } },
        },
      ],
    };

    expect(validateStorageSizes(document as unknown as Workflow).isOk()).toBe(true);

    // Without `workflow:` the same key is this workflow's own and is refused.
    const bare = {
      ...document,
      steps: [{ ...document.steps[0]!, inputs: { prev: 'their/key' } }],
    };
    expect(
      validateStorageSizes(bare as unknown as Workflow)._unsafeUnwrapErr().message,
    ).toContain('contains "/"');
  });

  // -- A key read but never written ------------------------------------------
  // pins FORMAT.md, "Storage keys"
  //
  // Not a style complaint: an unwritten `lmdb-kv` key reads as "Value not
  // found" and an unwritten `lmdb-fifo` key as "Queue empty", so the workflow
  // cannot run. Two exclusions decide whether the rule is correct — a
  // cross-workflow read is another workflow's responsibility, and a write by
  // *any* step counts whatever the order.

  /** A document whose one step reads `key` and writes nothing else. */
  function readsOnly(key: string, storage: Record<string, unknown>) {
    return {
      ...baseDocument(),
      storage,
      steps: [
        {
          label: 'reader',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: key },
        },
      ],
    } as unknown as Workflow;
  }

  it('rejects a key read but never written, naming the key, the binding and both fixes', () => {
    const result = validateStorageSizes(
      readsOnly('sleep_ms', { defaultStrategy: kv(1900) }),
    );

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;

    expect(message).toContain('steps[0].inputs.ms (step "reader")');
    expect(message).toContain('reads storage key "sleep_ms"');
    expect(message).toContain('no step writes it and no storage.keys entry seeds it');
    // Both fixes, not just the diagnosis.
    expect(message).toContain('seed it — set storage.keys.sleep_ms.seed');
    expect(message).toContain("name \"sleep_ms\" in some step's outputs: or errors:");
    expect(message).toContain('A write by any step counts, whatever the order');
  });

  it('says how the read fails, per the strategy the key resolves to', () => {
    expect(
      validateStorageSizes(
        readsOnly('cell', { defaultStrategy: kv(1900) }),
      )._unsafeUnwrapErr().message,
    ).toContain('the read fails with "Value not found"');

    expect(
      validateStorageSizes(
        readsOnly('queue', {
          defaultStrategy: kv(1900),
          keys: { queue: { strategy: fifo(1000, 1900) } },
        }),
      )._unsafeUnwrapErr().message,
    ).toContain('the read fails with "Queue empty"');
  });

  it('accepts a seeded key, and one declared under strategies is not thereby written', () => {
    expect(
      validateStorageSizes(
        readsOnly('sleep_ms', {
          defaultStrategy: kv(1900),
          keys: { sleep_ms: { seed: 500 } },
        }),
      ).isOk(),
    ).toBe(true);

    // A strategy declares how the key stores, not that anything ever puts
    // something in it — so it does not satisfy the rule.
    expect(
      validateStorageSizes(
        readsOnly('sleep_ms', {
          defaultStrategy: kv(1900),
          keys: { sleep_ms: { strategy: kv(1900) } },
        }),
      ).isErr(),
    ).toBe(true);
  });

  it('does not flag a `{ key, workflow }` cross-workflow read', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          label: 'drain-step',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { prev: { key: 'upstream_result', workflow: 'upstream-workflow' } },
        },
      ],
    };

    // That key is `upstream-workflow`'s to write. Flagging it would reject a
    // legitimate document.
    expect(validateStorageSizes(document as unknown as Workflow).isOk()).toBe(true);

    // The same read with no `workflow:` is this workflow's own, and is flagged.
    const bare = {
      ...document,
      steps: [{ ...document.steps[0]!, inputs: { prev: 'upstream_result' } }],
    };
    expect(
      validateStorageSizes(bare as unknown as Workflow)._unsafeUnwrapErr().message,
    ).toContain('reads storage key "upstream_result"');
  });

  it('does not flag a key read at step 1 and written at step 5 — order is not analysed', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          label: 'read-first',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'accumulator' },
        },
        ...['b', 'c', 'd'].map((label) => ({
          label,
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: {},
        })),
        {
          label: 'write-last',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          outputs: { timestamp: 'accumulator' },
        },
      ],
    };

    // Fails on the first run and works thereafter: a legitimate pattern for
    // state that accumulates across runs, so no order analysis is attempted.
    expect(validateStorageSizes(document as unknown as Workflow).isOk()).toBe(true);

    // Remove the write and the same read has nothing behind it.
    const unwritten = { ...document, steps: document.steps.slice(0, -1) };
    expect(
      validateStorageSizes(unwritten as unknown as Workflow)._unsafeUnwrapErr().message,
    ).toContain('reads storage key "accumulator"');
  });

  it('counts an `errors:` binding as a write, like an `outputs:` one', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          label: 'reader',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'last_error' },
          errors: { message: 'last_error' },
        },
      ],
    };

    expect(validateStorageSizes(document as unknown as Workflow).isOk()).toBe(true);

    const withoutErrors = {
      ...document,
      steps: [{ ...document.steps[0]!, errors: undefined }],
    };
    expect(
      validateStorageSizes(withoutErrors as unknown as Workflow)._unsafeUnwrapErr().message,
    ).toContain('reads storage key "last_error"');
  });

  it('reports one line per unwritten key, not one per binding that reads it', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          label: 'first',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'missing' },
        },
        {
          label: 'second',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'missing' },
        },
      ],
    };

    const message = validateStorageSizes(
      document as unknown as Workflow,
    )._unsafeUnwrapErr().message;

    expect(message.split('reads storage key')).toHaveLength(2);
    expect(message).toContain('(step "first")');
    expect(message).not.toContain('(step "second")');
  });

  it('names the step by index when it has no label', () => {
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv(1900) },
      steps: [
        {
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: { ms: 'missing' },
        },
      ],
    };

    const message = validateStorageSizes(
      document as unknown as Workflow,
    )._unsafeUnwrapErr().message;

    expect(message).toContain('steps[0].inputs.ms reads storage key "missing"');
  });
});

// ---------------------------------------------------------------------------
// One workflow, one store
// pins FORMAT.md, "Strategies" and "Validation"
//
// One step's outputs are written and the next step's inputs are read in a single
// transaction (`syncData`), and a transaction cannot span two stores — so a
// document whose keys resolve to more than one store cannot run, and is rejected
// at verify time where the author is looking.
// ---------------------------------------------------------------------------

describe('validateWorkflowType — every key in one store', () => {
  const kv = { name: 'lmdb-kv', valueSizeMax: 1900 };
  const fifo = { name: 'lmdb-fifo', queueSizeMax: 8, valueSizeMax: 1900 };

  /** `baseDocument`'s steps and identity, with a `storage:` block spliced in. */
  function withStorage(storage: Record<string, unknown>): Record<string, unknown> {
    return { ...baseDocument(), storage };
  }

  function errorOf(storage: Record<string, unknown>): string {
    const result = validateWorkflowType(withStorage(storage));
    expect(result.isErr()).toBe(true);
    return result._unsafeUnwrapErr().message;
  }

  it('verifies an all-LMDB document, cells and queues together', () => {
    // `lmdb-kv` and `lmdb-fifo` are two key layouts inside ONE environment, and
    // one `transactionSync` writes both — so a cell beside a queue is
    // co-transactional and must not be reported. This is the false positive a
    // per-strategy identity would produce.
    const document = withStorage({
      defaultStrategy: kv,
      keys: {
        queue_items: { strategy: fifo, seed: ['a', 'b'] },
        plain_key: { strategy: kv },
        sleep_ms: { seed: 500 },
      },
    });

    expect(validateWorkflowType(document)._unsafeUnwrap()).toBe(document);

    // A queue field on the cell is the one thing wrong with this near miss.
    expect(
      errorOf({
        defaultStrategy: kv,
        keys: {
          queue_items: { strategy: fifo, seed: ['a', 'b'] },
          plain_key: { strategy: { ...kv, queueSizeMax: 8 } },
          sleep_ms: { seed: 500 },
        },
      }),
    ).toContain('storage.keys.plain_key.strategy sets "queueSizeMax"');
  });

  it('does not reach a { key, workflow } cross-workflow read', () => {
    // The key names ANOTHER workflow's box. That workflow owns it, writes it
    // and stores it — wherever it stores it — and it is not part of this
    // workflow's transaction, so this document is co-transactional and
    // verifies. The same exclusion the budget and the unwritten-read rule
    // already make.
    const document = {
      ...baseDocument(),
      storage: { defaultStrategy: kv, keys: { sleep_ms: { seed: 500 } } },
      steps: [
        {
          label: 'read-upstream',
          plugin: '@rawbox/rawbox-plugin-default',
          specifier: '^1.0.0',
          operation: 'time/sleep',
          inputs: {
            ms: 'sleep_ms',
            // Held in another store by `upstream-workflow`, which is that
            // document's business and not this one's.
            other: { key: 'their_cache', workflow: 'upstream-workflow' },
          },
          outputs: { timestamp: 'slept_at' },
        },
      ],
    };

    expect(validateWorkflowType(document)._unsafeUnwrap()).toBe(document);

    // The same document with the foreign read made local needs a seed or a
    // writer, and has neither.
    const local = {
      ...document,
      steps: [
        {
          ...document.steps[0]!,
          inputs: { ms: 'sleep_ms', other: 'their_cache' },
        },
      ],
    };
    expect(
      validateStorageSizes(local as unknown as Workflow)._unsafeUnwrapErr().message,
    ).toContain('reads storage key "their_cache"');
  });

  it('leaves a document the schema rejects to the schema', () => {
    // The check reads resolved strategy fields — `backend:` among them — so it
    // runs only after the schema has accepted the document. A strategy with no
    // recognised `name:` has no store to ask about, and the author needs the
    // schema's error rather than a second opinion about stores.
    const message = errorOf({
      defaultStrategy: kv,
      keys: {
        cache_entry: { strategy: { name: 'nonesuch-kv', valueSizeMax: 1900 } },
        sleep_ms: { seed: 500 },
      },
    });

    expect(message).toContain('Workflow validation failed');
    expect(message).not.toContain('are in different stores');
  });
});

// ---------------------------------------------------------------------------
// collectBoundStorageKeys — the sweep the budget is built on
// ---------------------------------------------------------------------------

describe('collectBoundStorageKeys', () => {
  it('sweeps the shipped fixture, in binding order, excluding what it must', async () => {
    const document = await loadFixture('example.workflow.yaml');

    // Every shorthand and long-form binding across the three steps, first
    // occurrence only. One thing is deliberately absent: `upstream_result`, a
    // `{ key, workflow }` cross-workflow read. Those bytes belong to
    // `upstream-workflow`'s budget, and a workspace total is a plain sum over
    // workflows, so counting them here double-counts them.
    //
    // `then_label` and `else_label` — the branch step's jump targets — are
    // present, and that is what removing `{ value: … }` changed: they used to be
    // `{ value: … }` literals carrying no key at all, swept by nothing and
    // budgeted nowhere, because the resolver synthesised a key for them after
    // this sweep had run. They are now ordinary seeded keys, so the sweep sees
    // them like any other.
    expect(collectBoundStorageKeys(document)).toEqual([
      'sleep_ms',
      'sleep_done_at',
      'sleep_error',
      'queue_items',
      'drained_count',
      'drain_error',
      'is_ready',
      'then_label',
      'else_label',
      'branch_error',
    ]);
  });

  it('deduplicates a key bound by more than one step, and tolerates a document with no steps', () => {
    const document = {
      steps: [
        { inputs: { a: 'shared' }, outputs: { b: 'shared' } },
        { errors: { message: 'shared' } },
      ],
    };

    expect(collectBoundStorageKeys(document)).toEqual(['shared']);
    expect(collectBoundStorageKeys({ steps: [] })).toEqual([]);
    expect(collectBoundStorageKeys({})).toEqual([]);
    expect(collectBoundStorageKeys(undefined)).toEqual([]);
  });

  // One traversal, two rules. `collectBoundStorageKeys` is a view over
  // `collectStorageBindingList` rather than a second walk, so the budget and
  // the unwritten-read check can never disagree about what a document
  // binds.
  it('is a view over one traversal that keeps roles and cross-workflow reads', () => {
    const document = {
      steps: [
        {
          label: 'read-step',
          inputs: { a: 'local', b: { key: 'theirs', workflow: 'other-flow' } },
          outputs: { c: 'written' },
        },
      ],
    };

    expect(collectStorageBindingList(document)).toEqual([
      {
        key: 'local',
        role: 'inputs',
        path: 'steps[0].inputs.a',
        stepLabel: 'read-step',
        bindingWorkflow: undefined,
        keyWorkflow: undefined,
        owningWorkflow: undefined,
        crossWorkflow: false,
      },
      {
        key: 'theirs',
        role: 'inputs',
        path: 'steps[0].inputs.b',
        stepLabel: 'read-step',
        // The binding names the owner; this document's `storage:` block does
        // not exist at all, so the key table names nobody. Both spellings feed
        // the one `owningWorkflow` every reader now uses.
        bindingWorkflow: 'other-flow',
        keyWorkflow: undefined,
        owningWorkflow: 'other-flow',
        crossWorkflow: true,
      },
      {
        key: 'written',
        role: 'outputs',
        path: 'steps[0].outputs.c',
        stepLabel: 'read-step',
        bindingWorkflow: undefined,
        keyWorkflow: undefined,
        owningWorkflow: undefined,
        crossWorkflow: false,
      },
    ]);

    // The budget's view drops the cross-workflow read, exactly as before.
    expect(collectBoundStorageKeys(document)).toEqual(['local', 'written']);
  });

  // -------------------------------------------------------------------------
  // The budget over the shipped fixture — 10 keys, not 5
  //
  // Every figure below is derived by hand, not read back out of
  // `budgetForStorage`. overhead(k) = LMDB_INDEX_POINTER + LMDB_NODE_HEADER + k
  //                                = 2 + 8 + k = k + 10.
  //
  // `example.workflow.yaml` declares `defaultStrategy: lmdb-kv, valueSizeMax
  // 1900` and five `storage.keys` entries, of which one (`queue_items`) states
  // a strategy of its own.
  //
  // Both calls below go through `boxStorageFor`, never `document.storage`
  // spread directly. That is not a stylistic preference: `BoxStorage` is
  // `{ defaultStrategy, strategies?, seed?, boundKeyList? }` and every field
  // past the first is optional, so a raw `{ defaultStrategy, keys }` still
  // TYPE-CHECKS as one and charges **nothing** — this whole table would come
  // back as an empty list and two zeroes, and the assertions that survived
  // would pass for the wrong reason.
  //
  // DECLARED — the `storage.keys` entries, in document order:
  //
  //   queue_items   lmdb-fifo, queueSizeMax 1000, valueSizeMax 1900
  //                 dataKeyLen = len("fifo:queue_items:data:") + digits(999)
  //                            = (5 + 11 + 6) + 3                    =      25
  //                 in-page?  25 + 1900 = 1925 ≤ 2013, yes
  //                 slot      = overhead(25) + 1900 = 35 + 1900      =   1 935
  //                 slots     = (1000 - 1) * 1935                    = 1933 065
  //                 head      = overhead(len("fifo:queue_items:head")) + 9
  //                           = overhead(21) + 9 = 31 + 9            =      40
  //                 tail      = same                                 =      40
  //                                                                    -------
  //                                                                   1933 145
  //                 entries   = 999 + 2                              =    1001
  //
  //   sleep_ms      lmdb-kv (defaultStrategy), key 8 bytes
  //                 8 + 1900 = 1908 ≤ 2013, in-page
  //                 overhead(8) + 1900 = 18 + 1900                   =   1 918
  //   is_ready      identical, key 8 bytes                           =   1 918
  //   then_label    lmdb-kv, key 10 bytes  overhead(10) + 1900       =   1 920
  //   else_label    identical, key 10 bytes                          =   1 920
  //
  //   declared total                                                 = 1940 821
  //   declared entries = 1001 + 1 + 1 + 1 + 1                        =    1005
  //
  // BOUND — named by a step binding, declared nowhere. All resolve to
  // `defaultStrategy` (lmdb-kv, valueSizeMax 1900), all in-page:
  //
  //   sleep_done_at  13 bytes  overhead(13) + 1900 = 23 + 1900       =   1 923
  //   sleep_error    11 bytes  overhead(11) + 1900 = 21 + 1900       =   1 921
  //   drained_count  13 bytes                                        =   1 923
  //   drain_error    11 bytes                                        =   1 921
  //   branch_error   12 bytes  overhead(12) + 1900 = 22 + 1900       =   1 922
  //                                                                    -------
  //   bound total                                                    =   9 610
  //   bound entries                                                  =       5
  //
  // NOT counted: `upstream_result`, a `{ key, workflow }` cross-workflow read —
  // the owning workflow's bytes. That is now the only exclusion. `check-ready`'s
  // two jump targets used to be `{ value: … }` literals and escaped the budget
  // entirely, because the key they were stored under did not exist until after
  // this sweep ran; as seeded keys they are counted above, among the declared.
  //
  //   dataBytesMax = 1 940 821 + 9 610                               = 1950 431
  //   entryCount   = 1005 + 5                                        =    1010
  //
  //   recommendedVolumeBytes = ceil((1950431 * 4 + 262144) / 4096) * 4096
  //                          = ceil(8 063 868 / 4096) * 4096
  //                          = ceil(1968.717...) * 4096 = 1969 * 4096
  //                                                                  = 8065 024
  // -------------------------------------------------------------------------

  it("covers 10 keys of the shipped fixture, not the 5 it declares", async () => {
    const document = (await loadFixture('example.workflow.yaml')) as Workflow;

    const declaredOnly = budgetForStorage(boxStorageFor(document.storage));
    const withBindings = budgetForStorage({
      ...boxStorageFor(document.storage),
      boundKeyList: collectBoundStorageKeys(document),
    });

    // What the budget used to report: the declared keys only, and an
    // under-count of 9,610 bytes against what the workflow can actually write.
    expect(declaredOnly.keyBudgetList).toHaveLength(5);
    expect(declaredOnly.dataBytesMax).toBe(1_940_821);
    expect(declaredOnly.entryCount).toBe(1005);

    expect(
      withBindings.keyBudgetList.map((keyBudget) => [
        keyBudget.key,
        keyBudget.source,
        keyBudget.dataBytesMax,
      ]),
    ).toEqual([
      ['queue_items', 'declared', 1_933_145],
      ['sleep_ms', 'declared', 1918],
      ['is_ready', 'declared', 1918],
      ['then_label', 'declared', 1920],
      ['else_label', 'declared', 1920],
      ['sleep_done_at', 'bound', 1923],
      ['sleep_error', 'bound', 1921],
      ['drained_count', 'bound', 1923],
      ['drain_error', 'bound', 1921],
      ['branch_error', 'bound', 1922],
    ]);

    expect(withBindings.dataBytesMax).toBe(1_950_431);
    expect(withBindings.dataBytesMax - declaredOnly.dataBytesMax).toBe(9610);
    expect(withBindings.entryCount).toBe(1010);
    // Page model: leaf shares accumulated fractionally and
    // rounded once — a leaf page belongs to the dbi, not to a key:
    //   queue_items  999 data slots, node 2+8+even(25)+even(1918) = 1954,
    //                floor(4080/1954) = 2 -> 999 / 1.1        = 908.181818
    //                head+tail, node 60, floor(4080/60) = 68  =   0.053476
    //   9 kv keys    node <= 1942, 2 to a page -> 1 / 1.1 each =   8.181818
    //                                                           -----------
    //   pageCountMax                            ceil(916.417112) =       917
    //   (8192 + 6144 + 4096 * 917) * 1.15 = 4,335,923.2 -> 1059 pages
    expect(withBindings.recommendedVolumeBytes).toBe(4_337_664);

    // The cross-workflow read is absent from the budget entirely, not merely
    // charged elsewhere: counting it here would double-count it against
    // `upstream-workflow` in a workspace total, which is a plain sum.
    expect(
      withBindings.keyBudgetList.map((keyBudget) => keyBudget.key),
    ).not.toContain('upstream_result');
  });
});

// ---------------------------------------------------------------------------
// validateResolvedWorkflow — the runtime model
// ---------------------------------------------------------------------------

describe('validateResolvedWorkflow', () => {
  it('accepts a resolved workflow, and refuses it once a required field is gone', () => {
    expect(validateResolvedWorkflow(baseResolved()).isOk()).toBe(true);

    const { pluginPathList: _removed, ...incomplete } = baseResolved();
    expect(validateResolvedWorkflow(incomplete)._unsafeUnwrapErr().message).toContain(
      'Resolved workflow validation failed',
    );
  });

  it('rejects a resolved workflow missing pluginPathList', () => {
    const workflow = { name: 'invalid', stepList: [] };
    const result = validateResolvedWorkflow(workflow);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Resolved workflow validation failed');
  });

  it('does not require `kind:` — a resolved workflow never comes from a file', () => {
    expect(validateResolvedWorkflow(baseResolved()).isOk()).toBe(true);
    // The same object is *not* a valid authoring document, which is precisely why
    // the two models need separate entry points.
    expect(validateWorkflowType(baseResolved())._unsafeUnwrapErr().message).toContain(
      'no "kind:" field',
    );
  });
});

// ---------------------------------------------------------------------------
// validateStorageBoundaries — the boundary rules a schema cannot state
// ---------------------------------------------------------------------------

describe('validateStorageBoundaries', () => {
  it('accepts a workflow whose locations stay inside their boundaries', () => {
    expect(validateStorageBoundaries(baseResolved(), 'test-workspace').isOk()).toBe(true);

    // The same workflow with one output pointed at another workspace is refused.
    const crossing = baseResolved();
    crossing.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workspace: 'other-workspace' },
    } as never;
    expect(
      validateStorageBoundaries(crossing, 'test-workspace')._unsafeUnwrapErr().message,
    ).toContain('output "timestamp" declares a "workspace" property');
  });

  it('accepts a cross-workflow read on an input', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.input = {
      ms: { key: 'upstream_result', strategy: KV, workflow: 'upstream-workflow' },
    };

    expect(validateStorageBoundaries(workflow, 'test-workspace').isOk()).toBe(true);

    // The same `workflow:` on an output is a write into another workflow.
    workflow.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workflow: 'upstream-workflow' },
    } as never;
    expect(
      validateStorageBoundaries(workflow, 'test-workspace')._unsafeUnwrapErr().message,
    ).toContain('A step may only write into its own workflow');
  });

  it('REJECTS an output that names another workspace', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workspace: 'other-workspace' },
    } as never;

    const result = validateStorageBoundaries(workflow, 'test-workspace');

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('Storage boundary validation failed');
    expect(message).toContain('output "timestamp"');
    expect(message).toContain('other-workspace');
    expect(message).toContain('never write to another workspace');
  });

  it('REJECTS an input that names another workspace', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.input = {
      ms: { key: 'k', strategy: KV, workspace: 'other-workspace' },
    } as never;

    const result = validateStorageBoundaries(workflow, 'test-workspace');

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('input "ms"');
    expect(message).toContain('never read from another workspace');
  });

  it('REJECTS an output that names another workflow', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workflow: 'other-workflow' },
    } as never;

    const result = validateStorageBoundaries(workflow, 'test-workspace');

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('only write into its own workflow');
    expect(message).toContain('other-workflow');
  });

  it('REJECTS an error location that names another workflow', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.error = {
      message: { key: 'k', strategy: KV, workflow: 'other-workflow' },
    } as never;

    const result = validateStorageBoundaries(workflow, 'test-workspace');

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('error "message"');
  });

  it('rejects a workspace property even when it names the current workspace', () => {
    // It is still not part of the model, and `buildBoxRecord` would drop it
    // silently — reporting beats discarding.
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workspace: 'test-workspace' },
    } as never;

    expect(validateStorageBoundaries(workflow, 'test-workspace').isErr()).toBe(true);
  });

  it('rejects an unknown storage property', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.input = {
      ms: { key: 'k', strategy: KV, ttl: 30 },
    } as never;

    const result = validateStorageBoundaries(workflow, 'test-workspace');

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('unknown storage property "ttl"');
  });

  it('rejects an empty `workflow` on an input, which would silently fall back', () => {
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.input = {
      ms: { key: 'k', strategy: KV, workflow: '' },
    };

    const result = validateStorageBoundaries(workflow, 'test-workspace');

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('empty "workflow" property');
  });

  it('identifies the offending step by label, and by index when unlabelled', () => {
    const labelled = baseResolved();
    labelled.stepList[0]!.storageLocation.output = {
      t: { key: 'k', strategy: KV, workspace: 'elsewhere' },
    } as never;
    expect(validateStorageBoundaries(labelled, 'ws')._unsafeUnwrapErr().message).toContain(
      'Step "sleep-step"',
    );

    const unlabelled = baseResolved();
    delete unlabelled.stepList[0]!.label;
    unlabelled.stepList[0]!.storageLocation.output = {
      t: { key: 'k', strategy: KV, workspace: 'elsewhere' },
    } as never;
    expect(validateStorageBoundaries(unlabelled, 'ws')._unsafeUnwrapErr().message).toContain(
      'Step #0',
    );
  });

  it('is doubled by the store schemas, which now close the same hole', () => {
    // `WriteBoxLocation`/`ReadBoxLocation` are `StrictObject`s, so a stray
    // property no longer passes the schema to be silently discarded by
    // `buildBoxRecord`. This test used to assert the opposite, back when the
    // schemas did not in fact close the hole.
    const writeValidator = Compile(WriteBoxLocation);
    const readValidator = Compile(ReadBoxLocation);

    expect(
      writeValidator.Check({ key: 'k', strategy: KV, workflow: 'other', workspace: 'other' }),
    ).toBe(false);
    expect(readValidator.Check({ key: 'k', strategy: KV, workspace: 'other' })).toBe(false);

    // …and so does the ResolvedWorkflow schema that embeds them.
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workspace: 'other-workspace' },
    } as never;
    expect(validateResolvedWorkflow(workflow).isErr()).toBe(true);
  });

  it('is still load-bearing: it says what the schema cannot', () => {
    // The schema can say `workspace` is not a property of a write location. It
    // cannot say that a step may never write outside its own workspace, nor
    // which workspace was named — which is the whole of a usable diagnostic.
    // That is why this check survives the schemas being closed, and why
    // `startFunc` runs it first.
    const workflow = baseResolved();
    workflow.stepList[0]!.storageLocation.output = {
      timestamp: { key: 'k', strategy: KV, workspace: 'other-workspace' },
    } as never;

    // The schema names the property — that much comes from the formatter —
    // but not the workspace it named, and not what the property means.
    const schemaMessage = validateResolvedWorkflow(workflow)._unsafeUnwrapErr().message;
    expect(schemaMessage).toContain('must not have additional properties: "workspace"');
    expect(schemaMessage).not.toContain('other-workspace');
    expect(schemaMessage).not.toContain('never write to another workspace');

    const boundaryMessage = validateStorageBoundaries(workflow, 'test-workspace')
      ._unsafeUnwrapErr()
      .message;
    expect(boundaryMessage).toContain('other-workspace');
    expect(boundaryMessage).toContain('never write to another workspace');
  });
});

describe('validateStorageBoundaries — malformed resolved models', () => {
  const boundaryError = (workflow: unknown, workspace = 'ws'): string =>
    validateStorageBoundaries(workflow as ResolvedWorkflow, workspace)._unsafeUnwrapErr().message;

  const withLocations = (storageLocation: unknown) =>
    ({
      name: 'wf',
      pluginPathList: [],
      stepList: [{ label: 'only', storageLocation }],
    }) as unknown as ResolvedWorkflow;

  it('refuses a step with no storage locations, naming the step', () => {
    expect(boundaryError(withLocations(undefined))).toBe(
      'Preflight Check: Storage boundary validation failed:\n' +
        '  - Step "only" has no storage locations.',
    );
  });

  it('refuses a role that is not a record of locations', () => {
    expect(boundaryError(withLocations({ input: 'nope', output: {}, error: {} }))).toContain(
      'Step "only": "input" is not a record of storage locations.',
    );
  });

  it('accepts a step whose roles are all absent', () => {
    expect(validateStorageBoundaries(withLocations({}), 'ws').isOk()).toBe(true);
  });

  it('refuses a location that is not an object', () => {
    expect(boundaryError(withLocations({ output: { out: 'k' } }))).toContain(
      'output "out" is not a storage location object.',
    );
  });

  it('names the workspace a location crosses into, and says nothing extra for its own', () => {
    const crossing = withLocations({ input: { a: { key: 'k', workspace: 'other' } } });
    expect(boundaryError(crossing, 'ws')).toContain(
      'input "a" declares a "workspace" property (it names workspace "other", but this workflow runs in "ws"). ' +
        'A step may never read from another workspace',
    );

    const own = withLocations({ input: { a: { key: 'k', workspace: 'ws' } } });
    expect(boundaryError(own, 'ws')).toContain('declares a "workspace" property. A step');
  });

  it('refuses an unknown location property, and an empty cross-workflow name on a read', () => {
    expect(boundaryError(withLocations({ error: { e: { key: 'k', colour: 'red' } } }))).toContain(
      'error "e" declares an unknown storage property "colour".',
    );
    expect(boundaryError(withLocations({ input: { a: { key: 'k', workflow: '' } } }))).toContain(
      'input "a" declares an empty "workflow" property; omit it to read from the current workflow.',
    );
  });

  it('names the workflow a write points at, and says nothing extra for its own', () => {
    const other = withLocations({ output: { o: { key: 'k', workflow: 'elsewhere' } } });
    expect(boundaryError(other)).toContain(
      '(it names workflow "elsewhere", but this workflow is "wf")',
    );
    const own = withLocations({ output: { o: { key: 'k', workflow: 'wf' } } });
    expect(boundaryError(own)).toContain('declares a "workflow" property. A step may only');
  });
});

describe('collectStorageBindingList — tolerance of unvalidated documents', () => {
  it('skips steps and records that are not objects, and bindings naming no key', () => {
    expect(
      collectStorageBindingList({
        steps: ['x', { inputs: 'nope', outputs: { a: '', b: 7, c: { key: '' }, d: 'kept' } }],
      }).map((binding) => binding.key),
    ).toEqual(['kept']);
  });

  it('returns nothing for a document with no step list', () => {
    expect(collectStorageBindingList({ steps: 'x' })).toEqual([]);
    expect(collectStorageBindingList(null)).toEqual([]);
  });

  it('treats a non-string workflow as declared but unnamed', () => {
    const [binding] = collectStorageBindingList({
      steps: [{ inputs: { a: { key: 'k', workflow: 7 } } }],
    });

    expect(binding).toMatchObject({
      key: 'k',
      bindingWorkflow: undefined,
      crossWorkflow: true,
    });
  });
});

describe('validateCoTransactionalStore — keys in different stores', () => {
  const lmdb = { name: 'lmdb-kv', valueSizeMax: 100 };
  const pg = (backend: string) => ({ name: 'pg-kv', backend, valueSizeMax: 100 });

  const documentWith = (keys: Record<string, unknown>, defaultStrategy: unknown = lmdb) =>
    ({ storage: { defaultStrategy, keys }, steps: [] }) as unknown as Workflow;

  it('accepts several keys on one backend, and a default on that same backend', () => {
    const document = documentWith(
      { a: { strategy: pg('main'), seed: 1 }, b: { strategy: pg('main'), seed: 1 } },
      pg('main'),
    );

    expect(validateCoTransactionalStore(document).isOk()).toBe(true);
  });

  it('names both sides, every other key in the divergent store, and the fields to change', () => {
    const document = documentWith({
      first: { strategy: pg('main'), seed: 1 },
      second: { strategy: pg('main'), seed: 1 },
      local: { seed: 1 },
    });

    const message = validateCoTransactionalStore(document, 'wf.yaml')._unsafeUnwrapErr().message;

    expect(message).toContain(
      'storage key "first" and storage key "local" are in different stores.',
    );
    expect(message).toContain(
      'Also resolving to the PostgreSQL database named by backend: "main": "second".',
    );
    expect(message).toContain(
      'change the strategy at storage.keys.first.strategy, or the one at storage.defaultStrategy.',
    );
  });

  it('reports one problem per divergent store, not per key', () => {
    const document = documentWith({
      a: { strategy: pg('one'), seed: 1 },
      b: { strategy: pg('two'), seed: 1 },
    });

    const message = validateCoTransactionalStore(document)._unsafeUnwrapErr().message;

    expect(message.split('are in different stores.')).toHaveLength(3);
  });
});

describe('validateCoTransactionalStore — tolerance of unvalidated documents', () => {
  it.each([
    ['no storage', {}],
    ['a storage that is not an object', { storage: 'x' }],
    ['no default strategy', { storage: { keys: { a: {} } } }],
  ])('accepts %s without throwing', (_name, document) => {
    expect(validateCoTransactionalStore(document as unknown as Workflow).isOk()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// validateSeedData — the seed map, on resolver output
// ---------------------------------------------------------------------------

describe('validateSeedData', () => {
  // `ContractRegistryCache.getContractRegistry` only answers for a 64-char hex
  // SHA-256; anything else returns undefined and would skip validation silently.
  const registryHash = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

  const contractRegistryCache = new ContractRegistryCache(
    new Map([
      [
        registryHash,
        {
          contractRecord: {
            './sum.definition.js': {
              type: 'operation' as const,
              description: 'Sum two numbers',
              errorSchema: Type.Object({}),
              inputSchema: Type.Object({ a: Type.Number(), b: Type.String() }),
              outputSchema: Type.Object({}),
              version: '1.0.0',
            },
            './control-flow/branch.definition.js': {
              type: 'control-flow' as const,
              description: 'Branch',
              errorSchema: Type.Object({}),
              inputSchema: Type.Object({
                condition: Type.Boolean(),
                thenLabel: Type.String(),
              }),
              version: '1.0.0',
            },
          },
          contractRegistryPath: '/path/to/registry.js',
          rawboxPluginVersion: '1.0.0',
        },
      ],
    ]),
  );

  function sumWorkflow(
    seedData: { key: string; strategy: typeof KV; value: unknown }[],
    input?: Record<string, { key: string; strategy: typeof KV; workflow?: string }>,
  ): ResolvedWorkflow {
    return {
      name: 'test-wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: registryHash,
            definitionPath: './sum.definition.js',
            contractRegistryPath: '/path/to/registry.js',
          },
          storageLocation: {
            input: input ?? {
              a: { key: 'key-a', strategy: KV },
              b: { key: 'key-b', strategy: KV },
            },
            output: {},
            error: {},
          },
          label: 'sum-step',
        },
      ],
      seedData,
    } as unknown as ResolvedWorkflow;
  }

  it('passes when every seed matches its input field schema', () => {
    const workflow = sumWorkflow([
      { key: 'key-a', strategy: KV, value: 42 },
      { key: 'key-b', strategy: KV, value: 'hello' },
    ]);

    expect(validateSeedData(workflow, contractRegistryCache).isOk()).toBe(true);

    // One field wrong is enough to fail, so the pass above is the schemas
    // being applied: `b` is a string field.
    const wrong = sumWorkflow([
      { key: 'key-a', strategy: KV, value: 42 },
      { key: 'key-b', strategy: KV, value: 7 },
    ]);
    expect(
      validateSeedData(wrong, contractRegistryCache)._unsafeUnwrapErr().message,
    ).toContain('input field "b"');
  });

  it('fails when a seed does not match its input field schema', () => {
    const workflow = sumWorkflow([{ key: 'key-a', strategy: KV, value: 'not-a-number' }]);

    const result = validateSeedData(workflow, contractRegistryCache);

    expect(result.isErr()).toBe(true);
    const message = result._unsafeUnwrapErr().message;
    expect(message).toContain('Seed validation failed for key "key-a"');
    expect(message).toContain('sum-step');
    expect(message).toContain('input field "a"');
  });

  it('ignores seed keys no step consumes', () => {
    const workflow = sumWorkflow([
      { key: 'unrelated-key', strategy: KV, value: { foo: 'bar' } },
    ]);

    expect(validateSeedData(workflow, contractRegistryCache).isOk()).toBe(true);

    // The same value on a key a step does consume is checked and refused.
    const consumed = sumWorkflow([{ key: 'key-a', strategy: KV, value: { foo: 'bar' } }]);
    expect(validateSeedData(consumed, contractRegistryCache).isErr()).toBe(true);
  });

  it('returns ok when there is no seed data at all', () => {
    const workflow = sumWorkflow([]);
    expect(validateSeedData(workflow, contractRegistryCache).isOk()).toBe(true);
    const { seedData: _omitted, ...unseeded } = workflow;
    expect(validateSeedData(unseeded, contractRegistryCache).isOk()).toBe(true);
  });

  it('skips a seed whose matching input reads from another workflow', () => {
    // The seed belongs to this workflow; the input is fed by `upstream`, so the
    // two are unrelated despite sharing a key, and the type mismatch is not an
    // error here.
    const workflow = sumWorkflow(
      [{ key: 'key-a', strategy: KV, value: 'not-a-number' }],
      { a: { key: 'key-a', strategy: KV, workflow: 'upstream' } },
    );

    expect(validateSeedData(workflow, contractRegistryCache).isOk()).toBe(true);
  });

  it('still validates when the input names this workflow explicitly', () => {
    const workflow = sumWorkflow(
      [{ key: 'key-a', strategy: KV, value: 'not-a-number' }],
      { a: { key: 'key-a', strategy: KV, workflow: 'test-wf' } },
    );

    expect(validateSeedData(workflow, contractRegistryCache).isErr()).toBe(true);
  });

  describe('expanded lmdb-fifo seeds', () => {
    // A FIFO seed arrives here already expanded, one `Seed` per element, so
    // several entries share a key. That is the correct pairing rather than an
    // accident: one `get` on an `lmdb-fifo` key dequeues one entry, so the
    // consuming field's schema types one entry, not the list.
    const FIFO = { name: 'lmdb-fifo' as const, queueSizeMax: 1000, valueSizeMax: 1900 };

    /** Three entries sharing key `key-b`, as the resolver would emit them. */
    function queueSeed(...valueList: unknown[]) {
      return valueList.map((value) => ({
        key: 'key-b',
        strategy: FIFO,
        value,
      })) as unknown as Parameters<typeof sumWorkflow>[0];
    }

    it('checks each element against the consuming field, not the list', () => {
      // `b` is a string field. Every element is a string, so this passes —
      // whereas the whole list would not have been a string at all.
      const workflow = sumWorkflow(queueSeed('x', 'y', 'z'));

      expect(validateSeedData(workflow, contractRegistryCache).isOk()).toBe(true);
    });

    it('reports an element that does not match, naming key, step and field', () => {
      const workflow = sumWorkflow(queueSeed('x', 42, 'z'));

      const result = validateSeedData(workflow, contractRegistryCache);

      expect(result.isErr()).toBe(true);
      const message = result._unsafeUnwrapErr().message;
      expect(message).toContain('Seed validation failed for key "key-b"');
      expect(message).toContain('sum-step');
      expect(message).toContain('input field "b"');
    });

    it('does not index by key — repeated keys are all checked', () => {
      // The bad element is last, so a validator that kept only one entry per
      // key, or stopped at the first match, would pass this.
      const workflow = sumWorkflow(queueSeed('x', 'y', 42));

      expect(validateSeedData(workflow, contractRegistryCache).isErr()).toBe(true);
    });

    it('an empty queue seeds nothing and validates vacuously', () => {
      expect(validateSeedData(sumWorkflow(queueSeed()), contractRegistryCache).isOk()).toBe(
        true,
      );
      // One element makes it a seed, and a wrong one is caught.
      expect(
        validateSeedData(sumWorkflow(queueSeed(42)), contractRegistryCache).isErr(),
      ).toBe(true);
    });
  });

  it('tolerates an unloadable registry rather than throwing', () => {
    const workflow = sumWorkflow([{ key: 'key-a', strategy: KV, value: 'anything' }]);
    const emptyCache = new ContractRegistryCache(new Map());

    expect(validateSeedData(workflow, emptyCache).isOk()).toBe(true);
    // With the registry loaded the same seed is a type error, so the pass above
    // is the skip and not a lenient schema.
    expect(validateSeedData(workflow, contractRegistryCache).isErr()).toBe(true);
  });

  // -------------------------------------------------------------------------
  // The type check that had to survive removing `{ value: … }`
  //
  // A literal was validated against the consuming field's `inputSchema` at
  // *resolve* time, by code that is now deleted. The claim is that the check
  // survived the move rather than the removal quietly taking it with it: a
  // seeded value reaches the same schema through `validateSeedData`, which
  // pairs a seed to the input field that reads its key.
  //
  // These run the real `resolveWorkflow` on an *authored* document rather than
  // hand-building a `ResolvedWorkflow`, because the pairing is what is under
  // test, and hand-writing the resolved form would assume the very thing the
  // deletion could have broken.
  // -------------------------------------------------------------------------

  describe('a seeded jump target is still type-checked against inputSchema', () => {
    const PLUGIN = '@rawbox/rawbox-plugin-default';

    /** The migrated form of the old `thenLabel: { value: … }` binding. */
    function branchDocument(thenLabelSeed: unknown): Workflow {
      return {
        kind: 'Workflow',
        formatVersion: '1.0',
        name: 'test-wf',
        storage: {
          defaultStrategy: KV,
          keys: { is_ready: { seed: true }, then_label: { seed: thenLabelSeed } },
        },
        steps: [
          {
            label: 'check-ready',
            plugin: PLUGIN,
            specifier: '^1.0.0',
            operation: 'control-flow/branch',
            inputs: { condition: 'is_ready', thenLabel: 'then_label' },
          },
        ],
      } as unknown as Workflow;
    }

    function resolveThen(thenLabelSeed: unknown): ResolvedWorkflow {
      const result = resolveWorkflow(
        branchDocument(thenLabelSeed),
        contractRegistryCache,
        { [PLUGIN]: { '^1.0.0': { registryHash, registryPath: '/path/to/registry.js' } } },
      );
      expect(result.isErr() ? result._unsafeUnwrapErr() : '').toBe('');
      return result._unsafeUnwrap();
    }

    it('accepts a seed matching the field the step reads it into', () => {
      expect(
        validateSeedData(resolveThen('sleep-step'), contractRegistryCache).isOk(),
      ).toBe(true);
    });

    it('rejects a wrongly typed seed, naming the key, the step and the field', () => {
      // `thenLabel` is `Type.String()`. Under the old format this exact mistake
      // was caught at resolve time, as `thenLabel: { value: 123 }`; it must
      // still be caught, and still name what to fix.
      const result = validateSeedData(resolveThen(123), contractRegistryCache);

      expect(result.isErr()).toBe(true);
      const message = result._unsafeUnwrapErr().message;
      expect(message).toContain('Seed validation failed for key "then_label"');
      expect(message).toContain('check-ready');
      expect(message).toContain('input field "thenLabel"');
    });

    it('checks the seed against the *consuming* field, not the key spelling', () => {
      // The pairing is `readBoxLocation.key === seed.key` and nothing else, so
      // a key named after no field at all is still typed by the field that
      // reads it. This is why the check survived a change of key naming.
      const document = branchDocument('sleep-step') as unknown as {
        storage: { keys: Record<string, { seed?: unknown }> };
        steps: { inputs: Record<string, string> }[];
      };
      document.storage.keys['x'] = { seed: 123 };
      document.steps[0]!.inputs.thenLabel = 'x';

      const resolved = resolveWorkflow(
        document as unknown as Workflow,
        contractRegistryCache,
        { [PLUGIN]: { '^1.0.0': { registryHash, registryPath: '/path/to/registry.js' } } },
      )._unsafeUnwrap();

      const result = validateSeedData(resolved, contractRegistryCache);

      expect(result.isErr()).toBe(true);
      expect(result._unsafeUnwrapErr().message).toContain('input field "thenLabel"');
    });
  });
});

// ---------------------------------------------------------------------------
// collectTimeoutWarnings — legal bounds that are probably not meant
//
// Warnings, not errors: the runner enforces what the document says, and an
// author is allowed to mean something surprising. One rule for now.
// ---------------------------------------------------------------------------

describe('collectTimeoutWarnings', () => {
  const registryHash =
    'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';

  const cache = new ContractRegistryCache(
    new Map([
      [
        registryHash,
        {
          contractRecord: {
            './time/sleep.definition.js': {
              type: 'operation' as const,
              description: 'Sleeps',
              errorSchema: Type.Object({}),
              inputSchema: Type.Object({ ms: Type.Number() }),
              outputSchema: Type.Object({}),
              version: '1.0.0',
            },
            './control-flow/branch.definition.js': {
              type: 'control-flow' as const,
              description: 'Branch',
              errorSchema: Type.Object({}),
              inputSchema: Type.Object({ condition: Type.Boolean() }),
              version: '1.0.0',
            },
          },
          contractRegistryPath: '/path/to/registry.js',
          rawboxPluginVersion: '1.0.0',
        },
      ],
    ]),
  );

  /** One resolved step addressing `definitionPath`, bounded or not. */
  function resolvedWith(
    definitionPath: string,
    timeoutMs?: number,
  ): ResolvedWorkflow {
    return {
      name: 'test-wf',
      pluginPathList: [],
      stepList: [
        {
          definitionLocation: {
            contractRegistryHash: registryHash,
            definitionPath,
            contractRegistryPath: '/path/to/registry.js',
          },
          storageLocation: { input: {}, output: {}, error: {} },
          label: 'the-step',
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        },
      ],
    } as unknown as ResolvedWorkflow;
  }

  it('says nothing about a bound on an operation step', () => {
    expect(
      collectTimeoutWarnings(resolvedWith('./time/sleep.definition.js', 5_000), cache),
    ).toEqual([]);
  });

  it('says nothing about an unbounded control-flow step', () => {
    expect(
      collectTimeoutWarnings(resolvedWith('./control-flow/branch.definition.js'), cache),
    ).toEqual([]);
  });

  it('warns about a bound on a control-flow step, and says what to bound instead', () => {
    // A control-flow handler chooses a label and returns: it waits on nothing
    // outside the process, so a bound there either never fires or ends the run
    // over a decision that took a moment longer than expected.
    const warnings = collectTimeoutWarnings(
      resolvedWith('./control-flow/branch.definition.js', 5_000),
      cache,
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]!).toContain('"the-step"');
    expect(warnings[0]!).toContain('control-flow contract');
    expect(warnings[0]!).toContain('Bound the step that does the waiting instead');
  });

  it('stays silent when the contract cannot be reached', () => {
    // An unknown registry hash is a resolution problem, reported by whoever
    // owns it; a warning pass must not invent a second diagnostic for it.
    const workflow = resolvedWith('./control-flow/branch.definition.js', 5_000);
    workflow.stepList[0]!.definitionLocation.contractRegistryHash =
      '0000000000000000000000000000000000000000000000000000000000000000';

    expect(collectTimeoutWarnings(workflow, cache)).toEqual([]);
  });
});
