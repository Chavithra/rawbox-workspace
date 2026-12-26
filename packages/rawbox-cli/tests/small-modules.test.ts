import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as p from '@clack/prompts';

import { findTargetSubdirs } from '../src/workspace/target-scan.js';
import { isNpmMonorepo } from '../src/utils/npm-monorepo.js';
import { reconstructQueueSizeMax } from '../src/store/fifo-reconstruct.js';
import { resolveWorkspaceTargetFolderOrWarn } from '../src/workspace/target-folder.js';
import { hasDeclaredBackends, queueDepthOf } from '../src/store/observers.js';
import { buildDeclaredIndex } from '../src/store/declared.js';
import { isOtelActive } from '../src/telemetry/otel.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-small-')));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('findTargetSubdirs', () => {
  it('finds every .rawbox/<name> below the root, skipping node_modules and .git, and does not look inside .rawbox', async () => {
    await fs.mkdir(path.join(dir, 'a', '.rawbox', 'runs'), { recursive: true });
    await fs.mkdir(path.join(dir, 'b', 'deep', '.rawbox', 'runs'), { recursive: true });
    await fs.mkdir(path.join(dir, 'c', '.rawbox', 'data'), { recursive: true });
    await fs.mkdir(path.join(dir, 'node_modules', 'x', '.rawbox', 'runs'), { recursive: true });
    await fs.mkdir(path.join(dir, '.git', '.rawbox', 'runs'), { recursive: true });
    await fs.mkdir(path.join(dir, 'a', '.rawbox', 'nested', '.rawbox', 'runs'), { recursive: true });

    const hitList = await findTargetSubdirs(dir, 'runs');

    expect(hitList.map((hit) => path.relative(dir, hit.targetFolder)).sort()).toEqual([
      path.join('a', '.rawbox'),
      path.join('b', 'deep', '.rawbox'),
    ]);
    expect(hitList[0]?.subdir).toBe(path.join(hitList[0]!.targetFolder, 'runs'));
  });

  it('asks for the data subdirectory when told to, and is empty for a missing root', async () => {
    await fs.mkdir(path.join(dir, 'w', '.rawbox', 'data'), { recursive: true });
    await fs.mkdir(path.join(dir, 'v', '.rawbox', 'runs'), { recursive: true });

    expect((await findTargetSubdirs(dir, 'data')).map((hit) => hit.subdir)).toEqual([path.join(dir, 'w', '.rawbox', 'data')]);
    expect(await findTargetSubdirs(path.join(dir, 'nope'), 'runs')).toEqual([]);
  });

  it('ignores a .rawbox that holds no such subdirectory', async () => {
    await fs.mkdir(path.join(dir, 'a', '.rawbox'), { recursive: true });
    expect(await findTargetSubdirs(dir, 'runs')).toEqual([]);
  });
});

describe('isNpmMonorepo', () => {
  it.each([
    ['an array of workspaces', '{"workspaces":["packages/*"]}', true],
    ['an empty array', '{"workspaces":[]}', true],
    ['the object form', '{"workspaces":{"packages":["a"]}}', false],
    ['no workspaces key', '{"name":"x"}', false],
    ['invalid JSON', '{nope', false],
  ])('%s -> %s', async (_label, manifest, expected) => {
    await fs.writeFile(path.join(dir, 'package.json'), manifest);
    expect(await isNpmMonorepo(dir)).toBe(expected);
  });

  it('is false with no package.json', async () => {
    expect(await isNpmMonorepo(dir)).toBe(false);
  });
});

describe('reconstructQueueSizeMax', () => {
  it.each([
    [{ head: 1, tail: 3, depth: 2 }, 4], // wrapped: tail - head + depth
    [{ head: 0, tail: 5, depth: 1 }, 6],
    [{ head: 3, tail: 1, depth: 2 }, 4], // not wrapped: max cursor + 1
    [{ head: 0, tail: 0, depth: 0 }, 2], // floor
    [{ head: 1, tail: 0, depth: 7 }, 8], // depth larger than cursors
  ])('%j -> %d', (fifo, expected) => {
    expect(reconstructQueueSizeMax(fifo)).toBe(expected);
  });
});

describe('resolveWorkspaceTargetFolderOrWarn', () => {
  it('returns the folder silently for a loadable workspace document', async () => {
    const file = path.join(dir, 'workspace.yaml');
    await fs.writeFile(file, 'kind: Workspace\nname: ok-ws\nworkflowPathList: []\n');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation((() => undefined) as never);

    expect(await resolveWorkspaceTargetFolderOrWarn(file)).toBe(path.join(dir, '.rawbox'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns that targetFolder was not applied when the document cannot be loaded', async () => {
    const file = path.join(dir, 'workspace.yaml');
    await fs.writeFile(file, 'kind: Workspace\nname: [broken\n');
    const warn = vi.spyOn(p.log, 'warn').mockImplementation((() => undefined) as never);

    const folder = await resolveWorkspaceTargetFolderOrWarn(file);

    expect(folder).toBe(dir);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`Resolving from "${folder}": the workspace document could not be loaded, so a targetFolder: it may declare was not applied.`),
    );
  });
});

describe('observer helpers', () => {
  it('hasDeclaredBackends is true only for a non-empty backends map', () => {
    expect(hasDeclaredBackends({})).toBe(false);
    expect(hasDeclaredBackends({ workspaceDoc: { kind: 'Workspace', name: 'w', workflowPathList: [] } as never })).toBe(false);
    expect(hasDeclaredBackends({ workspaceDoc: { kind: 'Workspace', name: 'w', workflowPathList: [], backends: {} } as never })).toBe(false);
    expect(
      hasDeclaredBackends({
        workspaceDoc: { kind: 'Workspace', name: 'w', workflowPathList: [], backends: { pg: { connection: 'x' } } } as never,
      }),
    ).toBe(true);
  });

  it('queueDepthOf prefers the fifo depth, then the reported queueDepth', () => {
    expect(queueDepthOf({ fifo: { depth: 3 } as never, queueDepth: 9 })).toBe(3);
    expect(queueDepthOf({ queueDepth: 9 })).toBe(9);
    expect(queueDepthOf({})).toBeUndefined();
  });
});

describe('buildDeclaredIndex', () => {
  it('is empty when the workspace workflows cannot be loaded', async () => {
    const file = path.join(dir, 'workspace.yaml');
    const doc = { kind: 'Workspace', name: 'w', workflowPathList: ['./missing.workflow.yaml'] } as never;
    await fs.writeFile(file, 'kind: Workspace\nname: w\nworkflowPathList:\n  - ./missing.workflow.yaml\n');

    expect((await buildDeclaredIndex(file, doc)).size).toBe(0);
  });
});

describe('isOtelActive', () => {
  it.each([
    [true, {}, true],
    [true, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' }, true],
    [false, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' }, false],
    [undefined, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' }, true],
    [undefined, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://x' }, true],
    [undefined, { OTEL_EXPORTER_OTLP_ENDPOINT: '   ' }, false],
    [undefined, { OTEL_EXPORTER_OTLP_HEADERS: 'a=b', OTEL_SERVICE_NAME: 'n' }, false],
    [undefined, {}, false],
  ])('flag %s with %j -> %s', (flag, env, expected) => {
    expect(isOtelActive(flag, env)).toBe(expected);
  });
});
