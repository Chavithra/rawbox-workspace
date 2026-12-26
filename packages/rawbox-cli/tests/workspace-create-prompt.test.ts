import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('@clack/prompts', async (importOriginal) => {
  const original = await importOriginal<typeof import('@clack/prompts')>();
  return { ...original, intro: vi.fn(), outro: vi.fn(), cancel: vi.fn(), group: vi.fn() };
});

import * as p from '@clack/prompts';
import { createWorkspace } from '../src/commands/workspace/create.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stagingDir = path.join(__dirname, 'temp-create-prompt-test');
const originalCwd = process.cwd();

beforeAll(async () => {
  await fs.mkdir(stagingDir, { recursive: true });
  process.chdir(stagingDir);
});

afterAll(async () => {
  process.chdir(originalCwd);
  await fs.rm(stagingDir, { recursive: true, force: true });
});

describe('workspace create — the name prompt', () => {
  it('asks for the name when none is given and trims the answer', async () => {
    vi.mocked(p.group).mockResolvedValueOnce({ workspaceName: '  prompted-workspace  ' } as never);

    const exitCode = await createWorkspace({});

    expect(exitCode).toBe(0);
    expect(p.intro).toHaveBeenCalled();
    await expect(fs.access(path.join(stagingDir, 'prompted-workspace', 'workspace.yaml'))).resolves.toBeUndefined();
  });

  it('validates the prompted name like a given one', async () => {
    vi.mocked(p.group).mockResolvedValueOnce({ workspaceName: 'Not_Kebab' } as never);

    const exitCode = await createWorkspace({});

    expect(exitCode).toBe(1);
    expect(await fs.readdir(stagingDir)).toEqual(['prompted-workspace']);
  });

  it('exits 0 and writes nothing when the prompt is cancelled', async () => {
    vi.mocked(p.group).mockImplementationOnce((async (_prompts: unknown, groupOptions?: { onCancel?: (arg: unknown) => void }) => {
      groupOptions?.onCancel?.({});
    }) as never);

    const exitCode = await createWorkspace({});

    expect(exitCode).toBe(0);
    expect(p.cancel).toHaveBeenCalledWith('Operation cancelled.');
    expect(await fs.readdir(stagingDir)).toEqual(['prompted-workspace']);
  });
});
