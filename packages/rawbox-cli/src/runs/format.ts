/**
 * Small, dependency-free rendering helpers shared by the `runs` command
 * group — durations, ages and a plain aligned table. Kept separate from
 * `render/terminal-sink.ts` (the run-event stream's own renderer): these
 * commands render registry entries and log summaries, never a `RunEvent`.
 */

import { stripVTControlCharacters } from 'node:util';

import pc from 'picocolors';

import { DISPLAY_STATUS, formatDurationMs, type DisplayStatus } from '@rawbox/runner/observe';

/** `512B`, `1.5KB`, `3.0MB` — one decimal above a kilobyte, capped at megabytes. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Formats a run's step counts as `ok/total`, or `-` when either count is absent. */
export function stepsCell(okCount: number | undefined, total: number | undefined): string {
  if (okCount === undefined || total === undefined) {
    return '-';
  }
  return `${okCount}/${total}`;
}

/** How long ago `sinceIso` was, rendered with {@link formatDurationMs}. `?` for an unparseable instant. */
export function formatAge(sinceIso: string, nowMs: number = Date.now()): string {
  const sinceMs = Date.parse(sinceIso);
  if (Number.isNaN(sinceMs)) {
    return '?';
  }
  return formatDurationMs(Math.max(0, nowMs - sinceMs));
}

/** Colours a display status for a TTY; identity function's worth of a no-op for `--output json`, which never calls this. */
export function colourStatus(status: DisplayStatus): string {
  switch (status) {
    case DISPLAY_STATUS.OK:
      return pc.green(status);
    case DISPLAY_STATUS.ERROR:
    case DISPLAY_STATUS.BOOTSTRAP_FAILED:
    case DISPLAY_STATUS.CRASHED:
      return pc.red(status);
    case DISPLAY_STATUS.RUNNING:
      return pc.cyan(status);
    case DISPLAY_STATUS.BOOTSTRAPPING:
      return pc.yellow(status);
    case DISPLAY_STATUS.INTERRUPTED:
      // An operator stop: terminal but neither good news (green) nor an alarm
      // (red) — dimmed yellow, distinct from the bright-yellow transitional
      // `bootstrapping`.
      return pc.dim(pc.yellow(status));
    default:
      return status;
  }
}

/**
 * Renders `rows` (each row's cells already stringified, `rows[0]` the
 * header) as a plain space-padded table, one line per row, columns aligned
 * to the widest cell — no box-drawing characters, so it stays easy to `grep`.
 */
export function renderTable(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) {
    return '';
  }
  const columnCount = Math.max(...rows.map((row) => row.length));
  const widthList = Array.from({ length: columnCount }, (_unused, columnIndex) =>
    Math.max(...rows.map((row) => stripVTControlCharacters(row[columnIndex] ?? '').length)),
  );

  return rows
    .map((row) =>
      row
        .map((cell, columnIndex) => padCell(cell, widthList[columnIndex] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

/** Right-pads `cell` to `width`, accounting for ANSI escape codes that add no visible width. */
function padCell(cell: string, width: number): string {
  const visibleLength = stripVTControlCharacters(cell).length;
  return cell + ' '.repeat(Math.max(0, width - visibleLength));
}
