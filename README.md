# Rawbox Framework

Self-contained, multi-process automation you can verify before launch, inspect live, and recover after crashes.

Out of the box:

- **[Contract-verified steps](packages/rawbox-plugin/README.md#1-goal)**
- **[Crash recovery & resume](packages/rawbox-runner/README.md#checkpoint-and-resume)**
- **[Isolated plugin environments](packages/rawbox-cli/README.md#a-workspace-initialization-workspace-setup)**
- **[Observability at every step](OBSERVABILITY.md#1-observability-at-every-step)**
- **[Safe cross-workflow storage](packages/rawbox-runner/README.md#23-storage-rules-a-schema-cannot-express)**

All you need is Node.js and npm.

---

## 1. Quick Start

Run two workflows in separate processes that talk through shared storage:

```mermaid
flowchart LR
    subgraph P1["⚙️ Process 1 · producer"]
        Tick["Counts up every 1s (1, 2, 3…)"]
    end

    Store[("🗄️ reading")]

    subgraph P2["🛡️ Process 2 · guard"]
        Check{"reading > threshold?"}
        Alarm(["🚨 Sound the alarm!"])
        Check -- Yes --> Alarm
    end

    Tick -- writes --> Store
    Store -- reads --> Check
```

![Rawbox Quick Start demo](assets/quick-start-demo.svg)

### 1.1. Install and set up

```bash
npm install -g @rawbox/cli
rawbox-cli workspace create --name my-workspace --template multi-process
cd my-workspace
rawbox-cli workspace setup workspace.yaml
```

### 1.2. Start them up

Open two terminals inside `my-workspace`. Start `producer` first so `reading` exists, then
start `guard` with an itchy trigger finger (`--seed threshold=2` instead of the default `5`):

```bash
# Terminal 1
rawbox-cli run workflows/producer.workflow.yaml
```

```bash
# Terminal 2
rawbox-cli run workflows/guard.workflow.yaml --seed threshold=2
```

A couple of seconds later, `guard` loses its cool in Terminal 2:

```text
    [warn] Threshold exceeded
```

In a **third terminal** (also in `my-workspace`), ask Rawbox if everybody is doing their job:

```bash
rawbox-cli workspace health
```

```text
HEALTHY  my-workspace

  healthy    producer  reading was last written 362ms ago (maxAgeMs 4s)
  healthy    guard     alarm_active was last written 328ms ago (maxAgeMs 4s)
```

### 1.3. Crash it — then bring it back

Time for a chaos test. Grab `producer`'s run ID and PID from Rawbox's run registry:

```bash
rawbox-cli runs list
```

```text
RUN ID                   WORKFLOW  STATUS   AGE  DURATION  STEPS
run-1798298037436-n09fr  guard     running  8s   -         -
run-1798298035409-jvzaw  producer  running  10s  -         -
```

```bash
rawbox-cli runs show <producer-run-id>
```

```text
...
workflow      producer
status        running
pid           48219
...
```

Take `producer` out with `kill -9` (no warning, no goodbye) and check the pulse:

```bash
kill -9 <pid>
rawbox-cli workspace health
```

```text
UNHEALTHY  my-workspace

  unhealthy  producer  the run crashed
  healthy    guard     alarm_active was last written 716ms ago (maxAgeMs 4s)
```

`guard` is fine, `producer` is toast, and Rawbox caught it red-handed. Resurrect `producer`
in Terminal 1 from its last checkpoint — `reading` picks up where it left off instead of
restarting at `0`:

```bash
# Terminal 1
rawbox-cli run workflows/producer.workflow.yaml --resume <producer-run-id>
```

### 1.4. Call it a day

Press `Ctrl+C` in Terminal 1 and Terminal 2 to stop both politely, then check the scoreboard:

```bash
rawbox-cli runs list
```

```text
RUN ID                   WORKFLOW  STATUS       AGE  DURATION  STEPS
run-1798298037436-n09fr  guard     interrupted  11s  11s       63/63
run-1798298035409-jvzaw  producer  interrupted  13s  5s        20/20
```

---

## 2. Watching It Run

Every run writes a structured NDJSON event log.

| Command | Answers |
| --- | --- |
| `rawbox-cli runs list <workspace>` | What ran, what is alive, what crashed |
| `rawbox-cli store list <workspace>` | What state the system holds right now |
| `rawbox-cli store watch <workspace> <key>...` | How stored values change, live |
| `rawbox-cli workspace status <workspace>` | One snapshot of every workflow and its storage |
| `rawbox-cli workspace logs <workspace> -f` | Merged, time-ordered events across workflows |
| `rawbox-cli workspace health <workspace>` | Whether each workflow is doing its job, and why not |
| `rawbox-cli runs explain <run-id> <step>` | Which earlier steps and keys led to a step's result |

More: [cli README §1.4–1.6](packages/rawbox-cli/README.md#14-observability-the-run-registry-runs).

---

## 3. Custom Plugins

```bash
cd my-workspace

# Scaffolds into ./plugins/rawbox-plugin-custom/
rawbox-cli plugin create --name rawbox-plugin-custom

# Reference it from a workflow step with:
#   specifier: "file:./plugins/rawbox-plugin-custom"

# Development loop
npm --prefix plugins run build && npm --prefix plugins run test
rawbox-cli workflow verify ./workflows/example.workflow.yaml
rawbox-cli run ./workflows/example.workflow.yaml
```

Workspaces also bundle AI assistant skills under `.agents/skills/`.

---

## 4. Where to Go Next

| Document | What it covers |
| --- | --- |
| [@rawbox/cli](packages/rawbox-cli/README.md) | Every command, flag and output format |
| [@rawbox/rawbox-plugin-default](packages/rawbox-plugin-default/README.md) | Built-in operations, branching and loops |
| [@rawbox/runner](packages/rawbox-runner/README.md) | Execution engine, event stream, OpenTelemetry |
| [@rawbox/store](packages/rawbox-store/README.md) | Storage strategies and sizing |
| [@rawbox/plugin](packages/rawbox-plugin/README.md) | SDK for your own plugins and operations |
| [FORMAT.md](FORMAT.md) | YAML grammar of workflows and workspaces |
| [OBSERVABILITY.md](OBSERVABILITY.md) | Event kinds, bootstrap stages, run statuses |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Working *on* Rawbox |

---

## 5. License

BSD 3-Clause (see [LICENSE](LICENSE)), for every package in this monorepo.
