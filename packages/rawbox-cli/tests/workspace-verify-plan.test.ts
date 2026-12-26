import { describe, it, expect } from 'vitest';

import type { Workspace } from '@rawbox/runner';

import {
  checkBackends,
  checkDeclaredPlugins,
  checkWorkflows,
  checkWorkspaceFields,
  collectDeclaredPlugins,
  describeBudgetTotal,
  readWorkspace,
  type ListedWorkflow,
} from '../src/commands/workspace/verify-plan.js';
import { FAKE_PLUGIN } from './fake-plugin.js';
import { fakeStep, parseYaml, textOf, workflowFrom, workflowYaml, type WorkflowParts } from './plan-fixtures.js';

// ---------------------------------------------------------------------------
// What `workspace verify` decides, with no disk and no command.
// `verify.test.ts` covers the order the stages are printed in and the exit code.
// ---------------------------------------------------------------------------

const LOCATION = { source: '/ws/workspace.yaml', directory: '/ws' };

function workspaceOf(fields: Partial<Workspace> = {}): Workspace {
  return {
    kind: 'Workspace',
    name: 'main-workspace',
    workflowPathList: ['./workflows/main.yaml'],
    ...fields,
  };
}

/** A workflow that loaded, listed as `./<name>.yaml`. */
function listed(name: string, parts: WorkflowParts = {}): ListedWorkflow {
  return { path: `./${name}.yaml`, kind: 'valid', workflow: workflowFrom(workflowYaml({ ...parts, name })) };
}

/** One 1918-byte `lmdb-kv` entry: (2 + 8 + 8) + 1900. */
const ONE_KEY: WorkflowParts = { keyList: ['sleep_ms: { seed: 500 }'], stepList: [] };

/** Declares nothing and reads `shared_ms` from `owner`. */
function readerOf(owner: string): WorkflowParts {
  return {
    keyList: [],
    stepList: [
      fakeStep('time/sleep', `label: read-remote, inputs: { ms: { key: shared_ms, workflow: ${owner} } }`),
    ],
  };
}

describe('readWorkspace', () => {
  function problemOf(yaml: string): string {
    return readWorkspace(parseYaml(yaml), 'workspace.yaml')._unsafeUnwrapErr();
  }

  it('answers with the document when it is a workspace', () => {
    const document = workspaceOf();

    expect(readWorkspace(document, 'workspace.yaml')._unsafeUnwrap()).toBe(document);
  });

  it('names the line to add to a document with no `kind:`, and why it matters', () => {
    const problem = problemOf('name: legacy-workspace\nworkflowPathList: []');

    expect(problem).toContain('kind: Workspace');
    expect(problem).toContain('discovery');
    expect(problem).toMatch(/\nValid kinds are: "Workflow", "Workspace"\.$/);
  });

  it('names the kind a document of another kind declares, and the one it must', () => {
    const problem = problemOf('kind: Workflow\nname: x\nworkflowPathList: []');

    expect(problem).toContain('"Workflow"');
    expect(problem).toContain('kind: Workspace');
  });

  it('refuses a misspelt setting inside a backend entry rather than dropping it', () => {
    const problem = problemOf(
      'kind: Workspace\nname: w\nworkflowPathList: [./a.yaml]\n' +
        'backends: { main: { connection: "tcp://h", connexion: typo } }',
    );

    expect(problem).toMatch(/^Workspace config schema is invalid:\n/);
    expect(problem).toContain('connexion');
  });
});

describe('checkBackends', () => {
  it.each([undefined, {}])('says nothing for a workspace declaring none (%j)', (backends) => {
    expect(checkBackends(workspaceOf(backends ? { backends } : {}), 'w.yaml', {})).toEqual([]);
  });

  it('refuses every unset variable, whether or not a workflow names the backend', () => {
    const lineList = textOf(
      checkBackends(
        workspaceOf({
          backends: {
            unused: { connection: '${UNUSED_URL}' },
            set: { connection: '${SET_URL}' },
            other: { connection: '${OTHER_URL}' },
          },
        }),
        'w.yaml',
        { SET_URL: 'tcp://h' },
      ),
    );

    expect(lineList).toEqual([
      expect.stringMatching(/^error: Backend "unused" cannot be resolved[\s\S]*UNUSED_URL/),
      expect.stringMatching(/^error: Backend "other" cannot be resolved[\s\S]*OTHER_URL/),
    ]);
  });

  it('names the one it resolved', () => {
    const workspace = workspaceOf({ backends: { main: { connection: 'tcp://h' } } });

    expect(textOf(checkBackends(workspace, 'w.yaml', {}))).toEqual([
      'step: 1 storage backend declared ("main"), every environment variable set.',
    ]);
  });
});

describe('checkWorkspaceFields', () => {
  it('refuses seed overrides for a path it does not list', () => {
    const [problem, ...rest] = textOf(
      checkWorkspaceFields(
        workspaceOf({ seedOverrides: { './workflows/mian.yaml': { sleep_ms: 2000 } } }),
        LOCATION,
      ),
    );

    expect(problem).toContain(
      'error: Seed overrides are declared for workflow path "./workflows/mian.yaml", ' +
        'which this workspace does not list.',
    );
    expect(problem).toContain('workflowPathList holds: "./workflows/main.yaml"');
    expect(problem).toContain('keyed by workflow PATH');
    expect(rest).toEqual([]);
  });

  it('refuses half a logs.rotate, naming the field to add', () => {
    const [problem, ...rest] = textOf(
      checkWorkspaceFields(workspaceOf({ logs: { rotate: { maxFiles: 8 } } }), LOCATION),
    );

    expect(problem).toContain('error: Log rotation is half-configured');
    expect(problem).toContain('logs.rotate.maxFiles');
    expect(problem).toContain('Add logs.rotate.maxBytes');
    expect(rest).toEqual([]);
  });

  it.each<[string, Partial<Workspace>]>([
    ['another spelling of a listed path', { seedOverrides: { 'workflows/main.yaml': { sleep_ms: 1 } } }],
    ['a full logs.rotate', { logs: { rotate: { maxBytes: 134217728, maxFiles: 8 } } }],
    ['a logs: without rotate', { logs: { async: true } }],
  ])('accepts %s', (_what, fields) => {
    expect(checkWorkspaceFields(workspaceOf(fields), LOCATION)).toEqual([]);
  });
});

describe('checkWorkflows', () => {
  function check(listedWorkflowList: ListedWorkflow[], workspace = workspaceOf()): string[] {
    return textOf(checkWorkflows(workspace, LOCATION.source, listedWorkflowList));
  }

  it('reports each listed workflow in order, whatever loading it came to', () => {
    const lineList = check([
      { path: './gone.yaml', kind: 'not-found' },
      { path: './broken.yaml', kind: 'unparsable', message: 'bad indent' },
      { path: './legacy.yaml', kind: 'invalid', message: 'no kind' },
      listed('a', ONE_KEY),
    ]);

    expect(lineList).toEqual([
      'error: Workflow file not found: ./gone.yaml',
      'error: Workflow file ./broken.yaml could not be parsed: bad indent',
      'error: Workflow ./legacy.yaml is invalid:\nno kind',
      'step: Workflow ./a.yaml is valid: "a".',
      'step:   Key "sleep_ms" (lmdb-kv, declared): 1 entry, dataBytesMax ≤ 1918 bytes',
      expect.stringContaining('step:   Workflow "a": dataBytesMax ≤ 1918 bytes across 1 entries'),
      expect.stringContaining('step:   Workflow "a": recommendedVolumeBytes = '),
    ]);
  });

  it('refuses a backend the workspace does not declare, before the budget', () => {
    const lineList = check([
      listed('a', { ...ONE_KEY, strategy: '{ name: pg-kv, valueSizeMax: 100, backend: main }' }),
    ]);

    expect(lineList[1]).toMatch(/^error: Backend "main" is not declared[\s\S]*workflow "\.\/a\.yaml"/);
    expect(lineList[2]).toContain('Key "sleep_ms" (pg-kv, declared): not applicable');
  });

  it.each([
    ['owner', 'that workflow is verified in this run; see its budget above'],
    ['ghost', 'that workflow is NOT part of this workspace, so its budget was not verified here'],
  ])('says whether the owner of a cross-workflow read (%s) is in the workspace', (owner, note) => {
    // The owner is listed after its reader: membership is about the workspace,
    // not about what was read so far.
    const lineList = check([listed('reader', readerOf(owner)), listed('owner', ONE_KEY)]);

    expect(lineList[1]).toBe(
      `step:   Cross-workflow read (step "read-remote"): key "shared_ms" is read from workflow ` +
        `"${owner}" — ${note}. Its bytes are counted in that workflow's budget, not this one.`,
    );
    expect(lineList[2]).toContain('Workflow "reader": dataBytesMax ≤ 0 bytes across 0 entries');
  });

  it('adds no such line for a workspace without cross-workflow reads', () => {
    expect(check([listed('a', ONE_KEY)]).join('\n')).not.toContain('Cross-workflow read');
  });
});

describe('describeBudgetTotal', () => {
  it('sums the workflows that loaded, counting the environment once', () => {
    // Two keys of one name in two workflows are two entries: 2 * 1918 = 3836.
    const lineList = textOf(
      describeBudgetTotal('main-workspace', [listed('a', ONE_KEY), listed('b', ONE_KEY)]),
    );

    expect(lineList).toEqual([
      'info: Workspace storage budget total:',
      expect.stringContaining('step: Workspace "main-workspace": dataBytesMax ≤ 3836 bytes across 2 entries'),
      // The measured floor of one environment, not of two.
      expect.stringMatching(
        /^step: Workspace "main-workspace": recommendedVolumeBytes = 262144 bytes \(2 LMDB pages[\s\S]*2 workflows' dbis[\s\S]*DIFFERENT number from dataBytesMax/,
      ),
    ]);
  });

  it('says how many workflows the figure leaves out', () => {
    const lineList = textOf(
      describeBudgetTotal('w', [listed('a', ONE_KEY), { path: './gone.yaml', kind: 'not-found' }]),
    );

    expect(lineList.at(-1)).toBe(
      'warn: Only 1 of 2 declared workflow(s) contributed to this total — the rest failed to load ' +
        'or validate (see errors above) and are excluded rather than estimated.',
    );
  });

  it('names each key the figure cannot cover, with its workflow', () => {
    const lineList = textOf(
      describeBudgetTotal('w', [
        listed('a', ONE_KEY),
        listed('b', { ...ONE_KEY, strategy: '{ name: pg-kv, valueSizeMax: 100, backend: main }' }),
      ]),
    );

    expect(lineList[1]).toContain('dataBytesMax ≤ 1918 bytes across 1 entries');
    expect(lineList[3]).toContain('step: 1 key is NOT part of the workspace total above');
    expect(lineList[4]).toContain('Workflow "b", key "sleep_ms" (pg-kv, declared): not applicable');
  });

  it('is nothing when no workflow loaded', () => {
    expect(describeBudgetTotal('w', [{ path: './gone.yaml', kind: 'not-found' }])).toEqual([]);
  });
});

describe('collectDeclaredPlugins and checkDeclaredPlugins', () => {
  function using(...specifierList: string[]): WorkflowParts {
    return {
      stepList: specifierList.map((specifier) =>
        fakeStep('time/sleep', 'inputs: { ms: sleep_ms }', specifier),
      ),
    };
  }

  function check(listedWorkflowList: ListedWorkflow[], packageDirectoryList: string[] = []): string[] {
    const declaredPluginList = collectDeclaredPlugins(listedWorkflowList, '/ws');
    return textOf(checkDeclaredPlugins(declaredPluginList, new Set(packageDirectoryList), '/ws'));
  }

  it('lists a specifier two workflows agree on once', () => {
    expect(check([listed('a', using('^1.0.0')), listed('b', using('^1.0.0'))])).toEqual([
      `step: Plugin ${FAKE_PLUGIN} → ^1.0.0`,
    ]);
  });

  it('lists two specifiers for one package as two installs, not a conflict', () => {
    expect(check([listed('a', using('^1.0.0')), listed('b', using('^2.0.0'))])).toEqual([
      `step: Plugin ${FAKE_PLUGIN} → ^1.0.0`,
      `step: Plugin ${FAKE_PLUGIN} → ^2.0.0`,
    ]);
  });

  it('resolves `file:` against the workspace directory and refuses one that holds no package', () => {
    const lineList = check([listed('a', using('file:../plugins/here', 'file:./absent'))], ['/plugins/here']);

    expect(lineList).toEqual([
      `step: Plugin ${FAKE_PLUGIN} → file:../plugins/here (/plugins/here)`,
      `error: Plugin "${FAKE_PLUGIN}" declares "file:./absent", but "/ws/absent" is not a directory ` +
        'containing a package.json.\n' +
        'A relative `file:` specifier resolves against the workspace directory ("/ws").',
    ]);
  });

  it('says so when no workflow that loaded declares any', () => {
    expect(check([listed('a', ONE_KEY), { path: './gone.yaml', kind: 'not-found' }])).toEqual([
      "step: No plugins are declared by this workspace's workflows.",
    ]);
  });
});
