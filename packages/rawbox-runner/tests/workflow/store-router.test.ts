import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { err, ok, type Result } from 'neverthrow';
import { describe, expect, it } from 'vitest';
import type {
  Box,
  BoxLocation,
  BoxStore,
  BoxStrategy,
  BoxTransactionBatch,
} from '@rawbox/store';

import { WorkflowStoreRouter, openWorkflowStore } from '../../src/workflow/store-router.js';
import { validateWorkflowType } from '../../src/workflow/validation.js';
import { DOCUMENT_KIND, FORMAT_VERSION } from '../../src/workflow/workflow-types.js';

function workflowOn(strategy: Record<string, unknown>) {
  return validateWorkflowType({
    kind: DOCUMENT_KIND.WORKFLOW,
    formatVersion: FORMAT_VERSION,
    name: 'router',
    storage: { defaultStrategy: strategy },
    steps: [],
  })._unsafeUnwrap();
}

describe('openWorkflowStore', () => {
  it('reports an unreferenced backend before opening anything', async () => {
    const result = await openWorkflowStore({
      authoredWorkflow: workflowOn({ name: 'pg-kv', backend: 'missing', valueSizeMax: 1024 }),
      resolvedWorkflow: { name: 'router', pluginPathList: [], stepList: [] },
      workspace: { kind: DOCUMENT_KIND.WORKSPACE, name: 'ws', workflowPathList: [] },
      workspaceLabel: 'workspace.yaml',
      workflowLabel: 'workflow.yaml',
      resolvedTargetFolder: '/nonexistent',
      env: {},
    });

    expect(result._unsafeUnwrapErr()).toContain('missing');
  });

  it('opens the workspace LMDB store for an lmdb workflow, whose put is readable back', async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'store-router-'));
    // The LMDB environment stays open for the process lifetime by design, so the
    // folder is left for the OS temp cleaner.
    const opened = (
      await openWorkflowStore({
        authoredWorkflow: workflowOn({ name: 'lmdb-kv', valueSizeMax: 1024 }),
        resolvedWorkflow: { name: 'router', pluginPathList: [], stepList: [] },
        workspace: { kind: DOCUMENT_KIND.WORKSPACE, name: 'ws', workflowPathList: [] },
        workspaceLabel: 'workspace.yaml',
        workflowLabel: 'workflow.yaml',
        resolvedTargetFolder: folder,
        env: {},
      })
    )._unsafeUnwrap();

    const location: BoxLocation = {
      key: 'k',
      strategy: { name: 'lmdb-kv', valueSizeMax: 1024 },
      workflow: 'router',
      workspace: 'ws',
    };
    (await opened.boxStore.put({ content: 'v', location }))._unsafeUnwrap();

    expect((await opened.boxStore.get(location))._unsafeUnwrap()).toBe('v');
    expect(opened.checkpointStrategy.name).toBe('lmdb-kv');
    await opened.close();
  });

  it('resolves backend connections from the env it is given', async () => {
    const variable = 'RAWBOX_STORE_ROUTER_TEST_URL';
    const authoredWorkflow = validateWorkflowType({
      kind: DOCUMENT_KIND.WORKFLOW,
      formatVersion: FORMAT_VERSION,
      name: 'router',
      storage: {
        defaultStrategy: { name: 'pg-kv', backend: 'main', valueSizeMax: 1024 },
      },
      steps: [],
    })._unsafeUnwrap();

    const result = await openWorkflowStore({
      authoredWorkflow,
      resolvedWorkflow: { name: 'router', pluginPathList: [], stepList: [] },
      workspace: {
        kind: DOCUMENT_KIND.WORKSPACE,
        name: 'ws',
        workflowPathList: [],
        backends: { main: { connection: `\${${variable}}` } },
      },
      workspaceLabel: 'workspace.yaml',
      workflowLabel: 'workflow.yaml',
      resolvedTargetFolder: '/nonexistent',
      env: { [variable]: 'http://not-postgres' },
    });

    expect(result._unsafeUnwrapErr()).toContain('Invalid PostgreSQL connection string');
  });
});

const LMDB: BoxStrategy = { name: 'lmdb-kv', valueSizeMax: 100 };
const PG_MAIN: BoxStrategy = { name: 'pg-kv', backend: 'main', valueSizeMax: 100 };
const PG_OTHER: BoxStrategy = { name: 'pg-kv', backend: 'other', valueSizeMax: 100 };

const at = (key: string, strategy: BoxStrategy): BoxLocation => ({
  key,
  strategy,
  workflow: 'wf',
  workspace: 'ws',
});

/** A store that records every call and answers each get with `<name>:<key>`. */
class RecordingStore implements BoxStore {
  public readonly calls: string[] = [];
  public readonly batches: BoxTransactionBatch[] = [];
  public failWith: string | undefined;

  public constructor(private readonly name: string) {}

  public async get(location: BoxLocation): Promise<Result<unknown, string>> {
    this.calls.push(`get ${location.key}`);
    return ok(`${this.name}:${location.key}`);
  }

  public async put(box: Box<unknown>): Promise<Result<void, string>> {
    this.calls.push(`put ${box.location.key}`);
    return ok(undefined);
  }

  public async transact(batch: BoxTransactionBatch): Promise<Result<Record<string, unknown>, string>> {
    this.batches.push(batch);
    if (this.failWith !== undefined) return err(this.failWith);
    return ok(
      Object.fromEntries(
        Object.entries(batch.gets ?? {}).map(([name, loc]) => [name, `${this.name}:${loc.key}`]),
      ),
    );
  }
}

describe('WorkflowStoreRouter', () => {
  function routerOver() {
    const primary = new RecordingStore('primary');
    const other = new RecordingStore('other');
    const router = new WorkflowStoreRouter(
      'lmdb:workspace',
      primary,
      new Map<string, BoxStore>([
        ['lmdb:workspace', primary],
        ['pg:other', other],
      ]),
    );
    return { router, primary, other };
  }

  it('routes get and put to the store the strategy names', async () => {
    const { router, primary, other } = routerOver();

    expect((await router.get(at('a', LMDB)))._unsafeUnwrap()).toBe('primary:a');
    expect((await router.get(at('b', PG_OTHER)))._unsafeUnwrap()).toBe('other:b');
    (await router.put({ content: 1, location: at('c', PG_OTHER) }))._unsafeUnwrap();

    expect(primary.calls).toEqual(['get a']);
    expect(other.calls).toEqual(['get b', 'put c']);
  });

  it('says which strategy and store identity has no open store', async () => {
    const { router } = routerOver();
    const message = "No store opened for strategy 'pg-kv' (store identity 'pg:main')";

    expect((await router.get(at('a', PG_MAIN)))._unsafeUnwrapErr()).toBe(message);
    expect(
      (await router.put({ content: 1, location: at('a', PG_MAIN) }))._unsafeUnwrapErr(),
    ).toBe(message);
  });

  it('refuses a write outside the primary store before touching any store', async () => {
    const { router, primary, other } = routerOver();

    const result = await router.transact({
      puts: [
        { content: 1, location: at('ok', LMDB) },
        { content: 2, location: at('stray', PG_OTHER) },
      ],
      gets: { x: at('x', LMDB) },
    });

    expect(result._unsafeUnwrapErr()).toBe(
      "Write for key 'stray' targets 'pg:other', which is outside the workflow's primary store 'lmdb:workspace'",
    );
    expect(primary.batches).toEqual([]);
    expect(other.batches).toEqual([]);
  });

  it('refuses a read of a store that was never opened, before touching any store', async () => {
    const { router, primary } = routerOver();

    const result = await router.transact({
      puts: [{ content: 1, location: at('ok', LMDB) }],
      gets: { mine: at('mine', LMDB), theirs: at('theirs', PG_MAIN) },
    });

    expect(result._unsafeUnwrapErr()).toBe(
      "Cross-workflow read for key 'theirs' targets unopened store 'pg:main'",
    );
    expect(primary.batches).toEqual([]);
  });

  it('runs puts and own reads in one primary transaction and merges foreign reads in', async () => {
    const { router, primary, other } = routerOver();
    const put = { content: 1, location: at('w', LMDB) };

    const result = await router.transact({
      puts: [put],
      gets: {
        own: at('own', LMDB),
        f1: at('one', PG_OTHER),
        f2: at('two', PG_OTHER),
      },
    });

    expect(result._unsafeUnwrap()).toEqual({
      own: 'primary:own',
      f1: 'other:one',
      f2: 'other:two',
    });
    expect(primary.batches).toEqual([{ puts: [put], gets: { own: at('own', LMDB) } }]);
    // Both foreign reads share one transaction on that store, and it has no puts.
    expect(other.batches).toEqual([{ gets: { f1: at('one', PG_OTHER), f2: at('two', PG_OTHER) } }]);
  });

  it('skips the primary store when the batch has nothing for it', async () => {
    const { router, primary, other } = routerOver();

    const result = await router.transact({ gets: { f: at('only', PG_OTHER) } });

    expect(result._unsafeUnwrap()).toEqual({ f: 'other:only' });
    expect(primary.batches).toEqual([]);
    expect(other.batches).toHaveLength(1);
  });

  it('treats an empty batch as an empty result', async () => {
    const { router, primary } = routerOver();

    expect((await router.transact({}))._unsafeUnwrap()).toEqual({});
    expect(primary.batches).toEqual([]);
  });

  it('returns the failing store error, and does not go on to the foreign stores', async () => {
    const { router, primary, other } = routerOver();
    primary.failWith = 'primary broke';

    const result = await router.transact({
      gets: { own: at('own', LMDB), f: at('f', PG_OTHER) },
    });

    expect(result._unsafeUnwrapErr()).toBe('primary broke');
    expect(other.batches).toEqual([]);
  });

  it('returns a foreign store error as it is', async () => {
    const { router, other } = routerOver();
    other.failWith = 'other broke';

    const result = await router.transact({ gets: { f: at('f', PG_OTHER) } });

    expect(result._unsafeUnwrapErr()).toBe('other broke');
  });

  it('commits afterGets on the primary store after foreign reads complete', async () => {
    const { router, primary, other } = routerOver();
    const put = { content: 'pending', location: at('cp', LMDB) };

    const result = await router.transact({
      puts: [put],
      gets: { own: at('own', LMDB), f: at('one', PG_OTHER) },
      afterGets: (got) => [{ content: { saved: got['f'] }, location: at('cp', LMDB) }],
    });

    expect(result._unsafeUnwrap()).toEqual({ own: 'primary:own', f: 'other:one' });
    expect(primary.batches).toEqual([
      { puts: [put], gets: { own: at('own', LMDB) } },
      { puts: [{ content: { saved: 'other:one' }, location: at('cp', LMDB) }] },
    ]);
    expect(other.batches).toEqual([{ gets: { f: at('one', PG_OTHER) } }]);
  });

  it('forwards afterGets into the single primary transaction when there are no foreign reads', async () => {
    const { router, primary } = routerOver();
    const afterGets = (got: Readonly<Record<string, unknown>>) => [
      { content: got['own'], location: at('cp', LMDB) },
    ];

    const result = await router.transact({
      gets: { own: at('own', LMDB) },
      afterGets,
    });

    expect(result._unsafeUnwrap()).toEqual({ own: 'primary:own' });
    expect(primary.batches).toEqual([{ puts: [], gets: { own: at('own', LMDB) }, afterGets }]);
  });
});
