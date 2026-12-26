---
name: rawbox-observability
description: >-
  Guides read-only diagnosis, monitoring, causal tracing, and crash recovery of Rawbox workspaces and runs using CLI observability surfaces (health, status, logs, runs explain, store inspection, and --resume).
  Activate this skill when the user asks why a workflow failed, stalled, or produced a value, whether a workspace is healthy, how to inspect LMDB state, or how to recover a crashed run.
---

# Observing, Diagnosing, and Recovering Rawbox Workspaces

Use Rawbox's read-only CLI observability surfaces instead of grepping raw `.rawbox/` files
or manually opening LMDB.

Every command below reads across rotated log segments automatically and leaves storage
untouched (including FIFO queues).

> [!IMPORTANT]
> Never mutate `.rawbox/data/` or `.rawbox/runs/` by hand.
>
> All `store`, `runs` (except `runs prune`), and `workspace status`/`health`/`logs`
> commands are strictly read-only.

---

## 1. Standard Diagnostic Ladder

When asked *"is it working?"*, *"what crashed?"*, or *"why did step X do Y?"*, follow this
order—prefer `--output json` when you need to parse fields programmatically:

### Step 1: Check workspace health (`workspace health`)
Answers whether every workflow in the workspace is doing its job, based on its latest run
and any keys declaring `maxAgeMs`.

```bash
npx rawbox-cli workspace health ./workspace.yaml
npx rawbox-cli workspace health ./workspace.yaml --output json
```

- **Exit codes:** `0` healthy, `2` unhealthy, `3` unknown (including an empty workspace),
  `1` command failure.
- **Verdicts:**
  - `unhealthy` — latest run is `error`, `bootstrap-failed`, or `crashed`, or a `maxAgeMs`
    key is stale (no committed, successful write within `maxAgeMs`).
  - `unknown` — workflow never ran, document failed to load, running with no `maxAgeMs`
    keys, or evidence is missing (e.g., `logs.steps: off`, missing/pruned log, or deleted
    rotated segment covering the window).
  - `healthy` — every `maxAgeMs` key has a proven fresh write, or latest run is `ok` when
    no key declares `maxAgeMs`.

    An `interrupted` run with still-fresh keys is `healthy` with a warning.

### Step 2: Snapshot all workflows and storage (`workspace status`)
Shows every listed workflow's latest run status (`running`, `bootstrapping`, `ok`,
`error`, `interrupted`, `bootstrap-failed`, `crashed`, or `never run`), age, last event,
step counts, last error, and a storage summary panel.

```bash
npx rawbox-cli workspace status ./workspace.yaml
npx rawbox-cli workspace status ./workspace.yaml --output json
npx rawbox-cli workspace status ./workspace.yaml --watch 2000
```

- When a step is in flight, `LAST EVENT` renders **`in <step> for <duration>`** from
  `run.heartbeat`—confirming the worker is blocked/busy rather than hung.
- A run whose PID (or PID start time) is gone while its registry entry still says
  `running`/`bootstrapping` is reported as **`crashed`** (distinct from `interrupted`,
  which comes from a clean `SIGTERM`/`SIGINT`).

### Step 3: Trace why a step produced its result (`runs explain`)
Reconstructs which earlier steps, seeds, and storage keys fed one step execution—across
workflows—without opening YAML or raw logs.

```bash
# Explain the latest execution of a labelled step (or 0-based index)
npx rawbox-cli runs explain <run-id> <step> --depth 3
npx rawbox-cli runs explain <run-id> <step> --iteration 0 --depth 4 --output json
```

- Links are **inferred** from `run.plan` bindings, timestamps, and logged values
  (`inferred`, `inferred from time alone` for seeds, or marked when another write may have
  intervened).
- **Queues are not traced:** an input bound to `lmdb-fifo` or `pg-fifo` is reported as
  `unknown` with that reason rather than guessed.
- Exit codes: `0` explained; `1` run or step execution not found, or command failed.

### Step 4: Inspect live or post-mortem merged logs (`workspace logs`)
Merges NDJSON streams across workflows in timestamp order (`ts`, tiebroken by `run_id`).

```bash
# Currently live runs (default)
npx rawbox-cli workspace logs ./workspace.yaml
npx rawbox-cli workspace logs ./workspace.yaml -f

# Post-mortem over a time window, including step input/output/error values
npx rawbox-cli workspace logs ./workspace.yaml --since 15m --verbose
npx rawbox-cli workspace logs ./workspace.yaml --since 2h --until 1h --workflow grid

# Specific finished or live run IDs
npx rawbox-cli workspace logs ./workspace.yaml --run <run-id-1> --run <run-id-2>

# Machine-readable stream (for jq filtering on severity or event kind)
npx rawbox-cli workspace logs ./workspace.yaml --since 1h --output json
```

Note: `--run` is mutually exclusive with `--since` and `--until`; `--until` cannot be
combined with `-f`/`--follow`.

### Step 5: Inspect one run in detail (`runs list`, `runs show`, `runs tail`)
```bash
# List runs for one workspace (or omit path to scan project-wide from cwd)
npx rawbox-cli runs list ./workspace.yaml --output json

# Registry entry + event-kind counts + last event + last error
npx rawbox-cli runs show <run-id> --output json

# Stream a run's NDJSON across all surviving segments without looking up its path
npx rawbox-cli runs tail <run-id>
npx rawbox-cli runs tail <run-id> -f
```

For quick failure-only inspection on disk, each run also mirrors severity-bearing failure
events to `<run-id>.error.ndjson` (and rotated `.error.N.ndjson`) even when `logs.steps`
is `summary` or `off`.

### Step 6: Inspect LMDB storage non-destructively (`store`)
Opens LMDB read-only (`BoxObserverLmdb`); never creates an empty environment and never
dequeues FIFO items.

```bash
# List all keys, strategies, uncompressed byte sizes vs declared valueSizeMax, FIFO depth/cap
npx rawbox-cli store list ./workspace.yaml
npx rawbox-cli store list ./workspace.yaml --workflow <workflow-name> --output json

# Peek one KV cell or FIFO queue (oldest-first, depth unchanged)
npx rawbox-cli store get ./workspace.yaml <workflow-name> <key> --full
npx rawbox-cli store get ./workspace.yaml <workflow-name> <key> --output json

# Watch key changes on an interval (resets read snapshot between polls)
npx rawbox-cli store watch ./workspace.yaml <workflow>:<key> --interval 2000 --output json
```

- `store list` labels each key `declared`, `bound` (fell back to `defaultStrategy`), or
  `undeclared` (present in LMDB but no longer referenced by the workflow document).
- `lmdb-fifo` capacity is reported as `queueSizeMax - 1` (one slot reserved by the ring);
  `pg-fifo` reports `queueSizeMax`.

---

## 2. Recovering Crashed or Interrupted Runs (`--resume`)

When `runs list` or `workspace status` shows a `crashed` or `interrupted` run:

1. **Inspect before resuming:** Run `runs show <run-id>` and `store get` on any FIFO
   queues to see what remains queued.
2. **Resume from the last committed checkpoint:**
   ```bash
   npx rawbox-cli run ./workflows/<name>.workflow.yaml --resume <run-id>
   ```
   - Skips re-writing `seed` values and continues from the last committed step checkpoint.
   - Replays saved `pendingFifoInputs` if the crash happened after dequeuing a FIFO item
     and before the step completed—so queued items are not lost.
   - Reuses the original run's log paths and `started_at`, and skips opportunistic pruning
     so the resumed run cannot be deleted.
   - `--resume` is mutually exclusive with `--fresh`.

---

## 3. Making Workflows More Observable

When a workspace gives `unknown` health verdicts or lacks diagnostic signal, check these
workflow and workspace settings:

- **Declare freshness SLAs (`maxAgeMs`):** On keys an owning workflow is expected to keep
  fresh (in `storage.keys.<key>`), declare `maxAgeMs: <ms>`.

  Only committed `ok` step `outputs` count—seeds and `errors` bindings do not.
- **Keep `logs.steps` compatible with your needs:**
  - `full` (default) — keeps `step.start` inputs and `step.end` outputs; required for full
    `runs explain` value confirmation.
  - `summary` — omits `input`/`output` from the main log (reduces disk size while keeping
    step outcomes, timings, errors, and `workspace health` write proofs).
  - `off` — omits `step.start`/`step.end` from the main log; causes `workspace health`
    `maxAgeMs` checks to report `unknown` (missing evidence), while still keeping
    `run.end` step counts and `.error.ndjson`.
- **Tune heartbeats and preflight timeouts on `run`:**
  - `--heartbeat <ms>` (default ~10s; `0` disables) for long-running steps.
  - `--preflight-timeout <ms>` (default 30s; `0` disables) for slow plugin imports.
- **Manage retention (`runs prune` and `workspace.yaml` `logs:`):**
  ```bash
  npx rawbox-cli runs prune ./workspace.yaml --keep 50 --older-than 14 --max-bytes 52428800
  ```
  Live runs are always exempt from pruning (though their bytes still count toward
  `--max-bytes`), and at least one run always survives.
- **Export OpenTelemetry traces, logs, and metrics (`--otel`):**
  ```bash
  # Default OTLP HTTP endpoint: http://localhost:4318 (or set OTEL_EXPORTER_OTLP_ENDPOINT)
  npx rawbox-cli run ./workflows/<name>.workflow.yaml --otel
  ```
- **Emit structured events from custom plugins:** Handlers can emit `log`
  (`level: 'debug' | 'info' | 'warn' | 'error'`) and mid-step `step.progress` events via
  `context.emitRunEvent(...)`.

  Built-in `observability/log` and `observability/snapshot` (cross-workflow monitor
  pattern) ride the same NDJSON and OTel stream.
