import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';
import { BoxObserverLmdb } from '@rawbox/store/box-observer-lmdb';

import { storeWatchCommand } from '../src/commands/store/watch.js';

// Deterministic counterpart to store-watch.test.ts: the writer is this
// process, driven from the `onPoll` seam between polls, so there is nothing to
// wait on.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, 'temp-store-watch-polls-test');

beforeEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
  await fs.mkdir(rootDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(rootDir, { recursive: true, force: true });
});

interface Workspace {
  dir: string;
  store: BoxStoreLmdb;
  putKv(workflow: string, key: string, content: unknown): void;
  putFifo(workflow: string, key: string, content: unknown): void;
}

async function makeWorkspace(name: string): Promise<Workspace> {
  const dir = path.join(rootDir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'workspace.yaml'), `kind: Workspace\nname: ${name}\nworkflowPathList: []\n`, 'utf-8');
  const dataUrl = pathToFileURL(`${path.join(dir, '.rawbox', 'data')}/`);
  const store = BoxStoreLmdb.create(name, dataUrl)._unsafeUnwrap();
  return {
    dir,
    store,
    putKv: (workflow, key, content) => {
      store.putSync({
        content,
        location: { workspace: name, workflow, key, strategy: { name: 'lmdb-kv', valueSizeMax: 8192 } },
      });
    },
    putFifo: (workflow, key, content) => {
      store.putSync({
        content,
        location: {
          workspace: name,
          workflow,
          key,
          strategy: { name: 'lmdb-fifo', queueSizeMax: 5, valueSizeMax: 8192 },
        },
      });
    },
  };
}

function capture(): { write: (text: string) => void; text: () => string; lines: () => string[] } {
  const chunkList: string[] = [];
  return {
    write: (text) => chunkList.push(text),
    text: () => chunkList.join(''),
    lines: () => chunkList.join('').split('\n').filter((line) => line.length > 0),
  };
}

describe('store watch — change detection', () => {
  it('reports a changed key once, as JSON, and nothing for a key that did not change', async () => {
    const ws = await makeWorkspace('watch-json');
    ws.putKv('wf', 'moves', { n: 0 });
    ws.putKv('wf', 'still', 'same');
    const out = capture();

    const exitCode = await storeWatchCommand(ws.dir, ['wf:moves', 'wf:still'], {
      cwd: rootDir,
      interval: 1,
      maxPolls: 3,
      output: 'json',
      write: out.write,
      onPoll: (_observer, pollIndex) => {
        if (pollIndex === 0) {
          ws.putKv('wf', 'moves', { n: 1 });
        }
      },
    });
    await ws.store.dbiCache.env.close();

    expect(exitCode).toBe(0);
    const records = out.lines().map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toEqual([
      {
        ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        workflow: 'wf',
        key: 'moves',
        strategy: 'lmdb-kv',
        valueSizeBytes: expect.any(Number),
      },
    ]);
  });

  it('prints a text line naming the key, strategy and size, with the depth for a queue', async () => {
    const ws = await makeWorkspace('watch-text');
    ws.putFifo('wf', 'jobs', 'a');
    const out = capture();

    await storeWatchCommand(ws.dir, ['wf:jobs'], {
      cwd: rootDir,
      interval: 1,
      maxPolls: 2,
      write: out.write,
      onPoll: (_observer, pollIndex) => {
        if (pollIndex === 0) {
          ws.putFifo('wf', 'jobs', 'b');
        }
      },
    });
    await ws.store.dbiCache.env.close();

    expect(out.lines()).toEqual([
      expect.stringMatching(/^\[\d{4}-[^\]]+\] wf:jobs changed \(lmdb-fifo, depth 2, \d+B\)$/),
    ]);
  });

  it('with no selector, watches every key, treating one that appears later as a baseline, not a change', async () => {
    const ws = await makeWorkspace('watch-all');
    ws.putKv('wf', 'first', 1);
    const out = capture();

    await storeWatchCommand(ws.dir, [], {
      cwd: rootDir,
      interval: 1,
      maxPolls: 4,
      output: 'json',
      write: out.write,
      onPoll: (_observer, pollIndex) => {
        if (pollIndex === 0) {
          ws.putKv('wf', 'late', 'new key');
        }
        if (pollIndex === 1) {
          ws.putKv('wf', 'first', 2);
          ws.putKv('wf', 'late', 'changed');
        }
      },
    });
    await ws.store.dbiCache.env.close();

    const changedKeyList = out.lines().map((line) => (JSON.parse(line) as { key: string }).key);
    expect(changedKeyList.sort()).toEqual(['first', 'late']);
  });

  it('ignores a selector naming a key that does not exist', async () => {
    const ws = await makeWorkspace('watch-missing-key');
    ws.putKv('wf', 'real', 1);
    const out = capture();

    const exitCode = await storeWatchCommand(ws.dir, ['wf:ghost'], { cwd: rootDir, interval: 1, maxPolls: 2, write: out.write });
    await ws.store.dbiCache.env.close();

    expect(exitCode).toBe(0);
    expect(out.text()).toBe('');
  });

  it('calls onPoll once per poll with the index', async () => {
    const ws = await makeWorkspace('watch-onpoll');
    ws.putKv('wf', 'k', 1);
    const indexList: number[] = [];

    await storeWatchCommand(ws.dir, [], { cwd: rootDir, interval: 1, maxPolls: 3, write: () => undefined, onPoll: (_o, i) => indexList.push(i) });
    await ws.store.dbiCache.env.close();

    expect(indexList).toEqual([0, 1, 2]);
  });

  it('calls listKeys once per workflow per poll even with multiple selectors in that workflow', async () => {
    const ws = await makeWorkspace('watch-cache-keys');
    ws.putKv('wf', 'a', 1);
    ws.putKv('wf', 'b', 2);
    ws.putKv('wf', 'c', 3);
    const spy = vi.spyOn(BoxObserverLmdb.prototype, 'listKeysSync');

    try {
      await storeWatchCommand(ws.dir, ['wf:a', 'wf:b', 'wf:c'], {
        cwd: rootDir,
        interval: 1,
        maxPolls: 2,
        write: () => undefined,
      });
      await ws.store.dbiCache.env.close();
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('calls listKeys once per workflow per poll when discovering all keys', async () => {
    const ws = await makeWorkspace('watch-cache-discover');
    ws.putKv('wf', 'a', 1);
    ws.putKv('wf', 'b', 2);
    const spy = vi.spyOn(BoxObserverLmdb.prototype, 'listKeysSync');

    try {
      await storeWatchCommand(ws.dir, [], {
        cwd: rootDir,
        interval: 1,
        maxPolls: 1,
        write: () => undefined,
      });
      await ws.store.dbiCache.env.close();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('store watch — refusals', () => {
  it.each([
    [['nocolon'], 'Key selector "nocolon" must be "<workflow>:<key>".'],
    [['wf:'], 'Key selector "wf:" must be "<workflow>:<key>".'],
    [[':key'], 'Key selector ":key" must be "<workflow>:<key>".'],
  ])('rejects the selector %j with exit 1', async (keyArgList, message) => {
    const ws = await makeWorkspace('watch-bad-selector');
    ws.putKv('wf', 'k', 1);
    const out = capture();
    const errOut = capture();

    const exitCode = await storeWatchCommand(ws.dir, keyArgList, {
      cwd: rootDir,
      maxPolls: 1,
      write: out.write,
      writeErr: errOut.write,
    });
    await ws.store.dbiCache.env.close();

    expect(exitCode).toBe(1);
    expect(out.text()).toBe('');
    expect(errOut.text()).toBe(`${message}\n`);
  });

  it('rejects a non-positive interval', async () => {
    const out = capture();
    const errOut = capture();
    const exitCode = await storeWatchCommand('anything', [], {
      cwd: rootDir,
      interval: 0,
      write: out.write,
      writeErr: errOut.write,
    });
    expect(exitCode).toBe(1);
    expect(out.text()).toBe('');
    expect(errOut.text()).toBe('--interval expects an integer >= 1; got 0\n');
  });

  it('says there is nothing to watch yet when the workspace has no storage state, and exits 0', async () => {
    const dir = path.join(rootDir, 'watch-empty');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'workspace.yaml'), 'kind: Workspace\nname: watch-empty\nworkflowPathList: []\n', 'utf-8');
    const out = capture();

    const exitCode = await storeWatchCommand(dir, [], { cwd: rootDir, maxPolls: 1, write: out.write });

    expect(exitCode).toBe(0);
    expect(out.text()).toMatch(
      /^No storage state found for workspace "watch-empty" yet \(.+\)\. Nothing to watch until a workflow writes to it\.\n$/,
    );
  });
});
