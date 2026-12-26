import { describe, it, expect } from 'vitest';

import {
  applySeedOverrides,
  collectWorkflowDependencies,
  validateWorkflowType,
  type PluginRegistryLoadFailure,
  type Workflow,
} from '@rawbox/runner';

import {
  checkAgainstWorkspace,
  checkLock,
  checkResolution,
  describeMissingWorkspace,
  describePluginLoadFailures,
  describeStorageBudget,
  describeVerifiedWorkflow,
  describeWorkflowLoadFailure,
  readWorkspaceDocument,
  synthesizeWorkspace,
  type WorkspaceCheckInput,
} from '../src/commands/workflow/verify-plan.js';
import { seedOverrideLayerFromFlags } from '../src/utils/seed-flag.js';
import type { StageReport } from '../src/utils/report.js';
import { FAKE_PLUGIN, loadedFakePlugin } from './fake-plugin.js';
import { SLEEP_STEP, fakeStep, parseYaml, textOf, workflowFrom, workflowYaml } from './plan-fixtures.js';

// ---------------------------------------------------------------------------
// What each stage of `workflow verify` decides, with no disk, no plugin install
// and no command. `verify.test.ts` covers the order the stages run in and the
// exit code each of them ends with.
// ---------------------------------------------------------------------------

const WORKSPACE_FILE = '/ws/workspace.yaml';
const WORKFLOW_FILE = '/ws/workflows/main.yaml';

function valueOf<T>(report: StageReport<T>): T {
  if (!report.passed) {
    throw new Error(`expected a passed report, got:\n${textOf(report.lineList).join('\n')}`);
  }
  return report.value;
}

/** The errors of a report that must have failed, as one string. */
function problemOf(report: StageReport<unknown>): string {
  expect(report.passed, textOf(report.lineList).join('\n')).toBe(false);
  return report.lineList
    .filter(({ level }) => level === 'error')
    .map(({ text }) => text)
    .join('\n');
}

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

describe('describeWorkflowLoadFailure', () => {
  /** The problems reported for a document the schema refuses. */
  function problemsOf(yaml: string): string[] {
    const document = parseYaml(yaml);
    const result = validateWorkflowType(document, 'main.yaml');
    const { message } = result._unsafeUnwrapErr();
    return describeWorkflowLoadFailure({ kind: 'invalid', message, document });
  }

  it('repeats a parse error as it is, without calling it a schema error', () => {
    expect(describeWorkflowLoadFailure({ kind: 'unparsable', message: 'bad indent' })).toEqual([
      'bad indent',
    ]);
  });

  it('names the line to add to a document with no `kind:`', () => {
    const problemList = problemsOf('name: legacy\npluginPathList: []\nstepList: []');

    expect(problemList).toHaveLength(1);
    expect(problemList[0]).toContain('Workflow schema is invalid:\n');
    expect(problemList[0]).toContain('is not a Rawbox workflow document');
    expect(problemList[0]).toContain('no "kind:" field');
    expect(problemList[0]).toContain('kind: Workflow');
  });

  it('explains a `workflow:` on an output, and what to remove', () => {
    const step = fakeStep(
      'time/sleep',
      'label: sleep, outputs: { timestamp: { key: slept_at, workflow: other } }',
    );

    expect(problemsOf(workflowYaml({ stepList: [step] })).slice(1)).toEqual([
      'Storage boundary violation: step "sleep" (steps[0]): outputs "timestamp" declares a ' +
        '"workflow" property. A step may only write into its own workflow; only `inputs:` may ' +
        'name another workflow (a cross-workflow read). Remove "workflow" from this output binding.',
    ]);
  });

  it('explains a `workspace:` on any binding', () => {
    const step = fakeStep('time/sleep', 'inputs: { ms: { key: sleep_ms, workspace: other } }');

    expect(problemsOf(workflowYaml({ stepList: [step] })).slice(1)).toEqual([
      'Storage boundary violation: steps[0]: inputs "ms" declares a "workspace" property. ' +
        'Storage is always scoped to the workspace the workflow runs in, so no binding may name ' +
        'another workspace — remove it.',
    ]);
  });

  it('reports every violation, and none for what it cannot read', () => {
    const stepList = [
      '5',
      '{ errors: 5, outputs: { plain: key_name } }',
      '{ errors: { message: { key: k, workflow: other, workspace: w } } }',
    ];

    const violationList = problemsOf(workflowYaml({ stepList })).slice(1);

    expect(violationList).toHaveLength(2);
    expect(violationList[0]).toContain('steps[2]: errors "message" declares a "workspace" property');
    expect(violationList[1]).toContain('Remove "workflow" from this error binding.');
  });

  it('prints the seed that replaces each `{ value: … }` literal', () => {
    // The form is not part of the format (FORMAT.md, "Bindings"); an author
    // working from an older example needs the migration, for the whole document
    // in one pass.
    const step = fakeStep(
      'control-flow/branch',
      'inputs: { condition: flag, thenLabel: { value: sleep-step }, elseLabel: { value: done } }',
    );

    const problem = problemsOf(workflowYaml({ keyList: ['flag: { seed: true }'], stepList: [step] })).join('\n');

    expect(problem).toContain('steps[0].inputs.thenLabel');
    expect(problem).toContain('has been removed from the workflow format');
    expect(problem).toContain('then_label:');
    expect(problem).toContain('seed: "sleep-step"');
    expect(problem).toContain('thenLabel: then_label');
    expect(problem).toContain('steps[0].inputs.elseLabel');
  });

  it.each([
    ['a top-level `dependencies:`', workflowYaml({ extra: `dependencies: { ${FAKE_PLUGIN}: "^1.0.0" }` }), 'dependencies'],
    [
      'a step with no `specifier:`',
      workflowYaml({ stepList: [`{ plugin: ${FAKE_PLUGIN}, operation: time/sleep, inputs: { ms: sleep_ms } }`] }),
      'specifier',
    ],
    [
      'an unknown storage strategy',
      workflowYaml({ strategy: '{ name: unknown-kv, valueSizeMax: 1900, backend: main }', stepList: [] }),
      'unknown-kv',
    ],
  ])('names %s in the schema error', (_what, yaml, expected) => {
    const problemList = problemsOf(yaml);

    expect(problemList).toHaveLength(1);
    expect(problemList[0]).toContain('Workflow schema is invalid:\n');
    expect(problemList[0]).toContain(expected);
  });
});

// ---------------------------------------------------------------------------
// The storage budget
//
// Hand-derived against rawbox-store/README.md. An in-page lmdb-kv entry costs
// (2 + 8 + keySize) + valueSizeMax bytes of data. In pages, a leaf node costs
// 2 + 8 + even(k) + even(v + 18), a page holds floor(4080 / node) of them, and
// a settled page is 0.55 full; shares are fractional and round once, at the
// total, because a leaf page belongs to the dbi and not to a key.
// ---------------------------------------------------------------------------

describe('describeStorageBudget', () => {
  function budgetOf(workflow: Workflow): string[] {
    return textOf(describeStorageBudget(workflow));
  }

  it('matches a hand check over a queue, two declared keys and a bound one', () => {
    // queue_items (lmdb-fifo, queueSizeMax 1000, valueSizeMax 1900): 999 slots
    //   data key = len("fifo:queue_items:data:") + digits(999) = 22 + 3 = 25
    //   head and tail keys = 21 each, 9-byte values; 25 + 1900 ≤ 2013, in-page
    //   999 * (2 + 8 + 25 + 1900) + 2 * (2 + 8 + 21 + 9) = 1,933,145 over 1001
    // sleep_ms, is_ready, slept_at (8-byte keys): (2 + 8 + 8) + 1900 = 1918 each
    // Total: 1,933,145 + 3 * 1918 = 1,938,899 over 1004 entries
    //
    // Pages: slots  node 1954, 2 to a page, 999 / 1.1       = 908.1818
    //        head+tail node 60, 68 to a page, 2 / 37.4      =   0.0535
    //        three kv entries, node 1936, 2 to a page, 3/1.1 =  2.7273
    //        ceil(910.9626) = 911
    // Volume: ceil((8192 + 6144 + 4096 * 911) * 1.15 / 4096) * 4096 = 4,308,992
    const lineList = budgetOf(
      workflowFrom(
        workflowYaml({
          name: 'budget-workflow',
          keyList: [
            'queue_items: { strategy: { name: lmdb-fifo, queueSizeMax: 1000, valueSizeMax: 1900 }, seed: [a, b, c] }',
            'sleep_ms: { seed: 500 }',
            'is_ready: { seed: true }',
          ],
        }),
      ),
    );

    expect(lineList[0]).toBe(
      'info: Storage budget (a figure to size a volume or container with, not a limit the store enforces):',
    );
    expect(lineList.slice(1, 5)).toEqual([
      'step: Key "queue_items" (lmdb-fifo, declared): 1001 entries, dataBytesMax ≤ 1933145 bytes',
      'step: Key "sleep_ms" (lmdb-kv, declared): 1 entry, dataBytesMax ≤ 1918 bytes',
      'step: Key "is_ready" (lmdb-kv, declared): 1 entry, dataBytesMax ≤ 1918 bytes',
      'step: Key "slept_at" (lmdb-kv, bound by a step): 1 entry, dataBytesMax ≤ 1918 bytes',
    ]);
    // The key no declaration mentions is explained, not merely listed.
    expect(lineList[5]).toContain(
      '1 of these 4 keys is bound by a step and declared nowhere in storage: ("slept_at")',
    );
    expect(lineList[5]).toContain('Cross-workflow reads');
    // Two figures, never one relabelled.
    expect(lineList[6]).toContain('dataBytesMax ≤ 1938899 bytes across 1004 entries');
    expect(lineList[7]).toContain('recommendedVolumeBytes = 4308992 bytes (911 LMDB pages');
    expect(lineList[7]).toContain('DIFFERENT number from dataBytesMax');
    expect(lineList).toHaveLength(8);
  });

  it('charges the keys of a workflow that declares none', () => {
    // sleep_ms (8 bytes) 1918 + sleep_done_at (13 bytes) 1923 = 3841 over 2.
    // Two pages price below LMDB_ENV_OVERHEAD_BYTES, the measured 256 KiB an
    // environment really occupies, so the floor is the whole volume figure.
    const report = budgetOf(
      workflowFrom(
        workflowYaml({
          keyList: [],
          stepList: [
            // A key that is read must be written by some step (FORMAT.md,
            // "Storage keys"); which one, and when, does not matter.
            fakeStep('time/sleep', 'inputs: { ms: sleep_ms }, outputs: { timestamp: sleep_ms }'),
            fakeStep('time/sleep', 'inputs: { ms: sleep_ms }, outputs: { timestamp: sleep_done_at }'),
          ],
        }),
      ),
    ).join('\n');

    expect(report).toContain('Key "sleep_ms" (lmdb-kv, bound by a step)');
    expect(report).toContain('Key "sleep_done_at" (lmdb-kv, bound by a step)');
    expect(report).toContain('2 of these 2 keys are bound by a step');
    expect(report).toContain('dataBytesMax ≤ 3841 bytes across 2 entries');
    expect(report).toContain('recommendedVolumeBytes = 262144 bytes');
  });

  it('flags a key pushed onto overflow pages, naming the sum LMDB tests', () => {
    const report = budgetOf(
      workflowFrom(workflowYaml({ strategy: '{ name: lmdb-kv, valueSizeMax: 3000 }' })),
    );

    expect(report[1]).toContain('Key "sleep_ms" (lmdb-kv, declared)');
    expect(report[1]).toContain('uses overflow pages: keySizeMax 8 + valueSizeMax > 2013');
  });

  describe('cross-workflow reads', () => {
    const LOCAL = workflowFrom(workflowYaml());

    it.each([
      [
        'a `{ key, workflow }` binding',
        workflowYaml({
          stepList: [
            SLEEP_STEP,
            fakeStep('time/sleep', 'label: remote, inputs: { ms: { key: shared_ms, workflow: upstream } }'),
          ],
        }),
      ],
      [
        // Nothing about the binding is cross-workflow; the key table says so.
        'a shorthand binding to a key the table gives another owner',
        workflowYaml({
          keyList: ['shared_ms: { workflow: upstream }', 'sleep_ms: { seed: 500 }'],
          stepList: [SLEEP_STEP, fakeStep('time/sleep', 'label: remote, inputs: { ms: shared_ms }')],
        }),
      ],
    ])('names the key and its owner for %s, and leaves the figures alone', (_what, yaml) => {
      const lineList = budgetOf(workflowFrom(yaml));
      const readList = lineList.filter((text) => text.includes('Cross-workflow read ('));

      expect(readList).toEqual([
        'step: Cross-workflow read (step "remote"): key "shared_ms" is read from workflow ' +
          '"upstream". Its bytes are counted in that workflow\'s budget, not this one.',
      ]);
      // Two local keys of 1918 bytes either way, and not a byte more.
      const others = lineList.filter((text) => !readList.includes(text));
      expect(others).toEqual(budgetOf(LOCAL));
      expect(others.join('\n')).toContain('dataBytesMax ≤ 3836 bytes across 2 entries');
    });

    it('adds nothing for a workflow with none', () => {
      expect(budgetOf(LOCAL).join('\n')).not.toContain('Cross-workflow read (');
    });
  });
});

// ---------------------------------------------------------------------------
// The workspace
// ---------------------------------------------------------------------------

describe('describeMissingWorkspace', () => {
  it('names what went unchecked, where it looked, and both ways out', () => {
    const message = describeMissingWorkspace({
      kind: 'not-found',
      searchedList: ['/ws/workflows', '/ws'],
      unreadableList: [],
    });

    expect(message).toContain('Verification could not be completed');
    // The document itself passed its schema check by this point.
    expect(message).not.toContain('is invalid');
    expect(message).toContain(
      '  - plugin resolution\n' +
        '  - operation existence against the contract registry\n' +
        '  - seed validation against contract input schemas\n' +
        '  - rawbox.lock integrity\n' +
        'Directories searched:\n  - /ws/workflows\n  - /ws\n',
    );
    expect(message).toContain('--workspace <file>');
    expect(message).toContain('--workspace-name <name>');
  });
});

describe('synthesizeWorkspace', () => {
  it('is a context with a name and a directory and nothing declared', () => {
    const report = synthesizeWorkspace('scratch', '/ws/workflows');

    expect(valueOf(report)).toEqual({
      name: 'scratch',
      directory: '/ws/workflows',
      file: undefined,
      backends: undefined,
      malformedBackendIdList: [],
      seedOverrides: undefined,
      workflowPathList: undefined,
      logs: undefined,
    });
    expect(textOf(report.lineList)).toEqual([
      'info: state persisted under workspace "scratch" — reruns with the same name share it.',
      'info: Verifying against synthesized (workspace-less) workspace: scratch',
    ]);
  });
});

describe('readWorkspaceDocument', () => {
  function read(document: unknown): ReturnType<typeof readWorkspaceDocument> {
    return readWorkspaceDocument({
      document,
      file: WORKSPACE_FILE,
      directory: '/ws',
      absoluteWorkflowPath: WORKFLOW_FILE,
    });
  }

  it('keeps each block as written', () => {
    const report = read({
      kind: 'Workspace',
      name: 'main-workspace',
      workflowPathList: ['workflows/main.yaml'],
      seedOverrides: 'not a map',
      logs: { async: 'not a boolean' },
    });

    expect(valueOf(report)).toMatchObject({
      name: 'main-workspace',
      file: WORKSPACE_FILE,
      workflowPathList: ['workflows/main.yaml'],
      seedOverrides: 'not a map',
      logs: { async: 'not a boolean' },
    });
    expect(textOf(report.lineList)).toEqual([`info: Verifying against workspace: ${WORKSPACE_FILE}`]);
  });

  it.each([
    ['an empty document', null],
    ['a scalar document', 5],
    ['a document with neither kind nor name', {}],
  ])('reads nothing from %s rather than failing', (_what, document) => {
    expect(valueOf(read(document))).toMatchObject({
      name: '<unnamed workspace>',
      backends: undefined,
      workflowPathList: undefined,
    });
  });

  it('refuses a document of another kind', () => {
    expect(problemOf(read({ kind: 'Workflow', name: 'x' }))).toBe(
      `"${WORKSPACE_FILE}" declares kind "Workflow", but --workspace expects a document of kind "Workspace".`,
    );
  });

  it('warns about a workflow the list does not name, skipping entries that are not paths', () => {
    const report = read({ name: 'w', workflowPathList: [5, './workflows/other.yaml'] });

    expect(report.passed).toBe(true);
    expect(textOf(report.lineList)[1]).toBe(
      'warn: Workspace "w" does not list this workflow in workflowPathList. ' +
        'It will not be installed or run as part of that workspace.',
    );
  });

  it('separates the backends it can use from those without a connection', () => {
    const report = read({
      name: 'w',
      backends: { main: { connection: 'tcp://h', stray: 1 }, typo: { connexion: 'x' }, scalar: 5 },
    });

    expect(valueOf(report)).toMatchObject({
      backends: { main: { connection: 'tcp://h' } },
      malformedBackendIdList: ['typo', 'scalar'],
    });
  });
});

// ---------------------------------------------------------------------------
// The workflow against its workspace
// ---------------------------------------------------------------------------

describe('checkAgainstWorkspace', () => {
  /** The check for a workflow at `./workflows/main.yaml`, listed by `workspace`. */
  function check(
    options: {
      workflow?: string;
      /** The workspace document's blocks; `null` synthesizes a context instead. */
      workspace?: Record<string, unknown> | null;
      seed?: Record<string, unknown>;
      env?: WorkspaceCheckInput['env'];
    } = {},
  ): StageReport<Workflow> & { workflow: Workflow } {
    const workflow = workflowFrom(options.workflow ?? workflowYaml());
    const workspaceReport =
      options.workspace === null
        ? synthesizeWorkspace('scratch', '/ws/workflows')
        : readWorkspaceDocument({
            document: {
              kind: 'Workspace',
              name: 'w',
              workflowPathList: ['./workflows/main.yaml'],
              ...options.workspace,
            },
            file: WORKSPACE_FILE,
            directory: '/ws',
            absoluteWorkflowPath: WORKFLOW_FILE,
          });
    const report = checkAgainstWorkspace({
      workflow,
      workflowPath: 'workflows/main.yaml',
      absoluteWorkflowPath: WORKFLOW_FILE,
      workspace: valueOf(workspaceReport),
      cliSeedOverrideLayer: seedOverrideLayerFromFlags(options.seed ?? {}),
      env: options.env ?? {},
    });
    return { ...report, workflow };
  }

  it.each([
    ['no block', {}],
    ['a full logs.rotate', { logs: { rotate: { maxBytes: 134217728, maxFiles: 8 } } }],
    ['a logs: without rotate', { logs: { async: true } }],
    ['a seedOverrides: that is not a map', { seedOverrides: 7 }],
  ])('passes the authored workflow through untouched with %s', (_what, workspace) => {
    const report = check({ workspace });

    expect(valueOf(report)).toBe(report.workflow);
    expect(report.lineList).toEqual([]);
  });

  it('refuses a half-configured logs.rotate, naming both fields', () => {
    const problem = problemOf(check({ workspace: { logs: { rotate: { maxBytes: 134217728 } } } }));

    expect(problem).toContain('Log rotation is half-configured');
    expect(problem).toContain('logs.rotate.maxBytes');
    expect(problem).toContain('logs.rotate.maxFiles is missing');
    expect(problem).toContain(WORKSPACE_FILE);
  });

  describe('backends', () => {
    const REMOTE = workflowYaml({ strategy: '{ name: pg-kv, valueSizeMax: 1900, backend: main }' });
    const TWO_REFERENCES = workflowYaml({
      strategy: '{ name: pg-kv, valueSizeMax: 1900, backend: main }',
      keyList: [
        'sleep_ms: { seed: 500 }',
        'queue: { strategy: { name: pg-fifo, queueSizeMax: 3, valueSizeMax: 100, backend: main }, seed: [1] }',
      ],
    });

    it('ignores what the workflow never names, unset variables and all', () => {
      const report = check({
        workspace: { backends: { prod: { connection: '${PROD_URL}' }, typo: {} } },
      });

      expect(valueOf(report)).toBe(report.workflow);
    });

    it.each([
      [REMOTE, '1 storage backend reference resolved'],
      [TWO_REFERENCES, '2 storage backend references resolved'],
    ])('counts the references it resolved', (workflow, expected) => {
      const report = check({
        workflow,
        workspace: { backends: { main: { connection: '${STORE_URL}' } } },
        env: { STORE_URL: 'postgres://h/db' },
      });

      expect(report.passed).toBe(true);
      expect(textOf(report.lineList)).toEqual([
        `step: ${expected} against "${WORKSPACE_FILE}", with every environment variable set.`,
      ]);
    });

    it('refuses an unset variable, naming it and the backend', () => {
      const problem = problemOf(
        check({ workflow: REMOTE, workspace: { backends: { main: { connection: '${STORE_URL}' } } } }),
      );

      expect(problem).toContain('Backend "main" cannot be resolved');
      expect(problem).toContain('STORE_URL');
    });

    it('refuses an id the map does not hold, listing those it does', () => {
      const problem = problemOf(
        check({ workflow: REMOTE, workspace: { backends: { other: { connection: 'tcp://h' } } } }),
      );

      expect(problem).toContain('Backend "main" is not declared by this workspace.');
      expect(problem).toContain('Named at storage.defaultStrategy in "workflows/main.yaml"');
      expect(problem).toContain('Declared backend ids: "other".');
    });

    it('refuses an id when there is no map, showing the block to add', () => {
      expect(problemOf(check({ workflow: REMOTE }))).toContain('has no "backends:" block at all');
    });

    it.each([
      [REMOTE, '1 storage backend ("main" at storage.defaultStrategy)'],
      [
        TWO_REFERENCES,
        '2 storage backends ("main" at storage.defaultStrategy, "main" at storage.keys.queue.strategy)',
      ],
    ])('refuses any against a synthesized workspace, which declares none', (workflow, expected) => {
      const problem = problemOf(check({ workflow, workspace: null }));

      expect(problem).toContain(`This workflow names ${expected}, but it is being verified against a synthesized workspace`);
      expect(problem).toContain('--workspace <file>');
    });
  });

  describe('seed overrides', () => {
    function seedOf(workflow: Workflow, key: string): unknown {
      return workflow.storage.keys?.[key]?.seed;
    }

    it('merges the workspace block, and reports each key with its source', () => {
      const report = check({
        workspace: { seedOverrides: { 'workflows/main.yaml': { sleep_ms: 2000 } } },
      });

      expect(seedOf(valueOf(report), 'sleep_ms')).toBe(2000);
      expect(seedOf(report.workflow, 'sleep_ms')).toBe(500);
      expect(textOf(report.lineList)).toEqual([
        `step: Seed overrides from ${WORKSPACE_FILE} applied to workflow "sleep-workflow".`,
        expect.stringMatching(/^step: {3}sleep_ms ← .*workspace\.yaml/),
      ]);
    });

    it('merges --seed, with or without a workspace document', () => {
      for (const [workspace, source] of [
        [{}, WORKSPACE_FILE],
        [null, 'scratch'],
      ] as const) {
        const report = check({ workspace, seed: { sleep_ms: 2000 } });

        expect(seedOf(valueOf(report), 'sleep_ms')).toBe(2000);
        expect(textOf(report.lineList)).toEqual([
          `step: Seed overrides from ${source} applied to workflow "sleep-workflow".`,
          'step:   sleep_ms ← the --seed flag',
        ]);
      }
    });

    it('--seed wins over the workspace for the same key', () => {
      const report = check({
        workspace: { seedOverrides: { './workflows/main.yaml': { sleep_ms: 3000 } } },
        seed: { sleep_ms: 2000 },
      });

      expect(seedOf(valueOf(report), 'sleep_ms')).toBe(2000);
      expect(textOf(report.lineList).slice(1)).toEqual(['step:   sleep_ms ← the --seed flag']);
    });

    it('refuses a key the workflow does not seed, naming both documents', () => {
      const problem = problemOf(
        check({ workspace: { seedOverrides: { './workflows/main.yaml': { slept_at: 0 } } } }),
      );

      expect(problem).toContain('Seed override for storage key "slept_at"');
      expect(problem).toContain('RESET that key on every run');
      expect(problem).toContain('seedOverrides["./workflows/main.yaml"].slept_at');
      expect(problem).toContain(WORKSPACE_FILE);
      expect(problem).toContain('workflows/main.yaml');
    });

    it('refuses the same from --seed in the same words, naming the flag', () => {
      const problem = problemOf(check({ seed: { slept_at: 0 } }));

      expect(problem).toContain('Seed override for storage key "slept_at"');
      expect(problem).toContain('RESET that key on every run');
      expect(problem).toContain('the --seed flag');
      expect(problem).toContain('--seed.slept_at');
    });

    it('refuses a value the declared strategy cannot store', () => {
      // `valueSizeMax` stays the workflow's: an override replaces the value and
      // nothing else.
      const problem = problemOf(
        check({
          workspace: { seedOverrides: { './workflows/main.yaml': { sleep_ms: 'x'.repeat(4000) } } },
        }),
      );

      expect(problem).toContain('seedOverrides["./workflows/main.yaml"].sleep_ms is 4003 bytes');
      expect(problem).toContain('exceeds the valueSizeMax of 1900');
      expect(problem).toContain('storage.defaultStrategy');
      expect(problem).toContain('That value is a seed override written in');
    });

    it('refuses a block for a path the workspace does not list', () => {
      const problem = problemOf(
        check({ workspace: { seedOverrides: { './workflows/mian.yaml': { sleep_ms: 2000 } } } }),
      );

      expect(problem).toContain(
        'Seed overrides are declared for workflow path "./workflows/mian.yaml", ' +
          'which this workspace does not list.',
      );
      expect(problem).toContain('workflowPathList holds: "./workflows/main.yaml"');
      expect(problem).toContain('keyed by workflow PATH');
      expect(problem).toContain(`"${WORKSPACE_FILE}"`);
    });
  });
});

// ---------------------------------------------------------------------------
// The workflow against its plugins
// ---------------------------------------------------------------------------

describe('describePluginLoadFailures', () => {
  const dependency = { plugin: FAKE_PLUGIN, specifier: '^1.0.0' };
  const loadFailure = { packageName: FAKE_PLUGIN, specifier: `${FAKE_PLUGIN}/contract-registry` };

  it.each<[PluginRegistryLoadFailure, string]>([
    [
      { ...loadFailure, kind: 'unresolved', searchedList: ['/a', '/b'] },
      `not installed — no "${loadFailure.specifier}" resolvable from "/a" or "/b"`,
    ],
    [
      { ...loadFailure, kind: 'import-failed', registryPath: '/a/r.js', cause: 'boom' },
      'its contract registry failed to import: boom',
    ],
    [
      { ...loadFailure, kind: 'not-a-registry', registryPath: '/a/r.js' },
      '"/a/r.js" has no default-exported ContractRegistry',
    ],
    [
      { ...loadFailure, kind: 'not-a-registry', registryPath: '/a/r.js', cause: 'it is a number' },
      '"/a/r.js" has no default-exported ContractRegistry (it is a number)',
    ],
    [
      {
        ...loadFailure,
        kind: 'specifier-mismatch',
        declaredSpecifier: '^2.0.0',
        installedVersion: '1.0.0',
        registryPath: '/a/r.js',
      },
      'resolved outside its dependency env to "/a/r.js", but installed version 1.0.0 does not satisfy declared specifier "^2.0.0"',
    ],
    [
      {
        ...loadFailure,
        kind: 'specifier-mismatch',
        declaredSpecifier: '^2.0.0',
        installedVersion: undefined,
        registryPath: '/a/r.js',
      },
      'resolved outside its dependency env to "/a/r.js", but installed package has no readable version to satisfy declared specifier "^2.0.0"',
    ],
  ])('warns with the reason and the command that installs it ($0.kind)', (failure, reason) => {
    expect(textOf(describePluginLoadFailures([{ dependency, failure }]))).toEqual([
      `warn: Plugin "${FAKE_PLUGIN}" (^1.0.0) could not be loaded: ${reason}\n` +
        `Install the workspace's plugins first: npx rawbox-cli workspace setup <workspace file> [target folder]`,
    ]);
  });
});

describe('checkLock', () => {
  const { registryHashByDependency } = loadedFakePlugin();
  const installedHash = registryHashByDependency[FAKE_PLUGIN]!['^1.0.0']!.registryHash;
  const dependencyList = collectWorkflowDependencies(workflowFrom(workflowYaml()));

  function lockWith(registryHash: string): Parameters<typeof checkLock>[0] {
    return {
      version: '1',
      dependencies: { [FAKE_PLUGIN]: { '^1.0.0': { resolved: '1.0.0', registryHash } } },
    };
  }

  it('says nothing when there is no lock', () => {
    expect(checkLock(undefined, registryHashByDependency, dependencyList)).toEqual({
      passed: true,
      lineList: [],
      value: undefined,
    });
  });

  it('says what it checked against when the lock agrees', () => {
    const report = checkLock(lockWith(installedHash), registryHashByDependency, dependencyList);

    expect(report.passed).toBe(true);
    expect(textOf(report.lineList)).toEqual(['info: Checking plugin integrity against rawbox.lock.']);
  });

  it('refuses a disagreeing hash, with both hashes and the way to re-lock', () => {
    const report = checkLock(lockWith('0'.repeat(64)), registryHashByDependency, dependencyList);
    const problem = problemOf(report);

    expect(report.lineList[0]?.level).toBe('info');
    expect(problem).toContain(`rawbox.lock mismatch for plugin "${FAKE_PLUGIN}"`);
    expect(problem).toContain('0'.repeat(64));
    expect(problem).toContain(installedHash);
    expect(problem).toContain('npx rawbox-cli workflow lock');
  });
});

describe('checkResolution and describeVerifiedWorkflow', () => {
  const BRANCH_STEP = fakeStep(
    'control-flow/branch',
    'label: branch, inputs: { condition: flag, thenLabel: then_label, elseLabel: else_label }',
  );

  function branchWorkflow(thenLabel: string): Workflow {
    return workflowFrom(
      workflowYaml({
        keyList: [
          'flag: { seed: true }',
          `then_label: { seed: ${thenLabel} }`,
          'else_label: { seed: done }',
        ],
        stepList: [BRANCH_STEP],
      }),
    );
  }

  it('reports each registry, each step and the seeds it paired to an input field', () => {
    const workflow = branchWorkflow('sleep-step');
    const plugins = loadedFakePlugin();
    const hash = plugins.registryHashByDependency[FAKE_PLUGIN]!['^1.0.0']!.registryHash;

    const resolved = valueOf(checkResolution(workflow, 'w', plugins));

    expect(
      textOf(describeVerifiedWorkflow(workflow, resolved, plugins.registryHashByDependency)),
    ).toEqual([
      `step: Plugin ${FAKE_PLUGIN} (^1.0.0) → registry ${hash.slice(0, 12)}…`,
      `step: Step "branch" verified: ${FAKE_PLUGIN} → control-flow/branch.`,
      'step: 3 seed value(s) validated against their contract input schemas.',
    ]);
  });

  it('names a step with no label by its position, and omits a seed count of zero', () => {
    const workflow = workflowFrom(
      workflowYaml({
        keyList: [],
        stepList: [fakeStep('time/sleep', 'inputs: { ms: a }, outputs: { timestamp: a }')],
      }),
    );
    const plugins = loadedFakePlugin();

    const resolved = valueOf(checkResolution(workflow, 'w', plugins));

    expect(textOf(describeVerifiedWorkflow(workflow, resolved, {}))).toEqual([
      `step: Step "#0" verified: ${FAKE_PLUGIN} → time/sleep.`,
    ]);
  });

  it('refuses a seed the consuming field cannot accept, naming both', () => {
    const problem = problemOf(checkResolution(branchWorkflow('42'), 'w', loadedFakePlugin()));

    expect(problem).toContain('Seed validation failed for key "then_label"');
    expect(problem).toContain('thenLabel');
  });

  it('checks the overridden seed, not the authored one', () => {
    const workflow = workflowFrom(workflowYaml());
    const merged = applySeedOverrides({
      workflow,
      workflowSource: 'main.yaml',
      layerList: [{ valueRecord: { sleep_ms: 'soon' }, blockPath: '--seed', source: 'the --seed flag' }],
    })._unsafeUnwrap();

    expect(checkResolution(workflow, 'w', loadedFakePlugin()).passed).toBe(true);
    expect(problemOf(checkResolution(merged, 'w', loadedFakePlugin()))).toContain('"sleep_ms"');
  });

  it("lists the registry's operations for one it does not have", () => {
    const workflow = workflowFrom(
      workflowYaml({ stepList: [fakeStep('time/slep', 'inputs: { ms: sleep_ms }')] }),
    );

    const problem = problemOf(checkResolution(workflow, 'w', loadedFakePlugin()));

    expect(problem).toContain('was not found in plugin');
    expect(problem).toContain('Operations provided by this plugin:');
    expect(problem).toContain('- time/sleep');
    expect(problem).toContain('- control-flow/branch');
    expect(problem).toContain('Did you mean "time/sleep"?');
  });

  it('refuses a plugin nothing was loaded for, counting what was', () => {
    const problem = problemOf(
      checkResolution(workflowFrom(workflowYaml()), 'w', {
        ...loadedFakePlugin(),
        registryHashByDependency: {},
      }),
    );

    expect(problem).toContain('no contract registry was loaded for it');
    expect(problem).toContain('Registries were loaded for (0)');
  });
});
