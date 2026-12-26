import { describe, it, expect, vi, beforeEach } from 'vitest';

// Every command module is replaced by a recorder: this file is about what the
// yargs tree hands each command — which flag becomes which option, with which
// type — and not about what the commands then do.
const commandMocks = vi.hoisted(() => ({}) as Record<string, ReturnType<typeof import('vitest').vi.fn>>);

function recorder(name: string): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (..._args: unknown[]) => 0);
  commandMocks[name] = fn;
  return fn;
}

vi.mock('../src/commands/plugin/create.js', () => ({ createPlugin: recorder('createPlugin') }));
vi.mock('../src/commands/plugin/info.js', () => ({ pluginInfo: recorder('pluginInfo') }));
vi.mock('../src/commands/operation/create.js', () => ({ createOperation: recorder('createOperation') }));
vi.mock('../src/commands/workspace/create.js', () => ({
  createWorkspace: recorder('createWorkspace'),
  WORKSPACE_TEMPLATE_LIST: ['default', 'multi-process'],
}));
vi.mock('../src/commands/registry/hash.js', () => ({ registryHash: recorder('registryHash') }));
vi.mock('../src/commands/workspace/verify.js', () => ({ verifyWorkspace: recorder('verifyWorkspace') }));
vi.mock('../src/commands/workflow/verify.js', () => ({ verifyWorkflow: recorder('verifyWorkflow') }));
vi.mock('../src/commands/workflow/lock.js', () => ({ lockWorkflow: recorder('lockWorkflow') }));
vi.mock('../src/commands/runs/list.js', () => ({ runsListCommand: recorder('runsListCommand') }));
vi.mock('../src/commands/runs/show.js', () => ({ runsShowCommand: recorder('runsShowCommand') }));
vi.mock('../src/commands/runs/tail.js', () => ({ runsTailCommand: recorder('runsTailCommand') }));
vi.mock('../src/commands/runs/prune.js', () => ({ runsPruneCommand: recorder('runsPruneCommand') }));
vi.mock('../src/commands/store/list.js', () => ({ storeListCommand: recorder('storeListCommand') }));
vi.mock('../src/commands/store/get.js', () => ({ storeGetCommand: recorder('storeGetCommand') }));
vi.mock('../src/commands/store/watch.js', () => ({ storeWatchCommand: recorder('storeWatchCommand') }));
vi.mock('../src/commands/workspace/status.js', () => ({ workspaceStatusCommand: recorder('workspaceStatusCommand') }));
vi.mock('../src/commands/workspace/logs.js', () => ({ workspaceLogsCommand: recorder('workspaceLogsCommand') }));

import { createCli } from '../src/cli.js';

async function parse(args: string[]): Promise<void> {
  await createCli(args).exitProcess(false).parseAsync();
}

beforeEach(() => {
  for (const fn of Object.values(commandMocks)) {
    fn.mockClear();
  }
});

describe('cli option mapping', () => {
  it('plugin create: --name and --install', async () => {
    await parse(['plugin', 'create', '--name', 'rawbox-plugin-x', '--install']);
    expect(commandMocks.createPlugin).toHaveBeenCalledWith({ name: 'rawbox-plugin-x', install: true });

    await parse(['plugin', 'create', '-n', 'rawbox-plugin-y', '--no-install']);
    expect(commandMocks.createPlugin).toHaveBeenLastCalledWith({ name: 'rawbox-plugin-y', install: false });

    await parse(['plugin', 'create']);
    expect(commandMocks.createPlugin).toHaveBeenLastCalledWith({ name: undefined, install: undefined });
  });

  it('plugin info: file, and workspace only when given', async () => {
    await parse(['plugin', 'info', 'wf.yaml']);
    expect(commandMocks.pluginInfo).toHaveBeenLastCalledWith('wf.yaml', {});
    await parse(['plugin', 'info', 'wf.yaml', '--workspace', 'ws.yaml']);
    expect(commandMocks.pluginInfo).toHaveBeenLastCalledWith('wf.yaml', { workspace: 'ws.yaml' });
  });

  it('operation create: --name', async () => {
    await parse(['operation', 'create', '-n', 'sum-numbers']);
    expect(commandMocks.createOperation).toHaveBeenCalledWith({ name: 'sum-numbers' });
  });

  it('workspace create: workflows as strings, registry, skills default true and --no-skills', async () => {
    await parse(['workspace', 'create', '-n', 'ws', '-w', './a.yaml', './b.yaml', '--registry', 'http://localhost:4873']);
    expect(commandMocks.createWorkspace).toHaveBeenLastCalledWith({
      name: 'ws',
      workflows: ['./a.yaml', './b.yaml'],
      registry: 'http://localhost:4873',
      skills: true,
    });

    await parse(['workspace', 'create', '--no-skills']);
    expect(commandMocks.createWorkspace).toHaveBeenLastCalledWith({
      name: undefined,
      workflows: undefined,
      registry: undefined,
      skills: false,
    });

    await parse(['workspace', 'create', '-n', 'ws', '--template', 'multi-process']);
    expect(commandMocks.createWorkspace).toHaveBeenLastCalledWith({
      name: 'ws',
      workflows: undefined,
      registry: undefined,
      skills: true,
      template: 'multi-process',
    });

    await expect(parse(['workspace', 'create', '-n', 'ws', '--template', 'nope'])).rejects.toThrow(
      /Invalid values|choices/,
    );
  });

  it('workspace verify / registry hash / workflow lock take their positional', async () => {
    await parse(['workspace', 'verify', 'ws.yaml']);
    expect(commandMocks.verifyWorkspace).toHaveBeenCalledWith('ws.yaml');

    await parse(['registry', 'hash', 'reg.js', '--json']);
    expect(commandMocks.registryHash).toHaveBeenLastCalledWith('reg.js', { json: true });
    await parse(['registry', 'hash', 'reg.js']);
    expect(commandMocks.registryHash).toHaveBeenLastCalledWith('reg.js', { json: false });

    await parse(['workflow', 'lock', 'wf.yaml', '--workspace', 'ws.yaml']);
    expect(commandMocks.lockWorkflow).toHaveBeenCalledWith('wf.yaml', { workspace: 'ws.yaml' });
  });

  it('workflow verify: workspace, workspace-name and repeatable seed, omitted when absent', async () => {
    await parse(['workflow', 'verify', 'wf.yaml']);
    expect(commandMocks.verifyWorkflow).toHaveBeenLastCalledWith('wf.yaml', {});

    await parse(['workflow', 'verify', 'wf.yaml', '--workspace-name', 'implicit', '--seed', 'a=1', '--seed', 'b="x"']);
    expect(commandMocks.verifyWorkflow).toHaveBeenLastCalledWith('wf.yaml', {
      workspaceName: 'implicit',
      seed: ['a=1', 'b="x"'],
    });
  });

  it('workflow verify rejects --workspace together with --workspace-name', async () => {
    await expect(parse(['workflow', 'verify', 'wf.yaml', '--workspace', 'a', '--workspace-name', 'b'])).rejects.toThrow(
      /mutually exclusive|Arguments .* are mutually exclusive/,
    );
    expect(commandMocks.verifyWorkflow).not.toHaveBeenCalled();
  });

  it('workspace status: path, output, and --watch with or without a period', async () => {
    await parse(['workspace', 'status']);
    expect(commandMocks.workspaceStatusCommand).toHaveBeenLastCalledWith(undefined, { output: 'text' });

    await parse(['workspace', 'status', 'ws.yaml', '--output', 'json', '--watch']);
    expect(commandMocks.workspaceStatusCommand).toHaveBeenLastCalledWith('ws.yaml', { output: 'json', watch: true });

    await parse(['workspace', 'status', '--watch', '5000']);
    expect(commandMocks.workspaceStatusCommand).toHaveBeenLastCalledWith(undefined, {
      output: 'text',
      watch: true,
      watchIntervalMs: 5000,
    });
  });

  it('workspace logs: follow, repeatable workflow/run, since, and conflicting selectors', async () => {
    await parse(['workspace', 'logs']);
    expect(commandMocks.workspaceLogsCommand).toHaveBeenLastCalledWith(undefined, { follow: false, output: 'text' });

    await parse(['workspace', 'logs', 'ws', '-f', '--workflow', 'a', '--workflow', 'b', '--run', 'r1', '--output', 'json']);
    expect(commandMocks.workspaceLogsCommand).toHaveBeenLastCalledWith('ws', {
      follow: true,
      output: 'json',
      workflowList: ['a', 'b'],
      runIdList: ['r1'],
    });

    await parse(['workspace', 'logs', '--since', '15m']);
    expect(commandMocks.workspaceLogsCommand).toHaveBeenLastCalledWith(undefined, {
      follow: false,
      output: 'text',
      since: '15m',
    });

    await expect(parse(['workspace', 'logs', '--since', '1h', '--run', 'r'])).rejects.toThrow();

    await parse(['workspace', 'logs', '--until', '5m', '--verbose']);
    expect(commandMocks.workspaceLogsCommand).toHaveBeenLastCalledWith(undefined, {
      follow: false,
      output: 'text',
      until: '5m',
      verbose: true,
    });
  });

  it('runs list/show/tail', async () => {
    await parse(['runs', 'list', 'ws.yaml', '--output', 'json']);
    expect(commandMocks.runsListCommand).toHaveBeenLastCalledWith({ workspace: 'ws.yaml', output: 'json' });
    await parse(['runs', 'list']);
    expect(commandMocks.runsListCommand).toHaveBeenLastCalledWith({ output: 'text' });

    await parse(['runs', 'show', 'run-1']);
    expect(commandMocks.runsShowCommand).toHaveBeenLastCalledWith('run-1', { output: 'text' });

    await parse(['runs', 'tail', 'run-1', '-f']);
    expect(commandMocks.runsTailCommand).toHaveBeenLastCalledWith('run-1', { follow: true });
  });

  it('runs prune: numeric flags arrive as numbers, absent ones are not keys, 0 is kept', async () => {
    await parse(['runs', 'prune']);
    expect(commandMocks.runsPruneCommand).toHaveBeenLastCalledWith({ output: 'text' });

    await parse(['runs', 'prune', 'ws.yaml', '--keep', '0', '--older-than', '1.5', '--max-bytes', '1000', '--output', 'json']);
    expect(commandMocks.runsPruneCommand).toHaveBeenLastCalledWith({
      workspace: 'ws.yaml',
      keep: 0,
      olderThanDays: 1.5,
      maxBytes: 1000,
      output: 'json',
    });
  });

  it('store list/get/watch', async () => {
    await parse(['store', 'list', 'ws', '--workflow', 'wf', '--output', 'json']);
    expect(commandMocks.storeListCommand).toHaveBeenLastCalledWith('ws', { workflow: 'wf', output: 'json' });

    await parse(['store', 'get', 'ws', 'wf', 'k', '--full']);
    expect(commandMocks.storeGetCommand).toHaveBeenLastCalledWith('ws', 'wf', 'k', { full: true, output: 'text' });

    await parse(['store', 'watch', 'ws', 'wf:a', 'wf:b', '--interval', '250']);
    expect(commandMocks.storeWatchCommand).toHaveBeenLastCalledWith('ws', ['wf:a', 'wf:b'], { interval: 250, output: 'text' });

    await parse(['store', 'watch', 'ws']);
    expect(commandMocks.storeWatchCommand).toHaveBeenLastCalledWith('ws', [], { interval: 1000, output: 'text' });
  });

  it('an unknown output choice is rejected before the command runs', async () => {
    await expect(parse(['runs', 'list', '--output', 'yaml'])).rejects.toThrow(/Invalid values|choices/);
    expect(commandMocks.runsListCommand).not.toHaveBeenCalled();
  });
});
