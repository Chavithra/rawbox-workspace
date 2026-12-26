import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { BoxStrategy } from '@rawbox/store';
import { BoxStoreLmdb } from '@rawbox/store/box-store-lmdb';

import type { KeyKind } from '../../src/observe/explain-types.js';
import { createKeyKindReader } from '../../src/observe/key-kind.js';

// Whether a key is a queue, over a real store and real documents.

const KV: BoxStrategy = { name: 'lmdb-kv', valueSizeMax: 100 };
const FIFO: BoxStrategy = { name: 'lmdb-fifo', valueSizeMax: 100, queueSizeMax: 8 };

let dir: string;
let targetFolder: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-key-kind-'));
  targetFolder = path.join(dir, '.rawbox');
});

afterEach(() => fs.rm(dir, { recursive: true, force: true }));

/** Puts one value under each strategy given for key `k` of workflow `owner`. */
async function store(...strategyList: BoxStrategy[]): Promise<void> {
  const dataDir = path.join(targetFolder, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const boxStore = BoxStoreLmdb.create('ws', pathToFileURL(`${dataDir}/`))._unsafeUnwrap();
  try {
    for (const strategy of strategyList) {
      const location = { key: 'k', workflow: 'owner', workspace: 'ws', strategy };
      (await boxStore.put({ content: 1, location }))._unsafeUnwrap();
    }
  } finally {
    await boxStore.dbiCache.env.close();
  }
}

/** Documents of `reader` and `owner`, declaring `k` under these strategies. */
async function declare(reader: BoxStrategy, owner: BoxStrategy): Promise<void> {
  for (const [name, entry] of Object.entries({
    reader: { strategy: reader, workflow: 'owner' },
    owner: { strategy: owner },
  })) {
    await fs.writeFile(
      path.join(dir, `${name}.json`),
      JSON.stringify({
        kind: 'Workflow',
        formatVersion: '1.0',
        name,
        storage: { defaultStrategy: KV, keys: { k: entry } },
        steps: [],
      }),
    );
  }
  await fs.writeFile(
    path.join(dir, 'workspace.json'),
    JSON.stringify({
      kind: 'Workspace',
      name: 'ws',
      workflowPathList: ['./reader.json', './owner.json'],
    }),
  );
}

async function kindOf(key = 'k', workspace = 'ws'): Promise<KeyKind> {
  const readKeyKind = await createKeyKindReader(targetFolder, workspace);
  return readKeyKind({ reader: 'reader', owner: 'owner', key });
}

describe('the kind of a key', () => {
  it('comes from the store when there are no documents', async () => {
    await store(KV);
    expect(await kindOf()).toEqual({ kind: 'plain', from: 'storage' });
    expect(await kindOf('other')).toEqual({ kind: 'unknown' });
  });

  it('comes from the documents when the store does not have the key', async () => {
    await declare(KV, KV);
    expect(await kindOf()).toEqual({ kind: 'plain', from: 'workflow-document' });
    await store(KV);
    expect(await kindOf('other')).toEqual({ kind: 'plain', from: 'workflow-document' });
  });

  it.each([
    ['first a queue', [FIFO, KV]],
    ['first plain', [KV, FIFO]],
  ])('is a queue when the store has it both ways, %s', async (_name, strategyList) => {
    await declare(KV, KV);
    await store(...strategyList);
    expect(await kindOf()).toEqual({ kind: 'queue', from: 'storage' });
  });

  it.each([
    ['the reader', FIFO, KV],
    ['the owner', KV, FIFO],
  ])('is a queue when only %s declares one, whatever the store has', async (_name, reader, owner) => {
    await store(KV);
    await declare(reader, owner);
    expect(await kindOf()).toEqual({ kind: 'queue', from: 'workflow-document' });
  });

  it.each(['../data/ws', 'a\\b', '..', ''])(
    'is not looked for outside the data folder, as workspace name %j asks',
    async (workspace) => {
      await store(KV);
      expect(await kindOf('k', workspace)).toEqual({ kind: 'unknown' });
    },
  );

  it('asking creates no store', async () => {
    await kindOf();
    await expect(fs.stat(targetFolder)).rejects.toThrow('ENOENT');
  });
});
