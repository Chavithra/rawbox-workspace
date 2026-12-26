/**
 * The NDJSON sinks — one `JSON.stringify`d event per line.
 *
 * This module is what puts the run-event stream on disk: the CLI names the
 * default files `.rawbox/logs/<workflow name>/<run-id>.ndjson`, and an embedder
 * that calls `runWorkflowInstance` with its own log paths gets files at the
 * paths it chose (OBSERVABILITY.md, "The run-event stream"). It is one sink among several —
 * the terminal renderer and the OTel bridge consume the same stream
 * — one producer, N sinks. The file sink is always registered **first**, so
 * caller-supplied sinks add observers rather than replacing the files. The
 * *format* below is the normative one; only who chooses the paths varies by
 * caller.
 *
 * Two files, one schema. The error log is a **filtered view** of the main log,
 * never a third format: it receives every event whose `outcome` is `"error"`
 * plus every `bootstrap.error`. A tool that reads the main log can read the
 * error log with the same parser.
 *
 * The main log has one dial on *how much* of a step event it keeps —
 * `logs.steps:` / {@link STEP_DETAIL} — and the error log has none, by design.
 * See the "`logs.steps`" section below.
 *
 * {@link createNdjsonStdoutSink} writes that same stream to a file descriptor
 * instead of a file — fd 1 for `@rawbox/cli`'s `--output ndjson`, so a run
 * under systemd or Docker hands its log stack the event stream directly. Same
 * writer, same bytes, no second format.
 *
 * Each destination is a {@link LineWriter} (`line-writer.ts`), which owns how a
 * line reaches the disk, how a file rotates into segments and how the
 * `log.rotate` marker gets into them. This module owns which events a
 * destination receives, and in what shape.
 */

import { encodeJson } from '../utils/json.js';
import {
  LOG_ROTATE_DEFAULT_MAX_BYTES,
  LOG_ROTATE_DEFAULT_MAX_FILES,
  type ResolvedLogRotate,
} from '../workspace/logs.js';
import { RUN_EVENT, OUTCOME, type RunEvent } from './event-types.js';
import { LineWriter, type SegmentRotationInfo } from './line-writer.js';
import type { RunEventSink } from './sink.js';

/**
 * True when an event belongs in the error log.
 *
 * Deliberately structural — `outcome: "error"` or the bootstrap kind — rather
 * than a list of kinds, so a future kind carrying an outcome is filtered
 * correctly the day it is added.
 *
 * **Not** a `severity` threshold, though OBSERVABILITY.md, "`severity`" makes
 * that look equivalent. It is not: a `log` event whose handler chose
 * `level: "error"` carries `severity: "error"` (`event-types.ts`,
 * {@link LogEvent}) while carrying no `outcome` at all, so a threshold would
 * pull workflow-authored log lines into a file documented above as "every event
 * whose `outcome` is `"error"` plus every `bootstrap.error`" — a *run* failure
 * record. §1.3 says as much in its own first line: severity "classifies an
 * event for alerting; it is not the log level a handler chose". The two
 * predicates disagree on exactly that kind, and `tests/ndjson-sink.test.ts`
 * pins the disagreement so nobody later "simplifies" this into the threshold.
 */
function isFailureEvent(event: RunEvent): boolean {
  if (event.event === RUN_EVENT.BOOTSTRAP_ERROR) {
    return true;
  }
  return 'outcome' in event && event.outcome === OUTCOME.ERROR;
}

/**
 * One writer plus the two decisions about what reaches it: *which* events, and
 * in *what shape*.
 */
interface WriterRoute {
  readonly writer: LineWriter;
  readonly accepts: (event: RunEvent) => boolean;
  /**
   * The event this route writes, when that is not the event the producer
   * emitted — {@link STEP_DETAIL.SUMMARY}'s stripped `step.start`/`step.end`
   * is the only one today. Absent means "the event itself", which is every
   * other route and the default policy, and is what keeps the ordinary
   * fan-out at one `JSON.stringify` for the whole sink.
   *
   * Function *identity* is load-bearing: {@link createNdjsonSink} groups
   * routes by this reference so that routes sharing a policy encode once
   * between them. A transform must therefore be a module-level function, not
   * a closure built per route — see {@link mainRouteStepPolicy}, which hands
   * back the one shared {@link withoutStepPayload} rather than wrapping it.
   */
  readonly transform?: (event: RunEvent) => RunEvent;
}

/** Every event. */
const ACCEPT_ALL = (): boolean => true;

// ---------------------------------------------------------------------------
// `logs.steps:` — how much of a step event the MAIN log keeps
//
// `step.start` and `step.end` are the two kinds that carry a workflow's
// *state*: `input` is the record the machine read out of storage, `output` is
// what the handler returned, and both grow with whatever the workflow
// accumulates. In a measured workspace of four looping workflows they were
// **91% of all log bytes** — 9.66 GB of 10.6 GB a day — with one step's
// payload growing from ~1 KB to ~120 KB as an accumulating map filled its
// retention window, written ~9 times a second. Nothing in the format could
// reduce that: the main route is `ACCEPT_ALL`, there is no level threshold,
// and neither kind carries a `level` a threshold could read (only `log`
// does, see {@link isFailureEvent}).
//
// This is that dial, and it sits **on the sink route rather than at the
// producer** deliberately. The producer's event is the one *every* sink sees:
// the terminal renderer's `-v`/`-vv` prints `input`/`output` out of it, the
// OTel bridge maps it onto span attributes, and the error route below writes
// it whole. Trimming at the producer would take the payload away from all of
// them at once — a rendering flag and a tracing backend degraded to save
// bytes in a file neither one writes. Trimming here takes it away from
// exactly the file that is 91% of the bytes, and from nothing else.
//
// Three consequences, and none of them is a corner to be tidied away later:
//
// - **The error log is never affected.** Its route carries no transform and
//   keeps `isFailureEvent` unchanged under every value, so a failed
//   `step.end` still has its `output` and `error` in `<run-id>.error.ndjson`
//   even under `off`. Its `input` is on `step.start`, which is not a failure
//   and never reaches that log: only `full` keeps it on disk.
// - **Only `step.start` and `step.end`.** `step.progress`, `log`,
//   `run.start`, `run.end`, `storage.seed`, `seed.override.applied`,
//   `run.heartbeat` and `bootstrap.error` are untouched by every value. This
//   bounds the size of step payloads; it is not a way to thin the stream.
// - **`log.rotate` is never filtered.** That follows from the point above,
//   but it is worth stating on its own: it must be the first line of every
//   new segment, in every sink (OBSERVABILITY.md, "Event kinds";
//   `line-writer.ts`, "The `log.rotate` marker"), and a reader that finds a
//   segment beginning with anything else concludes the file is damaged.
// ---------------------------------------------------------------------------

/**
 * `logs.steps:` — how much of a `step.start` / `step.end` reaches the main
 * log. See the section above for why the policy exists and where it applies.
 */
export const STEP_DETAIL = {
  /**
   * Every field, exactly as the producer emitted it — the default, and
   * byte-for-byte what this sink wrote before the option existed.
   */
  FULL: 'full',
  /**
   * The step event minus `input` and `output`. Everything else is kept —
   * `step`, `outcome`, `duration_ms`, `timed_out`/`timeout_ms`, `error`,
   * `severity` and the whole envelope — so the run's shape, timings and
   * failures are all still on disk; only the values the step moved are gone.
   */
  SUMMARY: 'summary',
  /**
   * No `step.start` / `step.end` in the main log at all. The run's start, end,
   * logs, progress, heartbeats, seeding and rotation markers remain, as does
   * every failed step in the error log.
   */
  OFF: 'off',
} as const;

/** The `logs.steps:` policy — see {@link STEP_DETAIL}. */
export type StepDetail = (typeof STEP_DETAIL)[keyof typeof STEP_DETAIL];

/**
 * Every value the policy accepts, in the order `--help` should list them, for
 * a yargs `choices:` — the same job `OUTPUT_MODE_LIST` does for `--output`.
 */
export const STEP_DETAIL_LIST: readonly StepDetail[] = [
  STEP_DETAIL.FULL,
  STEP_DETAIL.SUMMARY,
  STEP_DETAIL.OFF,
];

/**
 * True for the two kinds {@link STEP_DETAIL} governs, and **only** those.
 *
 * Written once and used by both the `off` predicate and (in spirit) the
 * `summary` transform, so "which kinds does this policy touch?" has a single
 * answer in the code as well as in the documentation.
 */
function isStepDetailEvent(event: RunEvent): boolean {
  return event.event === RUN_EVENT.STEP_START || event.event === RUN_EVENT.STEP_END;
}

/** {@link STEP_DETAIL.OFF}: every event except the two the policy governs. */
const ACCEPT_EXCEPT_STEPS = (event: RunEvent): boolean => !isStepDetailEvent(event);

/**
 * {@link STEP_DETAIL.SUMMARY}'s transform: the same step event, minus the one
 * field that carries the payload.
 *
 * A rest-destructure rather than a rebuilt object literal, and that is about
 * bytes rather than brevity: the envelope's field order is documented as
 * load-bearing (`event-types.ts` — "so a line is recognisable before it is
 * parsed"), and object rest preserves the insertion order of everything it
 * keeps. What a reader gets is therefore the line it would have got had the
 * payload simply never been set, not a reordered near-copy of it.
 *
 * `input` and `output` are already `Type.Optional` on their schemas
 * (`event-types.ts`), so what comes out still validates as a
 * `StepStartEvent`/`StepEndEvent`: this omits an optional field, it does not
 * invent a shape (OBSERVABILITY.md, "Compatibility" — the format is additive
 * only). The two kinds are destructured separately because they are separate
 * schemas: `input` exists on one, `output` on the other, and a union-wide
 * destructure of both would not type-check against either.
 *
 * Every other kind is returned unchanged, by identity — the transform is
 * installed on a whole route, not on a per-event basis, so it sees the entire
 * stream and has to be a no-op for the rest of it.
 */
function withoutStepPayload(event: RunEvent): RunEvent {
  if (event.event === RUN_EVENT.STEP_START) {
    const { input: _input, ...rest } = event;
    return rest;
  }
  if (event.event === RUN_EVENT.STEP_END) {
    const { output: _output, ...rest } = event;
    return rest;
  }
  return event;
}

/**
 * What one {@link StepDetail} value puts on the **main** route.
 *
 * One function called by both sinks rather than the same three-way branch
 * written twice: this module's header promises that
 * {@link createNdjsonStdoutSink} is "the same stream, same writer, same
 * bytes" as the file, and a policy applied in two places is a policy that
 * eventually diverges in one of them.
 *
 * Note what is *not* here: nothing hands the error route anything. It keeps
 * `isFailureEvent` and no transform under all three values, which is the
 * invariant the section above spends its third paragraph on.
 */
function mainRouteStepPolicy(steps: StepDetail): Pick<WriterRoute, 'accepts' | 'transform'> {
  switch (steps) {
    case STEP_DETAIL.OFF:
      return { accepts: ACCEPT_EXCEPT_STEPS };
    case STEP_DETAIL.SUMMARY:
      // The shared module-level function, never a wrapper closure — see
      // {@link WriterRoute.transform} for why its identity matters.
      return { accepts: ACCEPT_ALL, transform: withoutStepPayload };
    // `full`, and anything a JavaScript caller passes that is none of the
    // three. Defaulting to everything is deliberate: an unrecognised value must not quietly delete a run's step records. The
    // schema (`workspace/logs.ts`) is what refuses a bad value in a document;
    // this is what refuses to *act* on one that reached the sink anyway.
    default:
      return { accepts: ACCEPT_ALL };
  }
}

/** Routes that write the same shape, and therefore share one encoded line. */
interface RouteGroup {
  readonly transform: WriterRoute['transform'];
  readonly routeList: readonly WriterRoute[];
}

/**
 * Groups routes by transform **identity**, preserving order within a group.
 *
 * Done once, at sink construction, so {@link createNdjsonSink}'s hot path
 * pays nothing per event for a grouping that can never change: the route list
 * is fixed for a sink's whole life. With no transform anywhere — the default
 * policy, and every sink that existed before `logs.steps` — this returns a
 * single group holding every route, which is exactly the one-encode fan-out
 * that came before it.
 */
function groupRoutesByTransform(routeList: readonly WriterRoute[]): readonly RouteGroup[] {
  const groupList: { transform: WriterRoute['transform']; routeList: WriterRoute[] }[] = [];
  for (const route of routeList) {
    const group = groupList.find((candidate) => candidate.transform === route.transform);
    if (group === undefined) {
      groupList.push({ transform: route.transform, routeList: [route] });
      continue;
    }
    group.routeList.push(route);
  }
  return groupList;
}

/**
 * One event as one NDJSON line, or `undefined` when it cannot be encoded.
 *
 * A step's `output`/`error` record is whatever a plugin returned, so encoding
 * it can throw (a circular structure, a BigInt). Dropping the one line is the
 * only safe answer: a half-written line would break every reader of the file,
 * not just that line.
 *
 * Taking pino's *destination* changes nothing here on purpose. Pino's logger
 * would encode a circular structure rather than drop it (that is
 * `safe-stable-stringify`'s job), but a destination takes a string — the
 * encoding stays this module's, and it has to: `safe-stable-stringify`
 * **sorts object keys**, which would reorder every envelope on every line. The
 * envelope's field order is documented as load-bearing ("so a line is
 * recognisable before it is parsed", `event-types.ts`), so adopting it to
 * rescue the rare circular payload would change the bytes of every ordinary
 * one. Dropping the line stays the answer.
 */
function encodeLine(event: RunEvent): string | undefined {
  const encoded = encodeJson(event);
  if (encoded.isErr()) {
    console.error(`[rawbox] dropped an unencodable "${event.event}" event: ${encoded.error}`);
    return undefined;
  }
  return `${encoded.value}\n`;
}

/**
 * Writes `event` to every route of `group` that wants it, encoding it once
 * between them.
 *
 * The encode is **lazy — after `accepts`** — and that is the entire point of
 * {@link STEP_DETAIL.OFF}: a 120 KB `output` that no route is going to write
 * must not be stringified in order to be thrown away. An unencodable event
 * nobody wanted is consequently not reported on `console.error`.
 *
 * An event this group cannot encode is dropped for this group alone: a circular
 * structure inside `input` sinks the full line while another group's `summary`
 * line encodes perfectly.
 */
function writeToGroup({ transform, routeList }: RouteGroup, event: RunEvent): void {
  const wantingList = routeList.filter(
    (route) => route.writer.isUsable() && route.accepts(event),
  );
  if (wantingList.length === 0) {
    return;
  }
  const line = encodeLine(transform === undefined ? event : transform(event));
  if (line === undefined) {
    return;
  }
  for (const { writer } of wantingList) {
    writer.write(line);
  }
}

/**
 * The sink shared by {@link createNdjsonFileSink} and
 * {@link createNdjsonStdoutSink}: encode once *per distinct shape*, fan out to
 * every route that wants the line.
 */
function createNdjsonSink(routeList: readonly WriterRoute[]): RunEventSink {
  const groupList = groupRoutesByTransform(routeList);

  return {
    emit(event: RunEvent): void {
      for (const group of groupList) {
        writeToGroup(group, event);
      }

      // `run.end` is the one event whose absence changes how a run is read: a
      // stream ending without one means "the process died", not "the run
      // failed" (`event-types.ts`, {@link RunEndEvent}). So it is made durable
      // the moment it is written, in both modes and regardless of what the
      // caller does next — once per run, not once per event, so a buffered
      // destination still buys what it was turned on for.
      //
      // In synchronous mode this is a no-op that cannot fail: every line is
      // already on disk. In buffered mode it is SonicBoom's `flushSync` — the
      // same primitive `pino.final` uses for crash safety — and it carries
      // that primitive's one caveat: if an asynchronous write happens to be in
      // flight at this instant, the buffer is written *past* it rather than
      // after it. That window is what `logs.async` trades away and says so
      // (`workspace/logs.ts`); `flush()` below is the ordered drain, and the
      // producer awaits it immediately after this event, so the window closes
      // as soon as the run concludes. Losing `run.end` outright would be
      // strictly worse than either.
      if (event.event === RUN_EVENT.RUN_END) {
        for (const route of routeList) {
          route.writer.flushSync();
        }
      }
    },

    // Implemented in both modes, not only the buffered one. Sync mode has
    // nothing buffered to drain, but it holds an open file descriptor. The producer awaits these once, in this order, after the run's
    // last event (`sink.ts`).
    async flush(): Promise<void> {
      for (const route of routeList) {
        await route.writer.flush();
      }
    },

    async close(): Promise<void> {
      for (const route of routeList) {
        await route.writer.close();
      }
    },
  };
}

/** Options shared by the NDJSON sinks. */
export interface NdjsonSinkOptions {
  /**
   * Buffer writes instead of writing each line before returning —
   * `logs.async` / `--log-async`, resolved by `resolveLogsConfig`
   * (`workspace/logs.ts`). Defaults to `false`, which is the safe value on
   * purpose: the failure modes are not symmetric, and a run killed
   * mid-workflow is exactly the run whose last lines explain why.
   *
   * With `true`, `flush()`/`close()` are what make the tail of the stream
   * durable — and every `process.exit()` on a run path must therefore come
   * after them. `run.end` itself is flushed synchronously either way; see
   * {@link createNdjsonSink}.
   */
  async?: boolean;
  /**
   * When one segment of a run's log ends and how many segments survive —
   * `logs.rotate:` in the workspace document, resolved by `resolveLogsConfig`
   * (`workspace/logs.ts`).
   *
   * **Omitting it rotates**, at {@link LOG_ROTATE_DEFAULT_MAX_BYTES} *
   * {@link LOG_ROTATE_DEFAULT_MAX_FILES} — 1 GiB per run. There is no way to
   * turn rotation off here and that is deliberate (see
   * {@link LOG_ROTATE_DEFAULT_MAX_BYTES}); a caller wanting more history raises
   * `maxFiles`.
   *
   * The pair is taken as given. `LogRotate`'s schema is what refuses a
   * `maxBytes` below {@link LOG_ROTATE_MAX_BYTES_MIN} or a `maxFiles` below 1
   * in an authored document, and re-clamping here would only hide a bad
   * embedder value behind a silently different one — the exact behaviour
   * `logs:` exists to end. A test may therefore ask for a 200-byte segment and
   * get one.
   *
   * Ignored by {@link createNdjsonStdoutSink}: a descriptor is not this
   * module's file to roll.
   */
  rotate?: ResolvedLogRotate;
  /**
   * Called once per roll of the **main** log — never the error log's own,
   * independent rolls — so the caller can turn it into a `log.rotate` event
   * and emit it through the producer. See `line-writer.ts`, "The
   * `log.rotate` marker", and `producer.ts`'s `logRotate`.
   *
   * Ignored by {@link createNdjsonStdoutSink}, for the reason {@link rotate}
   * is: a descriptor never rolls.
   */
  onSegmentRotate?: (info: SegmentRotationInfo) => void;
  /**
   * How much of a `step.start` / `step.end` reaches the **main** log —
   * `logs.steps:` in the workspace document, `--log-steps` on the CLI, both
   * resolved by `resolveLogsConfig` (`workspace/logs.ts`). Defaults to
   * {@link STEP_DETAIL.FULL}: every field, the bytes this sink has always
   * written.
   *
   * The main route only. The error log keeps full fidelity under every value
   * — see this module's "`logs.steps`" section for why that is settled rather
   * than configurable.
   *
   * **Honoured by {@link createNdjsonStdoutSink} too**, unlike {@link rotate}
   * and {@link onSegmentRotate}. Those two are ignored there because a
   * descriptor has no size to bound and no successor to open; this one is
   * about the *content* of the stream, and stdout is documented as
   * byte-for-byte the main log's own lines. A stdout stream still carrying
   * payloads the file had dropped would be the second format this module
   * exists not to have.
   */
  steps?: StepDetail;
}

/** {@link NdjsonSinkOptions.rotate}'s default — rotation is on unless overridden. */
const DEFAULT_ROTATE: ResolvedLogRotate = {
  maxBytes: LOG_ROTATE_DEFAULT_MAX_BYTES,
  maxFiles: LOG_ROTATE_DEFAULT_MAX_FILES,
};

/**
 * Builds a sink that appends events to `logFilePath`, mirroring failures into
 * `errorLogFilePath`.
 *
 * Writes are **synchronous by default**: a run's log has to survive the process
 * being killed mid-workflow, which is precisely when a buffered writer loses the
 * lines that explain why. Volumes are one line per step, not per byte of data,
 * so the cost is not the bottleneck it would be in a request logger.
 * `options.async` trades that for throughput, for a caller who has measured it.
 *
 * Both files **rotate into segments** (see `line-writer.ts`): `logFilePath`
 * and `errorLogFilePath` name segment 0 of their respective sequences and keep
 * that name for the life of the run, which is what lets the run registry record
 * them once. Each file rotates on its own bytes.
 *
 * Everything here is **best-effort**: both directories are created up front, and
 * a failure at any point disables that file rather than failing the run. Losing
 * a log line must never change a run's outcome, and a read-only log directory
 * must never mask the real error the run was about to report. Retiring an old
 * segment is best-effort in the same sense: a failed unlink is reported once and
 * leaves the file on disk.
 *
 * `options.onSegmentRotate` is wired to the main log's writer only — see that
 * option's own doc for why the error log's rolls stay silent.
 *
 * @param logFilePath - Absolute path of the full event log.
 * @param errorLogFilePath - Absolute path of the filtered failure log.
 * @param options - See {@link NdjsonSinkOptions}.
 */
export function createNdjsonFileSink(
  logFilePath: string,
  errorLogFilePath: string,
  options?: NdjsonSinkOptions,
): RunEventSink {
  const sync = !(options?.async ?? false);
  const rotate = options?.rotate ?? DEFAULT_ROTATE;
  // Two independent rotations of one bound, not one shared counter: the error
  // log is a filtered view, so it fills at its own rate, and a run that fails
  // once must not have its main log rolled by that one line — nor be denied a
  // roll because the other file has not had one.
  return createNdjsonSink([
    {
      writer: new LineWriter(
        { kind: 'file', filePath: logFilePath, rotate },
        { sync, onRotate: options?.onSegmentRotate },
      ),
      // The one route `logs.steps` governs — see {@link NdjsonSinkOptions.steps}
      // and this module's "`logs.steps`" section. Under the default `full`
      // this is `accepts: ACCEPT_ALL` and no transform, i.e. exactly the route
      // that stood here before the option existed.
      ...mainRouteStepPolicy(options?.steps ?? STEP_DETAIL.FULL),
    },
    {
      writer: new LineWriter({ kind: 'file', filePath: errorLogFilePath, rotate }, { sync }),
      // Untouched by `logs.steps`, under every one of its values, and with no
      // transform: a failed `step.end` keeps its `output` and `error` here
      // even when the main log has stopped carrying it. Losing successful
      // step records is the trade; losing the failing step's diagnostics is
      // not. Nothing about this route may be made to depend on `options.steps`.
      accepts: isFailureEvent,
    },
  ]);
}

/**
 * Builds a sink that writes the same NDJSON stream to a file descriptor —
 * fd 1 by default, which is `@rawbox/cli`'s `--output ndjson`.
 *
 * Byte-for-byte the main log file's lines, through the same writer, so a run
 * under systemd or Docker can hand its own log stack the stream without a
 * second format to learn or a file to tail. The file sinks stay registered
 * alongside it: stdout is a *fan-out*, not a replacement, and a run's own log
 * is what `runs show`/`workspace logs` read afterwards.
 *
 * Using the writer rather than `process.stdout.write` is the point. Node's
 * `process.stdout` is asynchronous when fd 1 is a **pipe** — the exact case
 * this mode exists for — so a `process.exit()` can drop the tail of the stream
 * on the floor. A synchronous destination cannot.
 *
 * The descriptor is never closed by this sink; only flushed. Whatever the
 * process prints after the run still needs fd 1.
 *
 * @param options - See {@link NdjsonSinkOptions}.
 * @param fd - The descriptor to write to. Defaults to `1` (stdout).
 */
export function createNdjsonStdoutSink(
  options?: NdjsonSinkOptions,
  fd = 1,
): RunEventSink {
  const sync = !(options?.async ?? false);
  return createNdjsonSink([
    {
      writer: new LineWriter({ kind: 'descriptor', fd, label: `<fd ${fd}>` }, { sync }),
      // The same policy the main *file* route gets, from the same function:
      // this sink's whole contract is that it is the main log's lines on a
      // descriptor, so a `logs.steps` value the file honours and this one
      // ignored would make "same bytes" false the first time anyone set it.
      ...mainRouteStepPolicy(options?.steps ?? STEP_DETAIL.FULL),
    },
  ]);
}
