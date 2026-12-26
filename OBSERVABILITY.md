# Rawbox Observability

**Normative.** If this doc and the code disagree, the code wins and one of them is a bug.

Workflows run as persistent, looping, multi-process state machines sharing storage.
Built-in observability lets you see what happened, prove a loop is healthy, trace why a
step got its value, and inspect live queues safely — with zero setup locally.

Three surfaces answer three questions:

- **Run-event stream (§2):** What happened during a run.
- **Run registry (§3):** What ran, what is alive, and what crashed.
- **Store observation (§4):** What state the system holds right now.

---

## 1. Observability at every step

Mapped to the five stages of the CNCF TAG Observability lifecycle — what each stage solves
and what each feature gives you.

### 1.1. Observability Signals

*Capture structured facts automatically — no ad-hoc print statements or guesswork.*

- **Typed NDJSON event stream ([§2](#2-the-run-event-stream)):** Records every lifecycle,
  step input/output, heartbeat, progress, and error event automatically so every run has a
  complete timeline.
- **OpenTelemetry traces and metrics
  ([`@rawbox/runner` §6](packages/rawbox-runner/README.md#6-opentelemetry)):** Turns the
  same stream into per-run traces, step spans, and duration/count metrics without manual
  instrumentation.
- **Read-only state snapshots ([§4](#4-store-observation)):** Peeks at live KV cells and
  FIFO queues (`store list`/`get`/`watch`) without dequeuing items or blocking writers.
- **Static and runtime TypeBox checks
  ([`workflow verify`](packages/rawbox-cli/README.md#b-workflow-verification-workflow-verify)
  / [`@rawbox/plugin`](packages/rawbox-plugin/README.md#1-goal)):** Catches bad bindings
  before step 0 and schema mismatches at the offending step before corrupt data spreads.

### 1.2. Correlating Observability Signals

*Link every log, error, span, and key back to the exact step execution that caused it.*

- **Uniform envelope (`ts`, `run_id`, `workspace`, `workflow`, [§2.1](#21-envelope)):**
  Keeps concurrent workflows separate when merging logs (`workspace logs`) or querying a
  central backend.
- **Per-execution step identity (`index`, `label`, `plugin`, `operation`, `registry_hash`,
  `iteration`, [§2.2](#22-event-kinds)):** Pinpoints the exact loop pass and plugin
  contract version when a repeated step fails.
- **`run.plan` repeated on rotation ([§2.2](#22-event-kinds)):** Re-logs step-to-key
  bindings on every new segment so rotated logs still map steps to storage keys.
- **OTel log-to-span correlation
  ([`@rawbox/runner` §6.2](packages/rawbox-runner/README.md#62-the-mapping)):** Attaches
  logs, heartbeats, and progress to the active step span so failing spans show their exact
  context.

### 1.3. Collection

*Get signals out reliably — zero setup locally, one flag in production.*

- **One stream, three sinks ([§2](#2-the-run-event-stream), [§5](#5-cli-surfaces)):** Fans
  one event stream to disk, terminal (`pretty`/`ndjson`/`quiet`), and OTel so live output
  always matches saved logs.
- **Synchronous writes by default ([§2](#2-the-run-event-stream)):** Flushes each event to
  disk before continuing (`--log-async` is opt-in), keeping failure evidence even after a
  `SIGKILL` or OOM crash.
- **Zero-cost OTLP/HTTP bridge
  ([`@rawbox/runner` §6.1](packages/rawbox-runner/README.md#61-turning-it-on)):** Stays
  unloaded until `--otel` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set — export anywhere with
  no workflow changes.

### 1.4. Storage

*Keep history bounded, crash-aware, and fast to query over days or weeks.*

- **Log rotation with `log.rotate` markers ([§2.6](#26-logrotate)):** Caps disk use per
  run (`logs.rotate`) and records `deleted_segment` when old segments are dropped so gaps
  are never silent.
- **Liveness-safe retention (`runs prune`, [§3.2](#32-retention)):** Bounds kept runs and
  bytes (`olderThanDays`, `keep`, `maxBytes`) while never deleting live runs or the last
  surviving run.
- **Out-of-store run registry ([§3](#3-the-run-registry)):** Tracks status, log paths,
  `pid`, and `pid_started_at` in small JSON files so liveness and crash checks are instant
  and immune to PID reuse.

### 1.5. Alerting and Analysis

*Turn raw events into quiet alerts, stall detection, and fast root-cause answers.*

- **Alarm-only `severity` tags ([§2.3](#23-severity)):** Marks only real errors and
  warnings (including deleted segments), never heartbeats or routine rolls, so alerts do
  not cry wolf.
- **Freshness health verdicts (`workspace health`, [§6](#6-workflow-health)):** Checks
  latest run status plus recent committed writes on `maxAgeMs` keys (`healthy` /
  `unhealthy` / `unknown`) to catch alive-but-stalled loops.
- **Causal tracing (`runs explain`, [§7](#7-step-explanation)):** Walks backward across
  workflows to show which steps, seeds, and keys fed a step — reporting `unknown` with a
  reason instead of guessing.
- **Read-only CLI with `--output json` ([§5](#5-cli-surfaces)):** Spans rotated segments
  automatically so humans, scripts, and coding agents can diagnose live workspaces safely.

---

## 2. The run-event stream

One append-only NDJSON object per line under `<targetFolder>/logs/`. Never rewritten.

The terminal is a rendering of this stream, not a separate output.

A run's stream spans **one or more segment files**: `<run_id>.ndjson` (segment 0, oldest),
then `<run_id>.1.ndjson`, `<run_id>.2.ndjson`, and so on.

A companion **error log** (`<run_id>.error.ndjson`, rotated independently) mirrors
severity-bearing failure events even when `logs.steps` filters the main log.

Once superseded, a segment is immutable, never renamed or truncated, and always ends on a
line boundary.

Rotation is on by default (`logs.rotate:`, FORMAT.md §3.3.1).

Readers MUST enumerate existing segments from the lowest one up — deleting the oldest past
`logs.rotate.maxFiles` is a normal retained window.

**Durability.**

Writes are synchronous by default: each event is on disk before the run continues,
preserving failure evidence if killed mid-workflow.

`logs.async: true` (or `--log-async`) opts into buffering for throughput.

`run.end` flushes synchronously in both modes, because a stream without one means "the
process died", not "the run failed".

### 2.1. Envelope

Every event carries:

| Field | Required | Meaning |
| --- | --- | --- |
| `ts` | yes | ISO-8601 timestamp |
| `run_id` | yes | Identifies the run; stable for its lifetime |
| `event` | yes | One of the kinds below |
| `workspace` | no | Absent only before the workspace is known |
| `workflow` | no | Absent only before the workflow is known |
| `severity` | no | `warn` \| `error` — only on alarm-worthy kinds (§2.3) |

Producers MUST NOT emit unlisted event kinds.

Consumers MUST ignore unknown kinds rather than failing.

### 2.2. Event kinds

| `event` | Emitted |
| --- | --- |
| `run.start` | Once, when execution begins |
| `run.plan` | After workflow resolution (fresh or resumed), and after each `log.rotate`:<br>`workflow:key` bindings for step `input`, `output`, and `error` —<br>**never values** |
| `run.end` | Once, with `outcome`, `duration_ms`, `steps_total`, `steps_failed` |
| `step.start` | Before each step, with its identity and resolved `input` |
| `step.end` | After each step, with `outcome`, `duration_ms`, and `output` or `error` |
| `step.progress` | Opt-in, mid-step, emitted by a handler |
| `run.heartbeat` | While a step is in flight (§2.4) |
| `storage.seed` | Once, if seeds were written (one event for the whole pass) |
| `seed.override.applied` | Once, if any seed override applied —<br>key and source layer only, **never values** |
| `log` | A handler's own log line |
| `log.rotate` | First line of each new segment of the **main** log (§2.6) |
| `bootstrap.error` | Failure before or during startup, with `stage` (§2.5) |

Step identity is `{ index, label?, plugin, operation, registry_hash, iteration }`.

`index` and `iteration` together identify one execution inside a loop.

After its first emission, `run.plan` repeats as line 2 of every new segment (after
`log.rotate`), with the same `steps` and the roll's `ts`.

Deleting the oldest segment therefore never loses `run.plan`.

Readers MUST accept any number of `run.plan` events in a run.

These opening lines do not count toward `logs.rotate.maxBytes` (FORMAT.md §3.3.1).

**Producer vs. sink.** Every sink (terminal, OTel bridge, `-v`/`-vv`) observes the full
producer stream above.

`logs.steps:` (FORMAT.md §3.3.3) filters only the main NDJSON file: `summary` drops step
`input`/`output`, and `off` drops `step.start`/`step.end`.

Two invariants always hold: `log.rotate` stays line 1 of every new segment in every sink
(§2.6), and `run.start`, `run.plan`, `run.end`, and `bootstrap.error` are never filtered.

**Not masking.** `logs.steps` does not hide values.

A failed step keeps its `output` and `error` in the error log (not `input`, which lives on
`step.start`), and `log`/`step.progress` keep `message` and `data`.

Nothing is masked.

### 2.3. `severity`

`severity` classifies events for alerting; it is separate from a handler's log level.

- `bootstrap.error`: always `error`.
- `step.end` or `run.end` with error `outcome`: `error`.
- `log`: `error` → `error`, `warn` → `warn`, `info`/`debug` → absent.
- `log.rotate`: `warn` **only when `deleted_segment` is present** — routine rolls are not
  alarms, history loss is (§2.6).
- Everything else (including `run.heartbeat`, `step.progress`, and `interrupted`
  `run.end`): absent.

Alerting on `severity: "error"` MUST catch every failure and MUST NOT fire on a successful
run.

### 2.4. `run.heartbeat`

Emitted on an interval while a step is in flight, carrying `in_flight_ms`.

It distinguishes a **blocked** run (still emitting) from a **dead** one (silent).

The interval is configurable and MAY be disabled, forfeiting that distinction.

### 2.5. `bootstrap.error` and `stage`

Startup failures name the stage they failed at, separating document errors from install
errors:

`workspace` · `workflow` · `lock` · `resolve` · `seed-validation` · `seed-override` ·
`store` · `seed`

`lock`, `resolve`, `seed-validation`, `seed-override`, `store`, and `seed` fail **after**
`run.start` — so a run can end with `bootstrap.error` and no `step.start`.

`workspace` and `workflow` fail before a run has an identity.

### 2.6. `log.rotate`

Rotation deletes the oldest segment past `logs.rotate.maxFiles`.

This event keeps that gap visible so readers know history was trimmed, not empty.

| Field | Required | Meaning |
| --- | --- | --- |
| `sealed_segment` | yes | Segment just closed |
| `live_segment` | yes | New live segment — this event is its line 1 |
| `deleted_segment` | no | Segment unlinked to honour `maxFiles` |
| `max_bytes`, `max_files` | yes | Active `logs.rotate` bounds |

- MUST be line 1 of `live_segment`, in every sink.
- `deleted_segment` is present **only when unlinking succeeded** — omitted if nothing was
  retired or if removal failed.
- `severity: "warn"` appears exactly when `deleted_segment` does (§2.3).
- Emitted for the **main** log only, not the error log's independent rotation.

### 2.7. Versioning

**Additive only.** New event kinds and fields MAY be added.

Existing fields MUST NOT change meaning, change type, or be removed.

`run.start` carries `format` for consumers that branch.

`logs.steps: summary` stays compatible: `input` and `output` are already optional on
`step.start`/`step.end`, so omitting them changes no event shape.

### 2.8. When a write is proven

`step.end` is logged **before** outputs commit.

The commit happens with the next step's input read, or on run exit.

So `step.end` proves what a step produced, not that the store holds it.

A write is proven only by the next `step.start` or an `ok` `run.end`.

Any other `run.end` outcome proves nothing — a reader needing committed data MUST wait for
one of those two events.

An `error` `run.end` also does not prove nothing was written:

- If its `error` matches the last `step.end`, the step threw or timed out and wrote
  nothing.
- Otherwise, the last step's outputs or `errors` bindings may be stored: a cross-store
  commit writes before reading, and a PostgreSQL commit response can be lost.

A resumed run settles it — it replays the same `index` and `iteration` exactly when the
commit did not happen.

Non-JSON-encodable events (e.g. a bigint output) are dropped.

A `step.start` followed by another step with no `step.end` therefore means the step ended
and may have written.

---

## 3. The run registry

One JSON file per run under `<targetFolder>/runs/`, outside the store.

It answers "what ran, what is alive, what crashed" without reading logs.

| Field | Meaning |
| --- | --- |
| `run_id`, `workspace`, `workflow` | Identity |
| `pid`, `pid_started_at` | Process identity; detects PID reuse |
| `started_at`, `ended_at?` | Lifecycle timestamps |
| `log_path`, `error_log_path` | Path to **segment 0** of each log;<br>fixed for the run's life even across rotations (§2) |
| `status` | `bootstrapping` \| `running` \| `ok` \| `error` \| `interrupted` \|<br>`bootstrap-failed` |
| `steps_total?`, `steps_failed?` | Present after the run ends |

### 3.1. Lifecycle and crash detection

A run writes `bootstrapping`, then `running` at `run.start`, then one terminal status:
`ok`, `error`, `interrupted`, or `bootstrap-failed` (before or after `running`).

An entry still in `bootstrapping` or `running` whose process is gone is reported as
**`crashed`** — computed at read time, never stored.

Unreaped killed processes count as gone.

`pid_started_at` prevents a recycled PID from making a dead run look alive.

### 3.2. Retention

Retention has two independent layers, both configurable in the workspace document and
overridable per field via CLI flags:

- **Rotation** bounds one run's log (§2, FORMAT.md §3.3.1).
- **Pruning** bounds kept runs via `olderThanDays` → `keep` → `maxBytes` (FORMAT.md
  §3.3.2), running on `runs prune` and opportunistically at run start.

Rules:

- **Never prune a live run.**

  Liveness uses the `pid` + `pid_started_at` probe (§3.1); an inconclusive or failed probe
  counts as alive.
- **Live runs still count toward `maxBytes`.**

  They are exempt from deletion, so live writers alone MAY leave the directory over
  budget.
- **Never delete a log referenced by a surviving entry**, segments included.
- **Delete and measure all segments** of both logs, not just the segment-0 paths stored in
  the registry.
- **`keep` defaults to `20`.**

  There is no built-in `maxBytes` default; when unconfigured, `keep` alone bounds
  retention because rotation already caps each run.
- **At least one entry always survives** a pruning pass.

---

## 4. Store observation

Workflows exchange state through persistent KV cells and FIFO queues. Store observation
lets external tools inspect that live state safely without disrupting active runs.

### 4.1. Peek is not get

**`get` on a queue consumes and removes the entry.**

Every observation surface (`peek`, `peekAll`, `depth`, enumeration) MUST leave the store
byte-identical.

Wiring inspection to `get` would silently eat a running system's data.

### 4.2. Enumeration

Enumeration reports **logical** keys as authored.

Backend-internal entries (queue cursors, per-element keys) MUST NOT appear, and real keys
MUST NOT be mistaken for them.

`depth` returns `{ used, capacity }`, using what the strategy can actually hold:
`lmdb-fifo` reserves one slot (`queueSizeMax - 1`), while `pg-fifo` reports
`queueSizeMax`.

### 4.3. The out-of-process observer

External inspection opens storage **read-only** and MUST create nothing — no environment,
database, or key.

"Nothing has run yet" is a normal result, not a reason to create an empty store.

### 4.4. Snapshot hygiene

**An observer MUST NOT hold a read snapshot across an `await`.**

On LMDB, a pinned read transaction blocks page reclamation and makes a busy writer's store
grow without bound.

The LMDB observer is therefore synchronous, returns materialised data (never live
iterators), and resets its read transaction after every call.

A backend without point-in-time snapshots MUST state that explicitly.

### 4.5. Polling

Watch storage by opening one observer once and calling its synchronous methods on an
interval.

Nothing is held between polls, and the environment is not reopened per poll.

---

## 5. CLI surfaces

These commands expose the three observability surfaces (§2–§4) and analysis tools
(§6–§7) from the terminal and scripts.

Common rules across observability commands:

- **Read-only.** Nothing writes to the store or registry, except `runs prune` within §3.2.
- **Output shapes.** Human-readable by default; `--output json` for machines (additive
  only, per §2.7).

  On `workflow run`, `--output ndjson` (alias: `--output json`) mirrors the raw
  synchronous log stream to stdout.
- **Span all segments.** `runs tail`, `runs show`, `runs explain`, `workspace logs`
  (`-f`), `workspace status`, `workspace health`, and pruning sizing all enumerate every
  segment — never just `log_path`.
- **Empty is not an error.** No runs, no keys, or an unused workspace exit `0`.

  Exception: `workspace health` exits with its verdict, and an empty workspace is
  `unknown` (§6).
- **`workspace health` exit codes.** `0` healthy, `2` unhealthy, `3` unknown, `1` command
  error.
- **Report observed sources.** Commands never infer values from documents they did not
  read.

| Command | Answers |
| --- | --- |
| `runs list` / `runs show` / `runs tail` | What ran, what is alive, what crashed |
| `store list` / `store get` / `store watch` | What state is held now |
| `workspace status` | One snapshot of every workflow and its storage |
| `workspace logs` | Merged event stream across workflows |
| `workspace health` | Whether each workflow is doing its job, and why not (§6) |
| `runs explain` | Which earlier steps and keys led to one step execution (§7) |

---

## 6. Workflow health

`workspace health` judges each workflow on its **latest run** and when its recorded runs
last wrote its freshness-tracked keys.

Run status alone is not enough — a looping workflow can be alive and stuck.

Only runs from the same workspace count (workspaces MAY share a target folder).

The latest run is the live one, else the last active one by `ended_at` (or last log event
for a crashed run).

`started_at` does not decide because resumed runs keep theirs.

It is used only when a crashed run's last event cannot be found (log missing, or buried
under > ~8 MiB from other runs).

`workspace status` uses the same rule.

If runs share a log file (`--log-file`), each run is judged only on events carrying its
`run_id`.

Only keys declaring `maxAgeMs` (FORMAT.md §2.1) are checked. Ages are measured at the
start of reading.

### 6.1. Verdicts

The first matching row wins:

| Verdict | Given when |
| --- | --- |
| `unhealthy` | Latest run is `error`, `bootstrap-failed`, or `crashed`;<br>or a `maxAgeMs` key is stale |
| `unknown` | Evidence for a key is missing (§6.3); never run or unreadable document;<br>or no `maxAgeMs` key and latest run is not `ok` |
| `healthy` | Every `maxAgeMs` key has a recent proven write;<br>or, with none declared, latest run is `ok` |

A running workflow with no `maxAgeMs` keys is `unknown` — nothing defines how often it
should write.

The workspace verdict is the worst of its workflows: `unhealthy` > `unknown` (including
zero workflows) > `healthy`.

Fresh keys keep a workflow `healthy` even after an `interrupted` run, with a warning
noting the stop.

### 6.2. Freshness

A key is **fresh** only on a committed, successful write no older than `maxAgeMs` — an
`ok` step output proven per §2.8.

`errors` bindings and seeds do not count. The newest proven write across all recorded runs
counts.

A key is **stale** when:

- its last proven write is older than `maxAgeMs` and no later write can be missing (§6.3);
- a later write can be missing, but only before `maxAgeMs` ago; or
- no recorded run wrote it, and the first run started longer than `maxAgeMs` ago.

Earlier runs are scanned backwards only while they can change the verdict.

So a stale age MAY be reported as a lower bound (e.g. "not written for at least 6m").

Steps missing `step.end`, or runs ending before commit proof, leave outputs unproven.

Unproven writes never make a key fresh: within `maxAgeMs` they yield `unknown` (§6.3);
older than `maxAgeMs` they are skipped with a note.

The last write of an `error` run stays unproven even after a resume (§2.8).

### 6.3. Missing evidence

Missing evidence yields `unknown`, never a guess, unless a proven write is already recent
enough.

A run may have written without showing it when:

- its log is missing or unreadable;
- its log lacks `run.plan` (an older run);
- its log has no step events (`logs.steps: off` or no step started); or
- rotation deleted the segment that could hold the write.

Any such write is bounded by the run's last activity — or the start of its kept window
(first event of that run in a shared log).

If that bound is older than `maxAgeMs`, the key is stale.

A crashed run with no readable log has no bound, so it stays `unknown`.

Three other cases are `unknown`:

- an unproven write exists within `maxAgeMs` (§6.2);
- no recorded run wrote the key, and the first started within `maxAgeMs`; or
- the last write is > 5 seconds ahead of this clock (smaller leads count as age `0`).

---

## 7. Step explanation

`runs explain <run-id> <step>` shows which earlier steps and keys led to one step
execution.

It reads remaining logs across workflows and changes nothing.

- **Bindings and values.** Bindings come from `run.plan` (§2.2).

  Values come from `step.start` (inputs) and `step.end` (outputs/errors). Seeds are named
  as sources too.
- **Links are inferred.**

  Read/write instants are not logged, so links are inferred from log order and timestamps
  and marked as inferred.

  Links note when values match, when time-only (always true for seeds), when another write
  could match, or when log history is missing.
- **Doubt, not absence.**

  Unprovable writes count as possible: the last step of a non-`ok` run (§2.8), steps
  missing `step.end`, and missing steps detected via `iteration`, step order, or
  `steps_total`.

  A log starting mid-resume lacks its beginning.
- **A reason, not a guess.**

  Unsupported links report `unknown` with a reason from `UNKNOWN_SOURCE` in
  `@rawbox/runner/observe`.

  Nothing is falsely attributed.
- **Queues are not traced.** Queue-bound inputs report `unknown`.

  Both the store and current workflow documents are checked; either calling a key a queue
  suffices.
- **Depth is bounded.** Steps beyond `--depth` are named without expanding their inputs.
- **Blind spots.** With `logs.async`, a killed process can lose its log tail (visible only
  on resume).

  A resumed run logging to a new file from step 0's first execution looks fresh.
