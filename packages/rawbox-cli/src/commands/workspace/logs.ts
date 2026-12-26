/**
 * `workspace logs [path] [-f] [--workflow w…] [--since t] [--until t]
 * [--run id…] [--verbose] [--output json]` — NDJSON event streams merged by timestamp, one line per
 * event, prefixed and coloured per workflow (OBSERVABILITY.md, "CLI surfaces",
 * the `docker compose logs` shape).
 *
 * **Run selection**, tried in this order:
 *
 * 1. `--run <id>…` — exactly those runs, by registry id, **including
 *    finished ones**. A requested id with no registry entry is a hard error
 *    naming it, never a silent drop.
 * 2. `--since <t>` — every run whose lifetime overlaps `[t, now]`: a run
 *    still live counts (its `ended_at` is absent, i.e. "still running" is
 *    treated as "ends now"), and a finished run counts if it ended at or
 *    after `t`. `t` is a plain ISO-8601 instant or a relative shorthand
 *    (`15m`, `2h`, `90s`, `1d`) measured back from now. **This is the
 *    post-mortem path, and it is not optional**: reconstructing what
 *    happened across several already-finished workflows is the scenario
 *    this command exists for, and it must merge those runs exactly as it
 *    would merge live ones (`@rawbox/runner/observe`'s own framing).
 *    `--until <t>`, with or without `--since`, ends the window at `t`: a run
 *    that started later is left out and so is every later event. It cannot be
 *    combined with `--run` or `-f`.
 * 3. None of these given (the default) — every run the registry reports
 *    `running`/`bootstrapping` **with a verified live pid**, i.e. "what is
 *    happening right now".
 *
 * `--workflow <name>…` narrows whichever of the above was selected, by the
 * registry's own `workflow` field.
 *
 * `-f`/`--follow` keeps polling every selected run's log for appended lines
 * (see `readNewEvents` in `@rawbox/runner/observe`) and, for the
 * default/`--since` selection modes, re-scans the registry each poll so a
 * new matching run joins the merge instead of being missed — `--run` is a
 * fixed, explicit list and never grows.
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';
import { ok, err, type Result } from 'neverthrow';

import { getErrorMessage } from '../../utils/error.js';
import {
  listRegistryEntries,
  classifyDisplayStatus,
  DISPLAY_STATUS,
  type RunRegistryEntry,
  initTailState,
  parseSince,
  readAllMerged,
  readNewEvents,
  sortMerged,
  type LogSource,
  type MergedEvent,
  type TailState,
} from '@rawbox/runner/observe';
import type { ProbeFn } from '@rawbox/runner';
import { probeProcess } from '@rawbox/runner';
import { resolveStoreTarget, type StoreTarget } from '../../store/target.js';
import { openCommandOutput } from '../../render/terminal-sink.js';
import { clockOf, summarizeEvent } from '../../workspace/event-summary.js';
import type { ExitCode } from '../../utils/exit.js';
import { sleep } from '../../utils/sleep.js';

interface WorkspaceLogsOptions {
  follow?: boolean;
  workflowList?: string[];
  since?: string;
  until?: string;
  /** Text output also shows each step's input, output and error record. */
  verbose?: boolean;
  runIdList?: string[];
  output?: 'text' | 'json';
  cwd?: string;
  probe?: ProbeFn;
  /** Where output goes. Defaults to `process.stdout.write`; tests capture instead. */
  write?: (text: string) => void;
  pollIntervalMs?: number;
  /** Test seam: bounds how many follow-polls this command performs before returning. */
  maxPolls?: number;
}

type SelectionMode = 'run' | 'window' | 'live';

/** A run's lifetime end, for window overlap: `ended_at` if terminal, "now" if still live. */
function runEndMs(entry: RunRegistryEntry, nowMs: number): number {
  return entry.ended_at !== undefined ? Date.parse(entry.ended_at) : nowMs;
}

function isLive(entry: RunRegistryEntry, probe: ProbeFn): boolean {
  const status = classifyDisplayStatus(entry, probe);
  return status === DISPLAY_STATUS.RUNNING || status === DISPLAY_STATUS.BOOTSTRAPPING;
}

/** Applies `--workflow`, if given, on top of whichever selection mode chose the base set. */
function applyWorkflowFilter(
  entryList: readonly RunRegistryEntry[],
  workflowList: readonly string[] | undefined,
): RunRegistryEntry[] {
  if (workflowList === undefined || workflowList.length === 0) {
    return [...entryList];
  }
  const workflowSet = new Set(workflowList);
  return entryList.filter((entry) => workflowSet.has(entry.workflow));
}

/** The `--since`/`--until` bounds; an absent one is unbounded. */
interface TimeWindow {
  sinceMs?: number;
  untilMs?: number;
}

interface Selection {
  mode: SelectionMode;
  entryList: RunRegistryEntry[];
  window: TimeWindow;
}

/** The flag given beside `--until` that it cannot be combined with, if any. */
function untilConflictOf(
  options: Pick<WorkspaceLogsOptions, 'runIdList' | 'follow'>,
): '--run' | '--follow' | undefined {
  if (options.runIdList !== undefined && options.runIdList.length > 0) {
    return '--run';
  }
  return options.follow ? '--follow' : undefined;
}

/** One window flag as the bound it sets; no bound when the flag was not given. */
function parseBound(
  flag: '--since' | '--until',
  raw: string | undefined,
  bound: keyof TimeWindow,
  nowMs: number,
): Result<TimeWindow, string> {
  if (raw === undefined) {
    return ok({});
  }
  const instantMs = parseSince(raw, nowMs);
  return instantMs === undefined
    ? err(
        `${flag} "${raw}" is not a recognised instant — use ISO-8601 (e.g. "2026-08-09T10:00:00Z") or a relative shorthand ("15m", "2h", "90s", "1d").`,
      )
    : ok({ [bound]: instantMs });
}

/** Parses and validates the window flags, including what `--until` cannot be combined with. */
function resolveWindow(
  options: Pick<WorkspaceLogsOptions, 'since' | 'until' | 'runIdList' | 'follow'>,
): Result<TimeWindow, string> {
  const { since, until } = options;
  const conflict = until === undefined ? undefined : untilConflictOf(options);
  if (conflict !== undefined) {
    return err(`--until cannot be combined with ${conflict}.`);
  }

  const nowMs = Date.now();
  return parseBound('--since', since, 'sinceMs', nowMs).andThen((start) =>
    parseBound('--until', until, 'untilMs', nowMs).andThen((end) => {
      const { sinceMs = -Infinity, untilMs = Infinity } = { ...start, ...end };
      return untilMs < sinceMs
        ? err(`--until "${until}" is earlier than --since "${since}".`)
        : ok({ ...start, ...end });
    }),
  );
}

function overlapsWindow(entry: RunRegistryEntry, window: TimeWindow, nowMs: number): boolean {
  const { sinceMs = -Infinity, untilMs = Infinity } = window;
  return runEndMs(entry, nowMs) >= sinceMs && Date.parse(entry.started_at) <= untilMs;
}

function selectEntries(
  entryList: readonly RunRegistryEntry[],
  options: Pick<WorkspaceLogsOptions, 'runIdList' | 'since' | 'until' | 'follow' | 'workflowList'>,
  probe: ProbeFn,
): { ok: true; selection: Selection } | { ok: false; error: string } {
  const windowResult = resolveWindow(options);
  if (windowResult.isErr()) {
    return { ok: false, error: windowResult.error };
  }
  const window = windowResult.value;

  if (options.runIdList !== undefined && options.runIdList.length > 0) {
    const byId = new Map(entryList.map((entry) => [entry.run_id, entry]));
    const selected: RunRegistryEntry[] = [];
    const missing: string[] = [];
    for (const id of options.runIdList) {
      const entry = byId.get(id);
      if (entry === undefined) {
        missing.push(id);
      } else {
        selected.push(entry);
      }
    }
    if (missing.length > 0) {
      return {
        ok: false,
        error: `No run registry entry found for: ${missing.join(', ')}.`,
      };
    }
    return {
      ok: true,
      selection: { mode: 'run', entryList: applyWorkflowFilter(selected, options.workflowList), window },
    };
  }

  if (window.sinceMs !== undefined || window.untilMs !== undefined) {
    const nowMs = Date.now();
    const overlapping = entryList.filter((entry) => overlapsWindow(entry, window, nowMs));
    return {
      ok: true,
      selection: { mode: 'window', entryList: applyWorkflowFilter(overlapping, options.workflowList), window },
    };
  }

  const live = entryList.filter((entry) => isLive(entry, probe));
  return {
    ok: true,
    selection: { mode: 'live', entryList: applyWorkflowFilter(live, options.workflowList), window },
  };
}

function toSource(entry: RunRegistryEntry): LogSource {
  return { runId: entry.run_id, workflow: entry.workflow, logPath: entry.log_path };
}

// ---------------------------------------------------------------------------
// Rendering — one line per event
// ---------------------------------------------------------------------------

const PALETTE: readonly ((text: string) => string)[] = [pc.cyan, pc.magenta, pc.yellow, pc.green, pc.blue, pc.red];

function makeColourFor(): (workflow: string) => (text: string) => string {
  const assigned = new Map<string, (text: string) => string>();
  return (workflow: string) => {
    let colour = assigned.get(workflow);
    if (colour === undefined) {
      colour = PALETTE[assigned.size % PALETTE.length] ?? pc.cyan;
      assigned.set(workflow, colour);
    }
    return colour;
  };
}

function formatTextLine(
  line: MergedEvent,
  colourFor: (workflow: string) => (text: string) => string,
  verbose: boolean,
): string {
  const colour = colourFor(line.workflow);
  return `${clockOf(line.ts)} [${colour(line.workflow)}] ${summarizeEvent(line.event, verbose)}`;
}

function emptySelectionReason({ mode, window }: Selection): string {
  switch (mode) {
    case 'run':
      return 'none of the requested runs matched';
    case 'window': {
      const flagList = [
        ...(window.sinceMs === undefined ? [] : ['--since']),
        ...(window.untilMs === undefined ? [] : ['--until']),
      ];
      return `no run overlaps the requested ${flagList.join('/')} window`;
    }
    case 'live':
      return 'no live runs (registry: running/bootstrapping with a verified pid) were found';
  }
}

function makeEmit(
  { output, verbose = false }: Pick<WorkspaceLogsOptions, 'output' | 'verbose'>,
  write: (text: string) => void,
  colourFor: (workflow: string) => (text: string) => string,
): (line: MergedEvent) => void {
  return (line) => {
    write(output === 'json' ? `${JSON.stringify(line.event)}\n` : `${formatTextLine(line, colourFor, verbose)}\n`);
  };
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

async function loadLogsContext(
  pathArg: string | undefined,
  options: WorkspaceLogsOptions,
  probe: ProbeFn,
): Promise<Result<{ target: StoreTarget; selection: Selection }, string>> {
  const cwd = options.cwd ?? process.cwd();
  const targetResult = await resolveStoreTarget(pathArg ?? '.', cwd);
  if (targetResult.isErr()) {
    return err(targetResult.error);
  }
  const target = targetResult.value;

  let entryList: RunRegistryEntry[];
  try {
    entryList = await listRegistryEntries(target.targetFolder);
  } catch (error) {
    return err(`Failed to read the run registry: ${getErrorMessage(error)}`);
  }

  const selectionResult = selectEntries(entryList, options, probe);
  if (!selectionResult.ok) {
    return err(selectionResult.error);
  }
  return ok({ target, selection: selectionResult.selection });
}

export async function workspaceLogsCommand(
  pathArg: string | undefined,
  options: WorkspaceLogsOptions = {},
): Promise<ExitCode> {
  const probe = options.probe ?? probeProcess;
  const { write, isClosed } = openCommandOutput(options.write);

  const contextResult = await loadLogsContext(pathArg, options, probe);
  if (contextResult.isErr()) {
    p.log.error(pc.red(contextResult.error));
    return 1;
  }
  const { target, selection } = contextResult.value;

  if (selection.entryList.length === 0) {
    const reason = emptySelectionReason(selection);
    p.log.info(`No log lines to show for workspace "${target.workspaceName}" — ${reason}.`);
    return 0;
  }

  const emit = makeEmit(options, write, makeColourFor());

  // `--since` selects *runs* whose lifetime overlaps the window — once a run
  // is selected, its whole log is shown. Trimming individual events older
  // than the window would cut the very context a post-mortem read needs
  // (a still-live run's `run.start` from long before the window, say).
  // `--until` does trim: nothing later than it is shown. An event with no
  // readable timestamp (`tsMs` 0) is never later, so it stays.
  const { untilMs = Infinity } = selection.window;
  const sourceList = selection.entryList.map(toSource);
  const { eventList, stateMap } = await readAllMerged(sourceList);
  for (const line of eventList.filter(({ tsMs }) => tsMs <= untilMs)) {
    emit(line);
  }

  if (!options.follow) {
    return 0;
  }

  await followPolls({
    targetFolder: target.targetFolder,
    selection,
    options,
    probe,
    stateMap,
    emit,
    isClosed,
  });
  return 0;
}

interface FollowContext {
  targetFolder: string;
  selection: Selection;
  options: WorkspaceLogsOptions;
  probe: ProbeFn;
  stateMap: Map<string, TailState>;
  emit: (line: MergedEvent) => void;
  isClosed: () => boolean;
}

/** Registers every run the registry now selects that the merge is not yet tailing. */
async function admitNewRuns(context: FollowContext): Promise<void> {
  let freshEntryList: RunRegistryEntry[];
  try {
    freshEntryList = await listRegistryEntries(context.targetFolder);
  } catch {
    freshEntryList = [];
  }
  const freshSelection = selectEntries(freshEntryList, context.options, context.probe);
  if (!freshSelection.ok) {
    return;
  }
  for (const entry of freshSelection.selection.entryList) {
    if (!context.stateMap.has(entry.run_id)) {
      context.stateMap.set(entry.run_id, initTailState(toSource(entry)));
    }
  }
}

async function followPolls(context: FollowContext): Promise<void> {
  const { options, stateMap, emit } = context;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  // `--run` is a fixed, explicit list: it never grows during `-f`. The other
  // two modes describe a *query* ("what's live", "what overlaps this
  // window"), so a run appearing mid-follow that now matches joins the merge
  // — see the module doc.
  const dynamicMembership = context.selection.mode !== 'run';
  let pollIndex = 0;

  // No `maxPolls`: follows until the process is stopped (Ctrl+C) or stdout's
  // pipe closes, the conventional `-f` contract shared with `runs tail`/`store
  // watch`. Tests bound this.
  while (!context.isClosed() && (options.maxPolls === undefined || pollIndex < options.maxPolls)) {
    await sleep(pollIntervalMs);

    if (dynamicMembership) {
      await admitNewRuns(context);
    }

    const batch: MergedEvent[] = [];
    for (const [runId, state] of stateMap) {
      const result: { events: MergedEvent[]; state: TailState } = await readNewEvents(state);
      stateMap.set(runId, result.state);
      batch.push(...result.events);
    }

    for (const line of sortMerged(batch)) {
      emit(line);
    }

    pollIndex += 1;
  }
}
