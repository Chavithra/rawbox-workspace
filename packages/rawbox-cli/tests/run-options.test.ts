import { describe, it, expect } from 'vitest';
import yargs from 'yargs';

import { runCommandDefinition } from '../src/commands/workflow/run.js';
import { runOptionsFromArgv, type WorkflowRunOptions } from '../src/commands/workflow/run-options.js';
import { isOtelActive } from '../src/telemetry/otel.js';

// ---------------------------------------------------------------------------
// From a command line to `WorkflowRunOptions`, through the real yargs builder.
// What the options then do is `run-command.test.ts`.
// ---------------------------------------------------------------------------

/** The options `run wf.yaml <args>` asks for; rejects with yargs' own message when it refuses. */
async function optionsFrom(...args: string[]): Promise<WorkflowRunOptions> {
  let options: WorkflowRunOptions | undefined;
  await yargs(['run', 'wf.yaml', ...args])
    .exitProcess(false)
    .fail((message, error) => {
      throw error ?? new Error(message);
    })
    .command('run <workflow-path>', 'run', runCommandDefinition.builder, (argv) => {
      expect(argv['workflow-path']).toBe('wf.yaml');
      options = runOptionsFromArgv(argv);
    })
    .parseAsync();
  if (options === undefined) {
    throw new Error('the handler was not reached');
  }
  return options;
}

describe('run — flags to options', () => {
  it('leaves every option undefined when no flag is given, and verbosity 0', async () => {
    const { verbosity, ...rest } = await optionsFrom();

    expect(verbosity).toBe(0);
    expect(Object.values(rest).filter((value) => value !== undefined)).toEqual([]);
  });

  it.each<[string[], WorkflowRunOptions]>([
    [['--workspace', 'ws.yaml'], { workspace: 'ws.yaml' }],
    [['--workspace-name', 'scratch'], { workspaceName: 'scratch' }],
    [['--workspace-name', 'scratch', '--fresh'], { workspaceName: 'scratch', fresh: true }],
    [['--resume', 'run-1'], { resume: 'run-1' }],
    [['--log-file', 'a.txt', '--error-log', 'b.txt'], { logFile: 'a.txt', errorLog: 'b.txt' }],
    [['-e', 'b.txt'], { errorLog: 'b.txt' }],
    // The tri-states: neither flag given defers to a default, so `false` must
    // stay distinguishable from absent.
    [['--setup'], { setup: true }],
    [['--no-setup'], { setup: false }],
    [['--log-async'], { logAsync: true }],
    [['--no-log-async'], { logAsync: false }],
    [['--otel'], { otel: true }],
    [['--no-otel'], { otel: false }],
    [['--output', 'ndjson'], { output: 'ndjson' }],
    [['--output', 'json'], { output: 'json' }],
    [['--output', 'pretty'], { output: 'pretty' }],
    [['--output', 'quiet'], { output: 'quiet' }],
    [['--log-steps', 'summary'], { logSteps: 'summary' }],
    [['--heartbeat', '5000'], { heartbeatMs: 5000 }],
    // 0 disables, so it must not read as absent.
    [['--heartbeat', '0'], { heartbeatMs: 0 }],
    [['--preflight-timeout', '0'], { preflightTimeoutMs: 0 }],
    [['--seed', 'a=1', '--seed', 'b="x"'], { seed: ['a=1', 'b="x"'] }],
    [['-v'], { verbosity: 1 }],
    [['-vvv'], { verbosity: 3 }],
    [['-vvvvv'], { verbosity: 3 }],
  ])('%j', async (args, expected) => {
    expect(await optionsFrom(...args)).toEqual({ verbosity: 0, ...expected });
  });

  it('counts an empty value as a flag that was not given', () => {
    const options = runOptionsFromArgv({
      'workflow-path': 'wf.yaml',
      workspace: '',
      'workspace-name': '',
      'log-file': '',
      'error-log': '',
      resume: '',
    });

    expect(options).toEqual({ verbosity: 0 });
  });
});

describe('run — command lines yargs refuses', () => {
  it.each([
    [['--workspace', 'a.yaml', '--workspace-name', 'scratch'], /mutually exclusive/],
    [['--workspace-name', 's', '--fresh', '--resume', 'run-1'], /mutually exclusive/],
    [['--fresh'], /fresh -> workspace-name/],
    [['--workspace-name'], /Not enough arguments following: workspace-name/],
    [['--resume'], /Not enough arguments following: resume/],
    [['--output', 'xml'], /Invalid values:[\s\S]*output/],
    [['--log-steps', 'sumary'], /Invalid values:[\s\S]*"full", "summary", "off"/],
  ])('%j', async (args, expected) => {
    await expect(optionsFrom(...args)).rejects.toThrow(expected);
  });
});

// What the `--otel` tri-state and the environment come to; no SDK is loaded.
describe('--otel activation rule', () => {
  it('activates on the flag regardless of the environment', () => {
    expect(isOtelActive(true, {})).toBe(true);
    expect(isOtelActive(true, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(
      true,
    );
  });

  it('deactivates on --no-otel even when the endpoint env vars are set', () => {
    expect(isOtelActive(false, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(
      false,
    );
    expect(
      isOtelActive(false, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/v1/traces' }),
    ).toBe(false);
  });

  it('activates with no flag when either standard endpoint env var is set', () => {
    expect(isOtelActive(undefined, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(
      true,
    );
    expect(
      isOtelActive(undefined, {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/v1/traces',
      }),
    ).toBe(true);
  });

  it('stays inactive with neither a flag nor an endpoint', () => {
    expect(isOtelActive(undefined, {})).toBe(false);
    // A variable that says nothing about *where* telemetry goes must not
    // switch exporting on for someone who only wanted to name their service.
    expect(isOtelActive(undefined, { OTEL_SERVICE_NAME: 'my-service' })).toBe(false);
    // Nor must an empty string, which is how a shell passes "unset but exported".
    expect(isOtelActive(undefined, { OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })).toBe(false);
  });
});
