import path from 'node:path';
import { ok, err, type Result } from 'neverthrow';
import { ContractRegistryCache } from '@rawbox/plugin/core';
import { descriptorFor, type BoxLocation } from '@rawbox/store';

import { WorkflowRun } from '../machine/workflow-run.js';
import { runPreflight } from '../machine/preflight.js';
import {
  buildCheckpointBox,
  checkpointLocationFor,
  parseRunCheckpoint,
  workflowStepsHash,
  type CheckpointTarget,
  type RunCheckpoint,
} from '../machine/checkpoint.js';
import { loadAndValidateWorkspace } from './setup-workspace.js';
import type { Workspace } from '../workspace/workspace-types.js';
import type { ResolvedWorkflow, Workflow } from '../workflow/workflow-types.js';
import { readRawboxLock, verifyRawboxLock } from '../workflow/lock.js';
import { validateSeedData } from '../workflow/validation.js';
import { loadWorkflowFile } from '../workflow/load-workflow.js';
import { collectUnwiredStrategyProblems } from '../workflow/store-support.js';
import { openWorkflowStore, type OpenedWorkflowStore } from '../workflow/store-router.js';
import { resolveWorkflow } from '../workflow/resolver.js';
import {
  loadPluginDependencies,
  type SkippedPluginDependency,
} from '../workflow/plugin-dependencies.js';
import { resolveTargetFolder } from '../workspace/workspace-types.js';
import {
  collectWorkflowDependencies,
  resolveDependencyEnvDir,
} from '../workflow/dependency-env.js';
import {
  collectLogRotationProblems,
  type ResolvedLogRotate,
} from '../workspace/logs.js';
import {
  applySeedOverrides,
  formatSeedOverridePathProblems,
  seedOverrideLayerFor,
  summarizeAppliedSeedOverrides,
  type SeedOverrideLayer,
} from '../workspace/seed-overrides.js';
import { getErrorMessage } from '../utils/error.js';
import {
  BOOTSTRAP_STAGE,
  OUTCOME,
  RunEventEmitter,
  RunEventProducer,
  buildRunPlan,
  buildStepDescriptorList,
  createNdjsonFileSink,
  type BootstrapStage,
  type RunEventSink,
  type StepDetail,
} from '../events/index.js';

/**
 * Collapses a resolution-base list to its distinct absolute paths, preserving
 * order.
 *
 * The target folder defaults to the workspace directory and a run is often
 * launched from one of the two, so the three bases coincide in the common case.
 * Each duplicate would otherwise cost a redundant `createRequire` resolution
 * attempt per plugin and make the list misleading to anyone reading it.
 */
export function dedupePathList(pathList: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of pathList) {
    const absolute = path.resolve(candidate);
    if (seen.has(absolute)) {
      continue;
    }
    seen.add(absolute);
    result.push(absolute);
  }
  return result;
}


/** Renders a plugin skip list as an indented block, or '' when there are none. */
function formatSkipped(skipped: readonly SkippedPluginDependency[]): string {
  if (skipped.length === 0) {
    return '';
  }
  return (
    `\n\nPlugins that could not be loaded:\n` +
    skipped.map((s) => `  - '${s.plugin}' (${s.specifier}): ${s.reason}`).join('\n')
  );
}

/**
 * Derives the error-log path from the main log path when the caller did not
 * supply one, by inserting `.error` before the extension: `run.ndjson` →
 * `run.error.ndjson`, a path with no extension gets `.error` appended.
 *
 * Extension-agnostic on purpose — the CLI computes both paths explicitly from
 * the run id (OBSERVABILITY.md, "The run-event stream") and never relies on this, so the
 * only callers left are embedders that pass a single log path of their own
 * choosing.
 */
function deriveErrorLogFilePath(logFilePath: string): string {
  const ext = path.extname(logFilePath);
  const base = ext ? logFilePath.slice(0, -ext.length) : logFilePath;
  return `${base}.error${ext}`;
}

/**
 * The run's correlation id: `run_id` on every event, `params.runId` in the
 * machine, and the trace key the OTel bridge maps a run onto.
 *
 * Exported so a caller that needs the id before the run starts — the CLI,
 * to name its default log files after it (OBSERVABILITY.md, "The run-event stream") —
 * can generate it up front and pass it back in via
 * {@link RunWorkflowOptions.runId}, keeping the filename and the events'
 * `run_id` in lockstep by construction.
 */
export function createRunId(): string {
  return `run-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
}

/**
 * A run id names files (`runs/<run-id>.json`, `<run-id>.ndjson`) and the run's
 * checkpoint key, so it must be a plain file name: no separators, no leading
 * dot, bounded length.
 */
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId);
}

/**
 * What `runWorkflowInstance` accepts in place of a workspace document path
 * (workspace-less/"scratch" runs, README, "Implicit (workspace-less) workspaces"):
 *
 * - a `string` — the on-disk path-based flow, unchanged: the document is read,
 *   schema-validated and its directory derived from the path, exactly as
 *   before this type existed.
 * - `{ workspace, dir }` — an **already-validated** in-memory `Workspace`,
 *   paired with the directory that stands in for "the workspace directory"
 *   (plugin resolution base, `rawbox.lock` location, default target folder).
 *   Nothing is read from or written to disk on this branch — no
 *   `workspace.yaml` is ever synthesized. The caller (the CLI's scratch-run
 *   support) is responsible for constructing a `Workspace` that already
 *   satisfies the schema.
 */
export type WorkspaceSource = string | { workspace: Workspace; dir: string };

/** Options `runWorkflowInstance` accepts beyond its paths. */
export interface RunWorkflowOptions {
  /**
   * Extra destinations for the run-event stream, registered for the whole run
   * and fanned out to in order.
   *
   * The NDJSON file sink built from the two log paths is always registered
   * first, so a caller adds a terminal renderer or an exporter here without
   * losing the file. Each sink's
   * optional `flush()`/`close()` is awaited once the run's last event has been
   * emitted, before this function returns.
   */
  sinkList?: readonly RunEventSink[];
  /**
   * The run's correlation id (`run_id` on every event). Defaults to
   * {@link createRunId} when omitted.
   *
   * A caller that names its log files after the run — the CLI's default
   * `<run-id>.ndjson` / `<run-id>.error.ndjson` (OBSERVABILITY.md, "The
   * run-event stream") — must generate the id *before* building those paths and pass it
   * here, so the filename and the events inside it never disagree.
   *
   * An id {@link isValidRunId} rejects fails the run before any file is written
   * or store opened: the result is an `err`, and no event is emitted.
   */
  runId?: string;
  /**
   * Milliseconds between `run.heartbeat` events while a step is in flight
   * (OBSERVABILITY.md, "`run.heartbeat`"). Defaults to
   * {@link DEFAULT_HEARTBEAT_MS} (~10s); `0` disables heartbeats entirely.
   * `@rawbox/cli`'s `--heartbeat <ms>` sets this.
   */
  heartbeatMs?: number;
  /**
   * Milliseconds the run will wait for **preflight's definition preload**
   * before giving up. Defaults to
   * {@link DEFAULT_PREFLIGHT_TIMEOUT_MS} (30s); `0` disables the bound
   * entirely. `@rawbox/cli`'s `--preflight-timeout <ms>` sets this.
   *
   * Before any step is selected, the runner imports every step's definition
   * module (`preloadStepDefinitions` in `machine/preflight.ts`). A
   * module that blocks at import — a top-level `await` that never settles, a
   * socket opened at evaluation — hangs there, and preflight has no step, so it
   * emits no `run.heartbeat` and no `step.start`: the stream simply stops after
   * `run.start`. A step's own `timeoutMs` cannot cover this, because that bound
   * is declared inside the contract and the contract is unreadable until the
   * module has loaded. Hence a runner-level option.
   *
   * **Unlike a step, this defaults to a real bound.** A step blocking for hours
   * can be the product working (a feed waiting for a tick), so "absent means
   * unbounded" is load-bearing there. Module *evaluation* has no such case, so
   * the default here is a generous backstop rather than nothing. See
   * `preflight.ts`'s module doc for the full argument.
   *
   * An expired bound ends the run the same way any preflight failure does — an
   * error `run.end` carrying the diagnostic, which names the step and the
   * definition path the preload was on — plus `timed_out`/`timeout_ms` on that
   * event, which is what tells "hung at import" from "failed to import".
   */
  preflightTimeoutMs?: number;
  /**
   * Extra seed-override layers, appended **after** the workspace's own —
   * `CLI > workspace > workflow` (`workspace/seed-overrides.ts`'s module doc),
   * so a layer here wins any key the workspace also names. `@rawbox/cli`'s
   * `--seed key=<json>` builds exactly one such layer, from `run.ts`; embedders
   * needing a similar override supply their own the same way. Not selected by
   * workflow path the way the workspace's block is
   * (`seedOverrideLayerFor`): unlike a workspace, which holds many workflows'
   * blocks in one document, a layer supplied here is already scoped to this
   * one call — there is only ever the one workflow this run is for.
   */
  seedOverrideLayerList?: readonly SeedOverrideLayer[];
  /**
   * Graceful-shutdown seam (OBSERVABILITY.md, "Event kinds" and "Lifecycle and crash detection"): abort it to
   * conclude the run cleanly instead of killing the process.
   *
   * On abort while the run is live, no new step execution starts and the run
   * concludes promptly with a `run.end` of `outcome: "interrupted"` as its
   * final event, followed by the normal sink flush/close. A step handler in
   * flight is **not** waited for — its promise is abandoned (no `step.end` is
   * written for it) and `runWorkflowInstance` resolves promptly even against a
   * permanently blocked handler. The result is `ok({ outcome: "interrupted" })` — the run did what
   * it was told; the caller (the CLI) decides the exit code.
   *
   * An abort during preflight does not cancel the preflight stages mid-way:
   * they run to their next boundary exactly as without a signal (a preflight
   * failure still reports `bootstrap.error` as today), and an abort observed
   * by the time preflight completes concludes the run with an interrupted
   * `run.end` — zero steps executed — before the machine ever starts.
   *
   * Both a bounded step's `timeoutMs` deadline (`run-actor.ts`) and
   * preflight's {@link preflightTimeoutMs} deadline (`preflight.ts`) cancel
   * their timers cleanly when the signal aborts, so neither deadline timer
   * outlives an interrupt. An abandoned step handler's own pending timers or
   * open handles, however, can still keep an embedder's event loop open if the
   * handler ignores `context.signal`; `@rawbox/cli` is unaffected because it
   * exits on a non-zero exit code rather than idling.
   */
  signal?: AbortSignal;
  /**
   * Buffer the NDJSON file sink's writes instead of writing each line before
   * returning — `logs.async` in the workspace document, `--log-async` on the
   * CLI, both resolved by `resolveLogsConfig` (`workspace/logs.ts`). Defaults
   * to `false`: synchronous, so a run killed mid-workflow keeps the lines that
   * explain why.
   *
   * **Resolved by the caller, not read off the workspace here**, and that is
   * forced rather than chosen: the sink has to exist before the workspace
   * document is loaded, because a `bootstrap.error` at
   * {@link BOOTSTRAP_STAGE.WORKSPACE} — a malformed or missing document — is
   * itself an event this sink must be able to write. So there is no point in
   * this function at which `workspace.logs.async` is known *and* the sink is
   * not yet built. `@rawbox/cli` loads the workspace for its own reasons
   * before calling here (the run-registry entry and the opportunistic prune
   * both need it) and passes the resolved value in; an embedder that wants a
   * document's `logs.async` honoured resolves it the same way.
   *
   * With `true`, the sink implements `flush()`/`close()` and the caller must
   * let them run before any `process.exit()` — see
   * {@link RunWorkflowOptions.sinkList}. This function always awaits them, on
   * every exit path.
   */
  logsAsync?: boolean;
  /**
   * When the NDJSON file sink starts a new segment of this run's log and how
   * many segments it keeps — `logs.rotate:` in the workspace document,
   * resolved by `resolveLogsConfig` (`workspace/logs.ts`).
   *
   * Resolved by the caller for exactly the reason {@link logsAsync} is: the
   * sink must exist before the workspace document has been read, because a
   * `bootstrap.error` about that document is itself an event it has to write.
   *
   * Omitted means the built-in pair, so **a caller that passes nothing still
   * rotates** (`LOG_ROTATE_DEFAULT_MAX_BYTES` * `LOG_ROTATE_DEFAULT_MAX_FILES`
   * = 1 GiB per run). `logFilePath` keeps naming segment 0 either way, so a
   * caller that recorded that path elsewhere — `@rawbox/cli`'s run registry
   * does — needs no second path.
   */
  logsRotate?: ResolvedLogRotate;
  /**
   * How much of a `step.start` / `step.end` the **main** NDJSON log keeps —
   * `logs.steps:` in the workspace document, `--log-steps` on the CLI, both
   * resolved by `resolveLogsConfig` (`workspace/logs.ts`). Omitted means
   * `full`: every field, the bytes this function has always written.
   *
   * Resolved by the caller for exactly the reason {@link logsAsync} and
   * {@link logsRotate} are: the sink must exist before the workspace document
   * has been read, because a `bootstrap.error` about that document is itself
   * an event it has to write.
   *
   * Reaches the file sink's **main route only**. The error log keeps full
   * `input`/`output` on a failed step under every value, and the caller's own
   * sinks ({@link RunWorkflowOptions.sinkList} — the terminal renderer, the
   * OTel bridge) never see this at all: they observe the producer's events,
   * which are unchanged. That is the point of the policy living on a sink
   * route rather than in the producer — see `events/ndjson-file-sink.ts`'s
   * "`logs.steps`" section.
   */
  logsSteps?: StepDetail;
  /**
   * Resume an existing run from its last committed checkpoint in storage.
   * Requires an explicit `runId`. When `true`, `seedData` is NOT re-written
   * and execution starts at the checkpointed `nextStepIndex`.
   */
  resume?: boolean;
}

/**
 * The value inside an ok `Result` from {@link runWorkflowInstance}: how the
 * run concluded. `ok` for a run that ran to completion, `interrupted` for a
 * graceful operator stop ({@link RunWorkflowOptions.signal}). A failed run is
 * the `err` branch, as it always was.
 */
export interface RunConclusion {
  outcome: typeof OUTCOME.OK | typeof OUTCOME.INTERRUPTED;
}

/**
 * Loads a workspace and a workflow file, resolves the workflow into the runtime
 * model, initializes a MachineInstance, and executes the workflow — emitting the
 * typed run-event stream (`../events/`) throughout.
 *
 * The order here is load-bearing. The authoring model and the runtime model
 * are different schemas, so the file is validated
 * as `Workflow` and only the *resolved* result reaches the machine. Resolution
 * needs the contract registries in hand — `plugin:` becomes a
 * `contractRegistryHash` — so plugins are loaded *before* resolution.
 *
 * Observability is a stream, not a side effect: every stage below reports
 * through one {@link RunEventProducer}, whose events reach the NDJSON files via
 * a sink like any other consumer. The two log paths remain explicit
 * parameters of this function — this is the low-level seam. The optional
 * flags defaulting into `.rawbox/logs/<workflow name>/<run-id>.ndjson`
 * (OBSERVABILITY.md, "The run-event stream") are a CLI-layer concern: the CLI generates
 * the run id up front with {@link createRunId}, builds the default paths from
 * it, and passes the same id back in via {@link RunWorkflowOptions.runId} so
 * the filenames and the events inside them agree.
 *
 * @param workspaceSource - Path to the workspace document, or an
 *   already-validated in-memory workspace paired with its directory — see
 *   {@link WorkspaceSource}.
 * @param workflowPath - Path to the workflow document.
 * @param logFilePath - Where the full NDJSON event log is appended.
 * @param errorLogFilePath - Where failure events are mirrored. Derived from
 *   `logFilePath` when omitted.
 * @param options - See {@link RunWorkflowOptions}.
 */
export async function runWorkflowInstance(
  workspaceSource: WorkspaceSource,
  workflowPath: string,
  logFilePath: string,
  errorLogFilePath?: string,
  options: RunWorkflowOptions = {},
): Promise<Result<RunConclusion, string>> {
  if (options.runId !== undefined && !isValidRunId(options.runId)) {
    // Refused before the log files exist, so the caller's sinks are closed but
    // receive no event.
    await new RunEventEmitter(options.sinkList ?? []).close();
    return err(
      `Invalid runId ${JSON.stringify(options.runId)}: a run id is letters, digits, ".", "_" and "-", ` +
        'starting with a letter or digit, at most 128 characters.',
    );
  }

  const producer = createRunProducer(
    path.resolve(logFilePath),
    path.resolve(errorLogFilePath ?? deriveErrorLogFilePath(logFilePath)),
    options,
  );

  try {
    return await executeWorkflowRun(
      producer,
      absoluteWorkspaceSource(workspaceSource),
      path.resolve(workflowPath),
      options,
    );
  } catch (e) {
    // The backstop. Every stage above answers with a `Result` and none is
    // meant to throw, but a plugin's registry is third-party code crossing an
    // `import()`, and a bug anywhere in the pipeline lands here too. This
    // function's signature promises a `Result`, the README documents callers
    // as needing only `isErr()`, and `@rawbox/cli` awaits it with no `catch`
    // of its own — so a rejection here would be an unhandled one, after
    // `run.start` may already have been logged. `end` is a no-op before
    // `run.start` and closes the stream with the failure after it.
    const message = `Workflow run failed unexpectedly: ${getErrorMessage(e)}`;
    producer.end(OUTCOME.ERROR, { message });
    return err(message);
  } finally {
    // Unconditional: a throw anywhere above still leaves the log files complete
    // and every sink shut down.
    await producer.close();
  }
}

function absoluteWorkspaceSource(source: WorkspaceSource): WorkspaceSource {
  return typeof source === 'string'
    ? path.resolve(source)
    : { workspace: source.workspace, dir: path.resolve(source.dir) };
}

/** The run's producer, with the NDJSON file sink registered ahead of the caller's sinks. */
function createRunProducer(
  absoluteLogFilePath: string,
  absoluteErrorLogFilePath: string,
  options: RunWorkflowOptions,
): RunEventProducer {
  const fileSink = createNdjsonFileSink(absoluteLogFilePath, absoluteErrorLogFilePath, {
    async: options.logsAsync ?? false,
    ...(options.logsRotate !== undefined ? { rotate: options.logsRotate } : {}),
    ...(options.logsSteps !== undefined ? { steps: options.logsSteps } : {}),
    // The sink is a constructor argument of the producer it calls back into;
    // a roll only ever happens while the producer emits, so the binding below
    // is initialised by then.
    onSegmentRotate: (info) => producer.logRotate(info),
  });
  const producer: RunEventProducer = new RunEventProducer({
    runId: options.runId ?? createRunId(),
    sinkList: [fileSink, ...(options.sinkList ?? [])],
    ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
  });
  return producer;
}

/** Why a run stopped while still getting ready, and the stage it was in. */
interface BootstrapFailure {
  readonly stage: BootstrapStage;
  readonly message: string;
}

function bootstrapFailure(
  stage: BootstrapStage,
  message: string,
): Result<never, BootstrapFailure> {
  return err({ stage, message });
}

/**
 * Emits a `bootstrap.error`, terminates the stream, and returns the diagnostic
 * to the caller unchanged.
 *
 * `end` is a no-op until `run.start` has been emitted, so a failure in the
 * stages that establish the run's identity terminates the stream with the
 * bootstrap event alone — there is no `run.end` for a run that never started.
 */
function failBootstrap(
  producer: RunEventProducer,
  { stage, message }: BootstrapFailure,
): Result<never, string> {
  producer.bootstrapError(stage, message);
  producer.end(OUTCOME.ERROR, { message });
  return err(message);
}

/**
 * Ends the run with an error `run.end` and no `bootstrap.error`: how a failed
 * preflight and a failed execution are both reported.
 *
 * `timeoutMs` is present when a runner bound ended the run. For a preflight
 * timeout this `run.end` is the only event that can carry it, since no step
 * ever started. See `machine-types.ts`'s `error` doc for why it travels beside
 * the message rather than inside it.
 */
function failExecution(
  producer: RunEventProducer,
  error: { message: string; stack?: string | undefined; timeoutMs?: number | undefined },
): Result<never, string> {
  producer.end(
    OUTCOME.ERROR,
    { message: error.message, ...(error.stack ? { stack: error.stack } : {}) },
    error.timeoutMs,
  );
  return err(`Workflow execution failed: ${error.message}`);
}

/**
 * The final event of a run an operator stopped: the step counts that actually
 * reported, no `severity` and no `error` — a stop is intent, not an alarm
 * (OBSERVABILITY.md, "`severity`").
 */
function concludeInterrupted(producer: RunEventProducer): Result<RunConclusion, never> {
  producer.end(OUTCOME.INTERRUPTED);
  return ok({ outcome: OUTCOME.INTERRUPTED });
}

/**
 * The run itself: load, resolve, preflight, open the store, seed or resume,
 * drive the machine — every exit routed through `producer`.
 *
 * Nothing is written to storage, and no store is created, before every check
 * that can refuse the run has passed. Once open, the store is always closed.
 */
async function executeWorkflowRun(
  producer: RunEventProducer,
  workspaceSource: WorkspaceSource,
  absoluteWorkflowPath: string,
  options: RunWorkflowOptions,
): Promise<Result<RunConclusion, string>> {
  const { signal, resume = false } = options;

  if (resume && options.runId === undefined) {
    return failBootstrap(producer, {
      stage: BOOTSTRAP_STAGE.RESUME,
      message: 'Resuming a workflow run requires an explicit non-empty runId.',
    });
  }

  const documentsResult = await loadRunDocuments(
    workspaceSource,
    absoluteWorkflowPath,
    options.seedOverrideLayerList ?? [],
  );
  if (documentsResult.isErr()) {
    return failBootstrap(producer, documentsResult.error);
  }
  const documents = documentsResult.value;

  // The documents are what establish the run's identity, so only their failures
  // precede `run.start`. The applied overrides are echoed right after it: a
  // `--seed` leaves no file, diff or lock entry, so the stream is the only
  // artifact the run's behaviour can be reconstructed from.
  producer.start(documents.workspace.name, documents.authoredWorkflow.name);
  if (options.resume !== true) {
    producer.seedOverrideApplied(documents.appliedSeedOverrideList);
  }

  const planResult = await resolveRunPlan(documents, producer);
  if (planResult.isErr()) {
    return failBootstrap(producer, planResult.error);
  }
  const plan = planResult.value;
  producer.setStepDescriptorList(
    buildStepDescriptorList(documents.authoredWorkflow, plan.workflow),
  );
  producer.runPlan(buildRunPlan(plan.workflow));

  return runPreflightAndExecute(producer, documents, plan, absoluteWorkflowPath, {
    preflightTimeoutMs: options.preflightTimeoutMs,
    resume,
    signal,
  });
}

async function runPreflightAndExecute(
  producer: RunEventProducer,
  documents: RunDocuments,
  plan: RunPlan,
  absoluteWorkflowPath: string,
  options: {
    preflightTimeoutMs: number | undefined;
    resume: boolean;
    signal: AbortSignal | undefined;
  },
): Promise<Result<RunConclusion, string>> {
  const { workflow, contractRegistryCache, resolvedTargetFolder } = plan;
  const { signal, resume } = options;

  const preflightResult = await runPreflight(
    {
      contractRegistryCache,
      workflow,
      workspace: documents.workspace.name,
      preflightTimeoutMs: options.preflightTimeoutMs,
    },
    signal,
  );
  if (preflightResult.isErr()) {
    return signal?.aborted
      ? concludeInterrupted(producer)
      : failExecution(producer, preflightResult.error);
  }

  const openedStoreResult = await openWorkflowStore({
    authoredWorkflow: documents.authoredWorkflow,
    resolvedWorkflow: workflow,
    workspace: documents.workspace,
    workspaceLabel: documents.workspaceLabel,
    workflowLabel: absoluteWorkflowPath,
    resolvedTargetFolder,
    env: process.env,
  });
  if (openedStoreResult.isErr()) {
    return failBootstrap(producer, {
      stage: BOOTSTRAP_STAGE.STORE,
      message: openedStoreResult.error,
    });
  }

  const { close: closeStore, boxStore, checkpointStrategy } = openedStoreResult.value;
  try {
    return await executeWithStore(
      {
        boxStore,
        checkpoint: { strategy: checkpointStrategy, workflowHash: workflowStepsHash(workflow) },
        producer,
        workflow,
        workspaceName: documents.workspace.name,
      },
      contractRegistryCache,
      { resume, signal },
    );
  } finally {
    await closeStore();
  }
}

// ---------------------------------------------------------------------------
// Load: the two documents, and the seeds the run will really write
// ---------------------------------------------------------------------------

interface WorkspaceContext {
  readonly workspace: Workspace;
  readonly workspaceDir: string;
  /**
   * How a diagnostic names the workspace: its path, or a placeholder for an
   * in-memory one, which has no document to point at.
   */
  readonly workspaceLabel: string;
}

interface RunDocuments extends WorkspaceContext {
  /** The authoring document with every seed override merged in. */
  readonly authoredWorkflow: Workflow;
  readonly appliedSeedOverrideList: ReturnType<typeof summarizeAppliedSeedOverrides>;
}

async function loadRunDocuments(
  workspaceSource: WorkspaceSource,
  absoluteWorkflowPath: string,
  extraSeedOverrideLayerList: readonly SeedOverrideLayer[],
): Promise<Result<RunDocuments, BootstrapFailure>> {
  const contextResult = await loadWorkspaceContext(workspaceSource);
  if (contextResult.isErr()) {
    return err(contextResult.error);
  }
  const context = contextResult.value;

  const workflowResult = await loadAuthoredWorkflow(absoluteWorkflowPath);
  if (workflowResult.isErr()) {
    return err(workflowResult.error);
  }

  return mergeSeedOverrides(
    context,
    absoluteWorkflowPath,
    workflowResult.value,
    extraSeedOverrideLayerList,
  ).map((merged) => ({ ...context, ...merged }));
}

async function loadWorkspaceContext(
  workspaceSource: WorkspaceSource,
): Promise<Result<WorkspaceContext, BootstrapFailure>> {
  let context: WorkspaceContext;
  if (typeof workspaceSource === 'string') {
    const workspaceResult = await loadAndValidateWorkspace(workspaceSource);
    if (workspaceResult.isErr()) {
      return bootstrapFailure(BOOTSTRAP_STAGE.WORKSPACE, workspaceResult.error);
    }
    context = {
      workspace: workspaceResult.value,
      workspaceDir: path.dirname(workspaceSource),
      workspaceLabel: workspaceSource,
    };
  } else {
    context = {
      workspace: workspaceSource.workspace,
      workspaceDir: workspaceSource.dir,
      workspaceLabel: `<in-memory workspace "${workspaceSource.workspace.name}">`,
    };
  }

  // The one cross-field check on `logs:` a schema cannot express. `workflow
  // verify` and `workspace verify` refuse the same document, so a run must not
  // silently resolve it away.
  const logRotationProblemList = collectLogRotationProblems({
    logs: context.workspace.logs,
    source: context.workspaceLabel,
  });
  if (logRotationProblemList.length > 0) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.WORKSPACE,
      `Log rotation validation failed for workspace "${context.workspaceLabel}":\n` +
        logRotationProblemList.map((problem) => `  - ${problem}`).join('\n'),
    );
  }
  return ok(context);
}

async function loadAuthoredWorkflow(
  absoluteWorkflowPath: string,
): Promise<Result<Workflow, BootstrapFailure>> {
  try {
    const loaded = await loadWorkflowFile(absoluteWorkflowPath, absoluteWorkflowPath);
    return loaded.mapErr((failure) => ({
      stage: BOOTSTRAP_STAGE.WORKFLOW,
      message:
        failure.kind === 'unparsable'
          ? failure.message
          : `Workflow validation failed for "${absoluteWorkflowPath}":\n${failure.message}`,
    }));
  } catch (e) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.WORKFLOW,
      `Failed to load or validate workflow at "${absoluteWorkflowPath}": ${getErrorMessage(e)}`,
    );
  }
}

/**
 * The workflow document with its seeds replaced — the only place that happens.
 *
 * Every later stage must read the merged document, not the authored one:
 * resolution expands its seeds into the writes `seedRun` performs, and
 * `validateSeedData` type-checks them. Merging any later would check a value
 * this run is not going to write, or write one nothing checked.
 *
 * The layer order is the precedence, lowest first: the workspace's own block,
 * then the caller's layers (`@rawbox/cli`'s `--seed`) — `CLI > workspace >
 * workflow`.
 *
 * Failures are `SEED_OVERRIDE` rather than `WORKSPACE` because the failing
 * layer may be the caller's, which has nothing to do with the workspace
 * document.
 */
function mergeSeedOverrides(
  { workspace, workspaceDir, workspaceLabel }: WorkspaceContext,
  absoluteWorkflowPath: string,
  authoredWorkflow: Workflow,
  extraSeedOverrideLayerList: readonly SeedOverrideLayer[],
): Result<Pick<RunDocuments, 'authoredWorkflow' | 'appliedSeedOverrideList'>, BootstrapFailure> {
  // A `seedOverrides:` block is keyed by workflow path. Unchecked, a misspelt
  // one would silently leave the workflow's own seed in place.
  const overridePathProblem = formatSeedOverridePathProblems({
    seedOverrides: workspace.seedOverrides,
    workflowPathList: workspace.workflowPathList,
    workspaceDir,
    source: workspaceLabel,
  });
  if (overridePathProblem !== undefined) {
    return bootstrapFailure(BOOTSTRAP_STAGE.SEED_OVERRIDE, overridePathProblem);
  }

  const workspaceLayer = seedOverrideLayerFor({
    seedOverrides: workspace.seedOverrides,
    workflowPath: absoluteWorkflowPath,
    workspaceDir,
    source: workspaceLabel,
  });
  const layerList = [
    ...(workspaceLayer === undefined ? [] : [workspaceLayer]),
    ...extraSeedOverrideLayerList,
  ];

  return applySeedOverrides({
    workflow: authoredWorkflow,
    workflowSource: absoluteWorkflowPath,
    layerList,
  })
    .map((mergedWorkflow) => ({
      authoredWorkflow: mergedWorkflow,
      appliedSeedOverrideList: summarizeAppliedSeedOverrides(layerList),
    }))
    .mapErr((message) => ({ stage: BOOTSTRAP_STAGE.SEED_OVERRIDE, message }));
}

// ---------------------------------------------------------------------------
// Resolve: plugins, lock, and the runtime model
// ---------------------------------------------------------------------------

interface RunPlan {
  readonly workflow: ResolvedWorkflow;
  readonly contractRegistryCache: ContractRegistryCache;
  readonly resolvedTargetFolder: string;
}

/**
 * Loads the declared plugins, checks them against `rawbox.lock`, and resolves
 * the authoring document into the runtime model. Touches no storage.
 */
async function resolveRunPlan(
  { workspace, workspaceDir, authoredWorkflow }: RunDocuments,
  producer: RunEventProducer,
): Promise<Result<RunPlan, BootstrapFailure>> {
  // Resolution bases per `(plugin, specifier)`, in order: that dependency's
  // own env — `<targetFolder>/envs/<hash>/` — then the workspace's target
  // folder, then the workspace directory (a `node_modules` next to
  // `workspace.yaml` or anywhere above it), then the process cwd. Node's own
  // resolution, relative to this module, remains the last resort.
  const resolvedTargetFolder = resolveTargetFolder(workspaceDir, workspace);
  const dependencies = collectWorkflowDependencies(authoredWorkflow);
  const contractRegistryCache = new ContractRegistryCache();
  const pluginLoad = await loadPluginDependencies(dependencies, contractRegistryCache, {
    resolveFromFor: (dep) =>
      dedupePathList([
        resolveDependencyEnvDir(resolvedTargetFolder, dep, workspaceDir),
        resolvedTargetFolder,
        workspaceDir,
        process.cwd(),
      ]),
    envDirFor: (dep) => resolveDependencyEnvDir(resolvedTargetFolder, dep, workspaceDir),
    bareSpecifierFallback: true,
  });

  for (const warning of pluginLoad.warnings) {
    producer.warn(warning.message, { plugin: warning.plugin, specifier: warning.specifier });
  }

  const lockCheck = (await readRawboxLock(workspaceDir)).andThen((lock) =>
    verifyRawboxLock(lock, pluginLoad.registryHashByDependency, dependencies),
  );
  if (lockCheck.isErr()) {
    return bootstrapFailure(BOOTSTRAP_STAGE.LOCK, lockCheck.error);
  }

  const resolveResult = resolveWorkflow(
    authoredWorkflow,
    contractRegistryCache,
    pluginLoad.registryHashByDependency,
  );
  if (resolveResult.isErr()) {
    // A resolution failure is very often a load failure one level down, so the
    // import errors are attached rather than left in a place nobody looks.
    return bootstrapFailure(
      BOOTSTRAP_STAGE.RESOLVE,
      `${resolveResult.error}${formatSkipped(pluginLoad.skipped)}`,
    );
  }
  const workflow = resolveResult.value;

  const seedValidation = validateSeedData(workflow, contractRegistryCache);
  if (seedValidation.isErr()) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.SEED_VALIDATION,
      `Seed Validation Failed: ${seedValidation.error.message}`,
    );
  }

  // A document may declare a strategy this build has no store for
  // (`workflow/store-support.ts`). Found at the first `put` instead, it would
  // leave a created environment and a partially seeded store behind.
  const unwiredProblemList = collectUnwiredStrategyProblems(authoredWorkflow);
  if (unwiredProblemList.length > 0) {
    return bootstrapFailure(BOOTSTRAP_STAGE.STORE, unwiredProblemList.join('\n'));
  }

  return ok({ workflow, contractRegistryCache, resolvedTargetFolder });
}

// ---------------------------------------------------------------------------
// Execute: seed or resume, then drive the machine
// ---------------------------------------------------------------------------

/** Everything the run needs once its store is open. */
interface OpenRun {
  readonly boxStore: OpenedWorkflowStore['boxStore'];
  readonly checkpoint: CheckpointTarget;
  readonly producer: RunEventProducer;
  readonly workflow: ResolvedWorkflow;
  readonly workspaceName: string;
}

/** Where the machine starts. */
interface RunStart {
  readonly initialStepIndex: number;
  readonly initialIterationByStepIndex: Record<string, number>;
  readonly initialPendingFifoInputs?: Readonly<Record<string, unknown>>;
}

async function executeWithStore(
  openRun: OpenRun,
  contractRegistryCache: ContractRegistryCache,
  { resume, signal }: { resume: boolean; signal: AbortSignal | undefined },
): Promise<Result<RunConclusion, string>> {
  const startResult = resume ? await resumeRun(openRun) : await seedRun(openRun);
  if (startResult.isErr()) {
    return failBootstrap(openRun.producer, startResult.error);
  }

  // An abort that arrived while the run was getting ready is honoured here, at
  // the boundary before any step: see {@link RunWorkflowOptions.signal}.
  if (signal?.aborted) {
    return concludeInterrupted(openRun.producer);
  }

  return driveMachine(openRun, startResult.value, contractRegistryCache, signal);
}

function checkpointLocationOf({
  checkpoint,
  producer,
  workflow,
  workspaceName,
}: OpenRun): BoxLocation {
  return checkpointLocationFor({
    runId: producer.runId,
    workflow: workflow.name,
    workspace: workspaceName,
    strategy: checkpoint.strategy,
  });
}

/** Continues from the run's own checkpoint. Writes nothing. */
async function resumeRun(openRun: OpenRun): Promise<Result<RunStart, BootstrapFailure>> {
  const { boxStore, checkpoint: target, producer, workflow } = openRun;

  const stored = await boxStore.get(checkpointLocationOf(openRun));
  if (stored.isErr()) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.RESUME,
      `Failed to load checkpoint for run "${producer.runId}": ${stored.error}`,
    );
  }

  const startResult = parseRunCheckpoint(stored.value)
    .mapErr((problem) => `Invalid checkpoint for run "${producer.runId}": ${problem}`)
    .andThen((checkpoint) =>
      resumeStartOf(checkpoint, producer.runId, workflow, target.workflowHash),
    );
  if (startResult.isErr()) {
    return bootstrapFailure(BOOTSTRAP_STAGE.RESUME, startResult.error);
  }

  producer.restoreIterationCounts(startResult.value.initialIterationByStepIndex);
  return ok(startResult.value);
}

/** Where `checkpoint` says run `runId` continues, or why it cannot. */
function resumeStartOf(
  checkpoint: RunCheckpoint,
  runId: string,
  workflow: ResolvedWorkflow,
  workflowHash: string,
): Result<RunStart, string> {
  if (checkpoint.runId !== runId) {
    return err(
      `The checkpoint stored for run "${runId}" belongs to run "${checkpoint.runId}".`,
    );
  }
  if (checkpoint.workflowHash !== undefined && checkpoint.workflowHash !== workflowHash) {
    return err(
      `Run "${runId}" cannot be resumed: the steps have changed since it was checkpointed, ` +
        `so its next step index no longer names the same step. Start a new run instead.`,
    );
  }
  if (checkpoint.status === 'completed') {
    return err(`Run "${runId}" has already completed and cannot be resumed.`);
  }
  if (checkpoint.nextStepIndex >= workflow.stepList.length) {
    return err(
      `Checkpoint for run "${runId}" references step index ${checkpoint.nextStepIndex}, which is out of bounds for workflow "${workflow.name}" (${workflow.stepList.length} steps).`,
    );
  }
  return ok({
    initialStepIndex: checkpoint.nextStepIndex,
    initialIterationByStepIndex: { ...checkpoint.iterationByStepIndex },
    ...(checkpoint.pendingFifoInputs !== undefined
      ? { initialPendingFifoInputs: { ...checkpoint.pendingFifoInputs } }
      : {}),
  });
}

/**
 * Starts a new run at step 0. The seeds and the initial checkpoint go in one
 * `transact()`, so no crash can leave one without the other.
 */
async function seedRun(openRun: OpenRun): Promise<Result<RunStart, BootstrapFailure>> {
  const { boxStore, checkpoint: target, producer, workflow, workspaceName } = openRun;

  const existing = await boxStore.get(checkpointLocationOf(openRun));
  if (existing.isOk()) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.SEED,
      `Run "${producer.runId}" already exists in workflow "${workflow.name}"; ` +
        `resume it, or start a new run with a different runId.`,
    );
  }
  if (existing.error !== descriptorFor(target.strategy).emptyReadMessage) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.SEED,
      `Failed to check existing checkpoint for run "${producer.runId}": ${existing.error}`,
    );
  }

  const seedList = workflow.seedData ?? [];
  const seedStartedAtMs = Date.now();
  const seedResult = await boxStore.transact({
    puts: [
      ...seedList.map((seed) => ({
        content: seed.value,
        location: {
          key: seed.key,
          workflow: workflow.name,
          workspace: workspaceName,
          strategy: seed.strategy,
        },
      })),
      buildCheckpointBox({
        runId: producer.runId,
        workflow: workflow.name,
        workspace: workspaceName,
        target,
        position: { status: 'pending', nextStepIndex: 0 },
        iterationByStepIndex: {},
      }),
    ],
  });
  if (seedResult.isErr()) {
    return bootstrapFailure(
      BOOTSTRAP_STAGE.SEED,
      `Database Seeding Failed: ${seedResult.error}`,
    );
  }

  if (seedList.length > 0) {
    producer.storageSeed(seedList, Date.now() - seedStartedAtMs);
  }
  return ok({ initialStepIndex: 0, initialIterationByStepIndex: {} });
}

/** Runs the machine from `start` to a conclusion. The caller owns the store. */
async function driveMachine(
  { boxStore, checkpoint, producer, workflow, workspaceName }: OpenRun,
  { initialStepIndex, initialIterationByStepIndex, initialPendingFifoInputs }: RunStart,
  contractRegistryCache: ContractRegistryCache,
  signal: AbortSignal | undefined,
): Promise<Result<RunConclusion, string>> {
  const run = new WorkflowRun(
    boxStore,
    contractRegistryCache,
    {
      checkpoint,
      signal,
      createStepHandlerContext: (stepSignal) => producer.createStepHandlerContext(stepSignal),
      // Derives `step.start`/`step.end` from the run's phase changes.
      onTransition: (snapshot) => producer.observe(snapshot),
    },
    {
      params: { runId: producer.runId, workflow, workspace: workspaceName },
      execution: {
        todoStep: {
          index: initialStepIndex,
          ...(initialPendingFifoInputs !== undefined
            ? { pendingFifoInputs: { ...initialPendingFifoInputs } }
            : {}),
        },
        doneStep: null,
        iterationByStepIndex: initialIterationByStepIndex,
      },
    },
  );

  // The abort seam (OBSERVABILITY.md, "Event kinds"). `stop` selects no new
  // step, abandons an in-flight handler's promise and concludes the run before
  // it returns, so even a permanently blocked handler cannot hold the run. The
  // producer is told first so the stop's own phase change abandons the step in
  // flight instead of fabricating an error `step.end` for it.
  let interruptRequested = false;
  const onAbort = (): void => {
    interruptRequested = true;
    producer.markInterrupted();
    run.stop();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    // Actors report failures as a `Result`, not a rejection, so a run that
    // failed still resolves: the context error is the only sign of it.
    const { error } = await run.start();
    if (interruptRequested) {
      return concludeInterrupted(producer);
    }
    if (error) {
      return failExecution(producer, error);
    }
    producer.end(OUTCOME.OK);
    return ok({ outcome: OUTCOME.OK });
  } catch (e) {
    return failExecution(producer, { message: getErrorMessage(e) });
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
