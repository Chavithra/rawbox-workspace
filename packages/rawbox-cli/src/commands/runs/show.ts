/**
 * `runs show <run-id>` — the registry entry plus a short summary derived from
 * its NDJSON log: event counts, the last event, the last error
 * (OBSERVABILITY.md, "CLI surfaces").
 */

import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  classifyDisplayStatus,
  formatDurationMs,
  summarizeRunLog,
  type RunLogSummary,
  type DisplayStatus,
  type RunRegistryEntry,
} from '@rawbox/runner/observe';
import { colourStatus, formatAge } from '../../runs/format.js';
import type { ProbeFn } from '@rawbox/runner';
import { probeProcess } from '@rawbox/runner';
import { loadRunEntry } from '../../runs/scan.js';
import type { ExitCode } from '../../utils/exit.js';

interface RunsShowOptions {
  output?: 'text' | 'json';
  probe?: ProbeFn;
  cwd?: string;
}

export async function runsShowCommand(
  runId: string,
  options: RunsShowOptions = {},
): Promise<ExitCode> {
  const cwd = options.cwd ?? process.cwd();
  const probe = options.probe ?? probeProcess;

  const entryResult = await loadRunEntry(runId, cwd);
  if (entryResult.isErr()) {
    p.log.error(pc.red(entryResult.error));
    return 1;
  }
  const entry = entryResult.value;

  const displayStatus = classifyDisplayStatus(entry, probe);
  const summary = await summarizeRunLog(entry.log_path, entry.error_log_path);

  if (options.output === 'json') {
    console.log(JSON.stringify({ entry: { ...entry, displayStatus }, summary }, null, 2));
    return 0;
  }

  printEntry(entry, displayStatus);
  console.log('');
  printLogSummary(summary);
  return 0;
}

function printEntry(entry: RunRegistryEntry, displayStatus: DisplayStatus): void {
  console.log(`run           ${entry.run_id}`);
  console.log(`workspace     ${entry.workspace}`);
  console.log(`workflow      ${entry.workflow}`);
  console.log(`status        ${colourStatus(displayStatus)}`);
  console.log(`started       ${entry.started_at} (${formatAge(entry.started_at)} ago)`);
  if (entry.ended_at !== undefined) {
    console.log(`ended         ${entry.ended_at}`);
  }
  if (entry.duration_ms !== undefined) {
    console.log(`duration      ${formatDurationMs(entry.duration_ms)}`);
  }
  if (entry.steps_total !== undefined) {
    console.log(`steps         ${entry.steps_total - (entry.steps_failed ?? 0)}/${entry.steps_total} ok`);
  }
  console.log(`pid           ${entry.pid}`);
  console.log(`log           ${entry.log_path}`);
  console.log(`error log     ${entry.error_log_path}`);
  if (entry.error !== undefined) {
    console.log(pc.red(`error         ${entry.error.message}`));
  }
}

function printLogSummary(summary: RunLogSummary): void {
  console.log(`log events    ${summary.totalEvents} total${summary.readable ? '' : ' (log not readable)'}`);
  for (const [kind, count] of Object.entries(summary.eventCounts)) {
    console.log(`  ${kind.padEnd(18)} ${count}`);
  }
  if (summary.lastEvent !== undefined) {
    console.log(`last event    ${JSON.stringify(summary.lastEvent)}`);
  }
  if (summary.lastError !== undefined) {
    console.log(pc.red(`last error    ${summary.lastError.message}`));
  }
}
