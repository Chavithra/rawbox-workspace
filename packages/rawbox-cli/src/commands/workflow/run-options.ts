import type { Argv } from 'yargs';
import { STEP_DETAIL_LIST, type StepDetail } from '@rawbox/runner';

import { OUTPUT_MODE_LIST, type OutputMode, type Verbosity } from '../../render/terminal-sink.js';

// ---------------------------------------------------------------------------
// The flags of `run` / `workflow run`, and the options they become
// ---------------------------------------------------------------------------

/** What a run is asked for beyond the workflow; an `undefined` field is a flag that was not given. */
export interface WorkflowRunOptions {
  /** Path to the workspace config file. Auto-discovered from `workflowPath` when omitted. */
  workspace?: string | undefined;
  /**
   * Run without a workspace document on disk (rawbox-runner README, "Implicit (workspace-less) workspaces"):
   * synthesizes an in-memory workspace named this value, scoped to just
   * this one workflow, instead of discovering one or requiring
   * `--workspace`. Never written to disk as `workspace.yaml`.
   *
   * State (the LMDB store under `<workflow dir>/.rawbox/data`) is keyed by
   * this name — two scratch runs sharing a name share state, two with
   * different names are isolated. Mutually exclusive with `workspace`.
   */
  workspaceName?: string | undefined;
  /**
   * Only meaningful alongside `workspaceName`: deletes that scratch
   * workspace's LMDB environment before running, so the run starts from
   * empty state rather than whatever a same-named run left behind.
   */
  fresh?: boolean | undefined;
  /**
   * Path to save the run's NDJSON event log. Defaults to
   * `<resolved target folder>/logs/<workflow name>/<run-id>.ndjson`.
   */
  logFile?: string | undefined;
  /**
   * Path to save execution/validation error logs. Defaults to
   * `<resolved target folder>/logs/<workflow name>/<run-id>.error.ndjson`.
   */
  errorLog?: string | undefined;
  /**
   * Controls auto-setup on run (rawbox-cli README, "Execute Workflow (`run` / `workflow run`)"):
   *
   * - `undefined` (default) — auto-setup runs only when a declared plugin
   *   does not resolve.
   * - `false` (`--no-setup`) — never auto-setup; a missing plugin then fails
   *   the run with its resolution error.
   * - `true` (`--setup`) — always reinstall, even when every plugin already
   *   resolves.
   */
  setup?: boolean | undefined;
  /**
   * Terminal rendering shape (OBSERVABILITY.md, "CLI surfaces"). Defaults to
   * `resolveDefaultOutputMode` — `pretty` on a TTY, `json` when piped.
   *
   * `ndjson` (and its older spelling `json`) is not a rendering: it puts the
   * raw run-event stream on fd 1, through the same writer the log files use.
   * The file sinks stay active alongside it — stdout is a fan-out, not a
   * redirect, and `runs show`/`workspace logs` still read the run's own file
   * afterwards.
   */
  output?: OutputMode | undefined;
  /**
   * Buffer the NDJSON sinks' writes instead of writing each line before
   * returning — `--log-async`, the CLI half of `logs.async:`
   * (`@rawbox/runner`'s `workspace/logs.ts`). `undefined` (default) defers to
   * the workspace document, then to the built-in `false`.
   *
   * Highest precedence, per `resolveLogsConfig`'s CLI > workspace.yaml >
   * built-in default: the flag beats a `logs.async:` in the document, in both
   * directions (`--log-async` and `--no-log-async`).
   */
  logAsync?: boolean | undefined;
  /**
   * How much of a `step.start` / `step.end` the run's **main** NDJSON log
   * keeps — `--log-steps`, the CLI half of `logs.steps:` (`@rawbox/runner`'s
   * `workspace/logs.ts`). `undefined` (default) defers to the workspace
   * document, then to the built-in `full`.
   *
   * Highest precedence, per `resolveLogsConfig`'s CLI > workspace.yaml >
   * built-in default, and the same three values the document accepts:
   * `full` keeps every field, `summary` drops `input`/`output`, `off` drops
   * the two kinds outright. The error log is unaffected by all three, and so
   * is what `-v`/`-vv` render — those read the producer's events, not the
   * file's lines.
   */
  logSteps?: StepDetail | undefined;
  /**
   * `-v` repeat count: `0` (default) prints the header/step/recap lines
   * only, `1` adds each step's input/output keys, `2` adds their full
   * values, `3` adds run/seed identity and registry hashes. Ignored outside
   * `pretty` output.
   */
  verbosity?: Verbosity | undefined;
  /**
   * Export this run as OpenTelemetry traces, logs and metrics
   * (rawbox-runner README, "Turning it on").
   *
   * - `undefined` (default) — active only when a standard OTLP endpoint env
   *   var (`OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`)
   *   is set, so a machine already configured for OTel needs no flag.
   * - `true` (`--otel`) — always export, defaulting to the OTLP spec's own
   *   `http://localhost:4318` when no endpoint is configured.
   * - `false` (`--no-otel`) — never export, even with the env vars set.
   *
   * See `isOtelActive` in `../../telemetry/otel.ts` for the rule and for
   * why the SDK is loaded lazily.
   */
  otel?: boolean | undefined;
  /**
   * Milliseconds between `run.heartbeat` events while a step is in flight
   * (OBSERVABILITY.md, "`run.heartbeat`"). `undefined` (default) uses
   * `runWorkflowInstance`'s own default, ~10s; `0` disables heartbeats
   * entirely.
   */
  heartbeatMs?: number | undefined;
  /**
   * Milliseconds the run waits for preflight to import every step's definition
   * module before giving up. `undefined`
   * (default) uses `runWorkflowInstance`'s own default, 30s; `0` disables the
   * bound entirely.
   *
   * Unlike `--heartbeat`, whose default only changes how *often* a live run
   * reports, this default can end a run: a plugin that blocks at import fails
   * after 30s instead of hanging with `run.start` as its last event forever.
   */
  preflightTimeoutMs?: number | undefined;
  /**
   * `--seed key=<json>`, repeatable: replaces the value of a seed the
   * workflow already declares, taking precedence over a workspace
   * `seedOverrides:` block for the same key — `CLI > workspace > workflow`
   * (`@rawbox/runner`'s `workspace/seed-overrides.ts` module doc). Every rule
   * that block obeys applies unchanged: only a key the workflow already
   * seeds, replaced whole, re-validated against the strategy the workflow
   * declares. See `../../utils/seed-flag.ts` for the JSON parsing and its
   * own diagnostic when a value is not valid JSON.
   *
   * Raw flag values, not yet parsed — parsing happens inside
   * `runWorkflowCommand` itself, where a malformed value can exit(1)
   * with a named diagnostic before any workspace or workflow I/O happens.
   */
  seed?: string[] | undefined;
  /**
   * Resume an existing run from its last committed checkpoint instead of
   * re-seeding and restarting at step 0 (`--resume <run-id>`).
   */
  resume?: string | undefined;
}

/**
 * What yargs hands the `run` handler. Written out rather than inferred so that
 * `index.ts` passing the builder's own argv is what checks the two agree.
 */
export interface RunArgv {
  readonly 'workflow-path': string;
  readonly workspace?: string | undefined;
  readonly 'workspace-name'?: string | undefined;
  readonly fresh?: boolean | undefined;
  readonly resume?: string | undefined;
  readonly 'log-file'?: string | undefined;
  readonly 'error-log'?: string | undefined;
  readonly setup?: boolean | undefined;
  readonly output?: OutputMode | undefined;
  readonly 'log-async'?: boolean | undefined;
  readonly 'log-steps'?: StepDetail | undefined;
  readonly verbose?: number | undefined;
  readonly otel?: boolean | undefined;
  readonly heartbeat?: number | undefined;
  readonly 'preflight-timeout'?: number | undefined;
  readonly seed?: string[] | undefined;
}

/** Declares every flag of `run` on `yargs`. */
export function addRunOptions(yargs: Argv) {
  return yargs
    .positional('workflow-path', {
      description: 'Path to the workflow configuration file',
      type: 'string',
      demandOption: true,
    })
    .option('workspace', {
      description: 'Path to the workspace context config file (auto-discovered from the workflow path when omitted)',
      type: 'string',
    })
    .option('workspace-name', {
      description:
        'Run without a workspace document on disk: synthesizes an in-memory workspace ' +
        'named <name>, scoped to just this one workflow — its ".rawbox/" lands next to the ' +
        'workflow file rather than anywhere a discovered workspace document would put it. ' +
        'State (the LMDB store) is keyed by this name: reruns with the same name share it, ' +
        'different names are isolated. Requires a value — there is no default; pass the ' +
        "workflow's own name if that is what you want. Mutually exclusive with --workspace.",
      type: 'string',
      requiresArg: true,
    })
    .option('fresh', {
      description:
        "Only valid with --workspace-name: deletes that scratch workspace's LMDB " +
        'environment before running, so the run starts from empty state instead of sharing ' +
        'whatever a previous run under the same name left behind.',
      type: 'boolean',
    })
    .conflicts('workspace', 'workspace-name')
    .implies('fresh', 'workspace-name')
    .option('resume', {
      description:
        'Resume an existing run from its last committed checkpoint without re-running ' +
        'seedData or restarting at step 0.',
      type: 'string',
      requiresArg: true,
    })
    .conflicts('fresh', 'resume')
    .option('log-file', {
      description:
        "Path to save the run's NDJSON event log — one typed event per line. Defaults to " +
        '<resolved target folder>/logs/<workflow name>/<run-id>.ndjson',
      type: 'string',
    })
    .option('error-log', {
      alias: 'e',
      description:
        'Path to save separate execution and validation error logs. Defaults to ' +
        '<resolved target folder>/logs/<workflow name>/<run-id>.error.ndjson',
      type: 'string',
    })
    // Defining `setup` as boolean gives yargs both `--setup` and `--no-setup`
    // for free; `argv.setup` is `true`, `false`, or `undefined` when neither
    // flag was passed — the tri-state {@link WorkflowRunOptions.setup} expects.
    .option('setup', {
      description:
        'Whether to auto-install this workflow\'s declared plugins before running. Default: ' +
        'only when one or more do not already resolve. --no-setup skips the install, so a ' +
        'missing plugin fails the run as it always has; --setup forces a reinstall even when ' +
        'everything already resolves.',
      type: 'boolean',
    })
    .option('output', {
      description:
        'Terminal rendering shape. "pretty" narrates the run (header, one line per step, a ' +
        'recap); "ndjson" streams the same NDJSON events the log file receives, one per stdout ' +
        'line, byte for byte, for piping into jq or into a systemd/Docker log stack — the log ' +
        'files are still written; "quiet" prints only the recap and error lines. "json" is ' +
        'accepted as the older spelling of "ndjson" and means exactly the same thing. Defaults ' +
        'to "pretty" on a TTY, "json" when the output is piped.',
      type: 'string',
      choices: OUTPUT_MODE_LIST,
    })
    // Boolean, so yargs gives `--no-log-async` for free and `argv['log-async']`
    // is the tri-state `resolveLogsConfig` expects as its override: `true`,
    // `false`, or `undefined` when neither flag was passed, which defers to
    // the workspace document.
    .option('log-async', {
      description:
        "Buffer the run's NDJSON log writes instead of writing each line before continuing. " +
        'Off by default, deliberately: a run killed mid-workflow is exactly the one whose last ' +
        'lines explain why, and event volume is one line per step rather than per byte of data, ' +
        'so the synchronous cost is not the bottleneck it would be in a request logger. Turn it ' +
        'on only having measured that it is. run.end is made durable in both modes. Overrides ' +
        'the workspace document\'s logs.async:; --no-log-async forces it back off.',
      type: 'boolean',
    })
    // A closed set of three rather than a boolean pair: `choices:` is what
    // makes `--log-steps sumary` a yargs error naming the three legal values
    // instead of a silently-ignored word, matching how the workspace
    // document's own schema refuses it.
    .option('log-steps', {
      description:
        "How much of each step event the run's main NDJSON log keeps. \"full\" (default) " +
        'writes every field; "summary" writes the step, its outcome, duration and error but ' +
        'omits the input/output records; "off" omits step.start and step.end entirely. Step ' +
        'payloads are the bulk of a looping workflow\'s log — they grow with the state the ' +
        'workflow accumulates — so this is the dial for a run whose log outgrows its disk. ' +
        'The error log is never affected: a failed step keeps its output and error there ' +
        'under all three values, but its input is written only by "full". -v/-vv on the ' +
        'terminal show both under any value. Overrides the workspace ' +
        "document's logs.steps:.",
      type: 'string',
      choices: STEP_DETAIL_LIST,
    })
    .option('verbose', {
      alias: 'v',
      description:
        'Repeatable, pretty output only: -v adds each step\'s input/output storage keys and ' +
        'short values, -vv adds the values in full (one oversized value truncated), -vvv adds ' +
        'run/seed identity, registry hashes and the storage key behind each step field.',
      type: 'count',
    })
    // Boolean, so yargs gives `--no-otel` for free and `argv.otel` is the
    // tri-state `isOtelActive` expects: `true`, `false`, or
    // `undefined` when neither flag was passed.
    .option('otel', {
      description:
        'Export this run as OpenTelemetry traces, logs and metrics over OTLP/HTTP, on top of ' +
        'the NDJSON log. Endpoints, headers and sampling come from the standard ' +
        'OTEL_EXPORTER_OTLP_* environment variables (default http://localhost:4318). Already ' +
        'the default when OTEL_EXPORTER_OTLP_ENDPOINT or OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ' +
        'is set; --no-otel opts back out. With the flag off, no OpenTelemetry SDK is loaded ' +
        'at all.',
      type: 'boolean',
    })
    .option('heartbeat', {
      description:
        'Milliseconds between run.heartbeat events while a step is in flight, so a step ' +
        'blocked for minutes is distinguishable from a hung process. Defaults to ~10000ms; ' +
        '--heartbeat 0 disables heartbeats entirely.',
      type: 'number',
    })
    .option('preflight-timeout', {
      description:
        'Milliseconds to wait for preflight to import every step definition before failing ' +
        'the run, so a plugin that blocks at import cannot hang it with no step, no ' +
        'heartbeat and no end event. Defaults to 30000ms; --preflight-timeout 0 disables ' +
        'the bound entirely.',
      type: 'number',
    })
    .option('seed', {
      description:
        'Replace the value of a seed the workflow already declares: --seed key=<json>, ' +
        'repeatable. Takes precedence over a workspace seedOverrides: block for the same ' +
        'key (CLI > workspace > workflow); every other rule that block obeys still applies ' +
        '— only a key the workflow already seeds, replaced whole, re-validated against the ' +
        "workflow's own declared strategy. The value must be JSON, not a bare word: " +
        '--seed sleep_ms=500, --seed name=\'"Ada"\', not --seed name=Ada, which is refused ' +
        'rather than silently stored as the string "Ada". ' +
        'NOT a channel for secrets — the value lands in this shell\'s history like any other ' +
        'argument. A backend connection string that needs one already has a channel: ' +
        'backends: entries interpolate ${ENV_VAR} references from the environment.',
      type: 'array',
      string: true,
    });
}

/** Indexed by how often `-v` was given; more than `-vvv` is `-vvv`. */
const VERBOSITY_BY_COUNT: readonly Verbosity[] = [0, 1, 2, 3];

/**
 * The options a command line asks for. An empty string counts as a flag that
 * was not given: no path, name or run id is empty.
 */
export function runOptionsFromArgv(argv: RunArgv): WorkflowRunOptions {
  return {
    workspace: argv.workspace || undefined,
    workspaceName: argv['workspace-name'] || undefined,
    fresh: argv.fresh,
    logFile: argv['log-file'] || undefined,
    errorLog: argv['error-log'] || undefined,
    setup: argv.setup,
    output: argv.output || undefined,
    logAsync: argv['log-async'],
    logSteps: argv['log-steps'],
    verbosity: VERBOSITY_BY_COUNT[Math.min(argv.verbose ?? 0, VERBOSITY_BY_COUNT.length - 1)],
    otel: argv.otel,
    heartbeatMs: argv.heartbeat,
    preflightTimeoutMs: argv['preflight-timeout'],
    seed: argv.seed,
    resume: argv.resume || undefined,
  };
}
