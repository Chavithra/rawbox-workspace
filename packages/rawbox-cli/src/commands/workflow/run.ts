import fs from 'node:fs/promises';
import path from 'node:path';

import * as p from '@clack/prompts';
import { err, ok, type Result } from 'neverthrow';
import pc from 'picocolors';

import {
  OUTCOME,
  createOtelSink,
  createRunId,
  getProcessStartedAtMs,
  isValidRunId,
  loadWorkflowFile,
  resolveLogsConfig,
  runWorkflowInstance,
  type ResolvedLogsConfig,
  type RunEventSink,
  type SeedOverrideLayer,
  type Workflow,
  type Workspace,
} from '@rawbox/runner';

import { createTerminalSink, resolveDefaultOutputMode } from '../../render/terminal-sink.js';
import { pruneOptionsFromResolvedLogs, pruneRunsOpportunistically } from '../../runs/prune.js';
import { writeRegistryEntrySync } from '../../runs/registry-io.js';
import { createRunRegistrySink } from '../../runs/registry-sink.js';
import {
  readRegistryEntry,
  registryFilePathFor,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';
// Statically imported on purpose, and safe to be: `telemetry/otel.ts` has no
// static OpenTelemetry import of its own — every SDK package is behind a
// dynamic `import()` inside `startOtelSdk`, so a run that never activates the
// bridge never loads one (rawbox-runner README, "OpenTelemetry").
import { isOtelActive, startOtelSdk, type OtelSession } from '../../telemetry/otel.js';
import { getErrorMessage } from '../../utils/error.js';
import type { ExitCode } from '../../utils/exit.js';
import { parseSeedFlagList, seedOverrideLayerFromFlags } from '../../utils/seed-flag.js';
import {
  addRunOptions,
  runOptionsFromArgv,
  type RunArgv,
  type WorkflowRunOptions,
} from './run-options.js';
import { setUpDependencies } from './run-setup.js';
import {
  loadRunWorkspace,
  resolveRunWorkspace,
  workspaceSourceOf,
  type RunWorkspace,
  type ScratchWorkspace,
} from './run-workspace.js';
import { withShutdownSignals } from './shutdown-signals.js';

/**
 * Shared yargs builder and handler for the `run` command.
 * Used by both `workflow run` and the top-level `run` alias.
 */
export const runCommandDefinition = {
  builder: addRunOptions,
  handler: (argv: RunArgv): Promise<ExitCode> =>
    runWorkflowCommand(argv['workflow-path'], runOptionsFromArgv(argv)),
};

// ---------------------------------------------------------------------------
// Before the run
// ---------------------------------------------------------------------------

/** The flags that can be wrong on their own, checked. */
interface RunFlags {
  /** The `--seed` flags, applied over the workspace's `seedOverrides:`. */
  readonly seedOverrideLayer: SeedOverrideLayer | undefined;
  /** The run `--resume` names; `undefined` starts a new one. */
  readonly resumedRunId: string | undefined;
}

function parseRunFlags(options: WorkflowRunOptions): Result<RunFlags, string> {
  const seedValueRecord = parseSeedFlagList(options.seed ?? []);
  if (seedValueRecord.isErr()) {
    return err(seedValueRecord.error);
  }

  // The run id names the registry entry and the default log files.
  const resumedRunId = options.resume?.trim();
  if (resumedRunId !== undefined && !isValidRunId(resumedRunId)) {
    return err(
      'Invalid --resume value: a run id is letters, digits, ".", "_" and "-", ' +
        'starting with a letter or digit.',
    );
  }

  return ok({
    seedOverrideLayer: seedOverrideLayerFromFlags(seedValueRecord.value),
    resumedRunId,
  });
}

async function loadWorkflow(
  workflowPath: string,
  absoluteWorkflowPath: string,
): Promise<Result<Workflow, string>> {
  try {
    const loaded = await loadWorkflowFile(absoluteWorkflowPath, workflowPath);
    return loaded.mapErr((failure) => failure.message);
  } catch (error) {
    return err(`Failed to load workflow "${workflowPath}": ${getErrorMessage(error)}`);
  }
}

/**
 * `--fresh`: deletes this scratch name's LMDB environment and no other's.
 * `BoxStoreLmdb.create` opens it at `<target folder>/data/<workspace name>/`,
 * and nothing has opened the store yet, so there is nothing to close first.
 */
async function wipeScratchData({ targetFolder, workspace }: ScratchWorkspace): Promise<void> {
  await fs.rm(path.join(targetFolder, 'data', workspace.name), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// The run's id, files and registry entry
// ---------------------------------------------------------------------------

interface RegisteredRun {
  readonly runId: string;
  readonly registryFilePath: string;
  readonly logFilePath: string;
  readonly errorLogFilePath: string;
  /** `logs:`, resolved per field: CLI flag, workspace document, built-in default. */
  readonly logs: ResolvedLogsConfig;
}

/** Where the run logs: the flags, then what the resumed run used, then the default under `logDir`. */
function logPathsFor(
  runId: string,
  logDir: string,
  resumedEntry: RunRegistryEntry | undefined,
  options: WorkflowRunOptions,
): Pick<RegisteredRun, 'logFilePath' | 'errorLogFilePath'> {
  return {
    logFilePath: options.logFile
      ? path.resolve(process.cwd(), options.logFile)
      : (resumedEntry?.log_path ?? path.join(logDir, `${runId}.ndjson`)),
    errorLogFilePath: options.errorLog
      ? path.resolve(process.cwd(), options.errorLog)
      : (resumedEntry?.error_log_path ?? path.join(logDir, `${runId}.error.ndjson`)),
  };
}

/** `run` has no flags for `prune:` or `rotate:`, so only these two fields are overridden. */
function resolveRunLogs(
  workspace: Workspace | undefined,
  { logAsync, logSteps }: WorkflowRunOptions,
): ResolvedLogsConfig {
  return resolveLogsConfig({
    workspace,
    override: {
      ...(logAsync !== undefined ? { async: logAsync } : {}),
      ...(logSteps !== undefined ? { steps: logSteps } : {}),
    },
  });
}

/**
 * Gives the run its id and log paths, prunes earlier runs, and writes its
 * `bootstrapping` registry entry (OBSERVABILITY.md, "Lifecycle and crash
 * detection").
 *
 * The id is generated here, before any sink exists, so the default log
 * filenames and every event carry the same one. The entry is written before
 * `runWorkflowInstance` is called, so a run that dies in that function's own
 * preflight is visible as `bootstrapping` rather than absent.
 */
async function registerRun(
  workflow: Workflow,
  runWorkspace: RunWorkspace,
  resumedRunId: string | undefined,
  options: WorkflowRunOptions,
): Promise<RegisteredRun> {
  const { targetFolder } = runWorkspace;
  const runId = resumedRunId ?? createRunId();
  const registryFilePath = registryFilePathFor(targetFolder, runId);
  const resumedEntry =
    resumedRunId === undefined ? undefined : await readRegistryEntry(registryFilePath);

  // One directory per workflow name, so concurrent workflows of one workspace
  // never collide.
  const logDir = path.join(targetFolder, 'logs', workflow.name);
  const { logFilePath, errorLogFilePath } = logPathsFor(runId, logDir, resumedEntry, options);

  const { name: workspaceName, workspace } = await loadRunWorkspace(runWorkspace);
  const logs = resolveRunLogs(workspace, options);

  // Not while resuming, so pruning cannot delete the run being resumed, and not
  // when the document did not load: the built-in bounds are not this
  // workspace's own `logs.prune:`.
  if (resumedRunId === undefined && workspace !== undefined) {
    await pruneRunsOpportunistically(targetFolder, pruneOptionsFromResolvedLogs(logs.prune));
  }

  writeRegistryEntrySync(registryFilePath, {
    format: RUN_REGISTRY_FORMAT,
    run_id: runId,
    workspace: workspaceName,
    workflow: workflow.name,
    pid: process.pid,
    pid_started_at: getProcessStartedAtMs(process.pid) ?? Date.now(),
    started_at: resumedEntry?.started_at ?? new Date().toISOString(),
    log_path: logFilePath,
    error_log_path: errorLogFilePath,
    status: RUN_STATUS.BOOTSTRAPPING,
  });

  return { runId, registryFilePath, logFilePath, errorLogFilePath, logs };
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * The optional OpenTelemetry bridge (rawbox-runner README, "OpenTelemetry").
 *
 * The SDK must be started *before* `createOtelSink` reads the API globals for a
 * meter, and shut down *after* the run so the exporters flush what it produced.
 * Telemetry is an observer of the run, never a precondition for it: a broken
 * exporter config must not stop a workflow from executing.
 */
async function startTelemetry(
  otel: boolean | undefined,
): Promise<{ sinkList: RunEventSink[]; session: OtelSession | undefined }> {
  if (!isOtelActive(otel)) {
    return { sinkList: [], session: undefined };
  }

  let session: OtelSession | undefined;
  try {
    session = await startOtelSdk((message) => p.log.warn(message));
    return { sinkList: [createOtelSink()], session };
  } catch (error) {
    p.log.warn(
      pc.yellow(
        `OpenTelemetry export could not be started, continuing without it: ${getErrorMessage(error)}`,
      ),
    );
    return { sinkList: [], session };
  }
}

/**
 * Executes a registered run, narrated by the terminal sink, and answers with
 * its exit code.
 *
 * The terminal sink is just another `RunEventSink`: it sees what the NDJSON file
 * does and renders a header, one line per step execution, and a recap that
 * includes the log paths, so a successful run needs nothing printed here.
 */
async function executeRun(
  run: RegisteredRun,
  runWorkspace: RunWorkspace,
  absoluteWorkflowPath: string,
  { seedOverrideLayer, resumedRunId }: RunFlags,
  options: WorkflowRunOptions,
): Promise<ExitCode> {
  const { runId, logFilePath, errorLogFilePath, logs } = run;
  const terminalSink = createTerminalSink({
    mode: options.output ?? resolveDefaultOutputMode(process.stdout.isTTY === true),
    verbosity: options.verbosity ?? 0,
    logFilePath,
    errorLogFilePath,
    // Read only by the raw-stream modes, which must stay byte-identical to the
    // log file.
    logAsync: logs.async,
    steps: logs.steps,
  });
  const telemetry = await startTelemetry(options.otel);

  let result: Awaited<ReturnType<typeof runWorkflowInstance>>;
  let interruptedExitCode: ExitCode;
  try {
    ({ value: result, interruptedExitCode } = await withShutdownSignals((signal) =>
      runWorkflowInstance(
        workspaceSourceOf(runWorkspace),
        absoluteWorkflowPath,
        logFilePath,
        errorLogFilePath,
        {
          runId,
          sinkList: [terminalSink, createRunRegistrySink(run.registryFilePath), ...telemetry.sinkList],
          signal,
          logsAsync: logs.async,
          logsRotate: logs.rotate,
          // Reaches the file sink's main route only: the terminal and OTel sinks
          // observe the producer's events, so `-v` and every span keep their
          // input/output whatever this says.
          logsSteps: logs.steps,
          ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
          ...(options.preflightTimeoutMs !== undefined
            ? { preflightTimeoutMs: options.preflightTimeoutMs }
            : {}),
          ...(seedOverrideLayer ? { seedOverrideLayerList: [seedOverrideLayer] } : {}),
          ...(resumedRunId !== undefined ? { resume: true } : {}),
        },
      ),
    ));
  } finally {
    // Before any return or throw: a failed run is exactly the one whose trace must arrive,
    // and the exit its code causes would drop the buffered spans.
    await telemetry.session?.shutdown();
  }

  if (result.isErr()) {
    // The sink already rendered the failure in full, in every mode; this line
    // is for a reader of the terminal's own messages, not of stdout.
    return fail(`Error executing workflow: ${result.error}`);
  }
  // The abandoned step handler may still hold the event loop open (a pending
  // timer, an open socket), so the non-zero code matters: `cli.ts` exits hard
  // on it.
  return result.value.outcome === OUTCOME.INTERRUPTED ? interruptedExitCode : 0;
}

function fail(message: string): ExitCode {
  p.log.error(pc.red(message));
  return 1;
}

/**
 * Runs a workflow from nothing more than a workflow path: the workspace context
 * is auto-discovered unless `--workspace` names it or `--workspace-name` opts
 * out of having a document at all, missing plugins are installed, and the logs
 * land under the resolved target folder unless `--log-file`/`--error-log` say
 * otherwise.
 */
export async function runWorkflowCommand(
  workflowPath: string,
  options: WorkflowRunOptions = {},
): Promise<ExitCode> {
  const absoluteWorkflowPath = path.resolve(process.cwd(), workflowPath);

  // Before any I/O, so a malformed flag is never reported as a failure of a
  // document that had nothing wrong with it.
  const flags = parseRunFlags(options);
  if (flags.isErr()) return fail(flags.error);

  const workflow = await loadWorkflow(workflowPath, absoluteWorkflowPath);
  if (workflow.isErr()) return fail(workflow.error);

  const workspace = await resolveRunWorkspace(workflowPath, absoluteWorkflowPath, options);
  if (workspace.isErr()) return fail(workspace.error);
  const runWorkspace = workspace.value;

  if (options.fresh && runWorkspace.kind === 'scratch') {
    await wipeScratchData(runWorkspace);
  }

  const setup = await setUpDependencies(workflow.value, runWorkspace, options.setup);
  if (setup.isErr()) return fail(setup.error);

  const run = await registerRun(workflow.value, runWorkspace, flags.value.resumedRunId, options);
  return executeRun(run, runWorkspace, absoluteWorkflowPath, flags.value, options);
}
