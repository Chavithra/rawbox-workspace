import * as p from '@clack/prompts';
import pc from 'picocolors';

// ---------------------------------------------------------------------------
// Report lines
//
// `workflow verify`, `workspace verify` and `plugin info` decide what to say in
// pure functions that return lines, and print them here. A line carries its
// level rather than its colour for errors, so "did this report find a problem"
// is answered by the report itself and not by what was printed.
// ---------------------------------------------------------------------------

/** One line of a command's report; `level` is the `@clack/prompts` log call it goes through. */
export interface ReportLine {
  readonly level: 'error' | 'warn' | 'info' | 'step' | 'message';
  readonly text: string;
}

export function reportLine(level: ReportLine['level'], text: string): ReportLine {
  return { level, text };
}

/** `textList` as lines of one level, in order. */
export function reportLines(level: ReportLine['level'], textList: readonly string[]): ReportLine[] {
  return textList.map((text) => reportLine(level, text));
}

export function printReportLines(lineList: readonly ReportLine[]): void {
  for (const { level, text } of lineList) {
    p.log[level](level === 'error' ? pc.red(text) : text);
  }
}

export interface PassedReport<T> {
  readonly passed: true;
  readonly lineList: readonly ReportLine[];
  readonly value: T;
}

export interface FailedReport {
  readonly passed: false;
  readonly lineList: readonly ReportLine[];
}

/** What one stage of a command found: the lines to print and, when it passed, what the next stage needs. */
export type StageReport<T> = PassedReport<T> | FailedReport;

export function passed<T>(value: T, lineList: readonly ReportLine[] = []): PassedReport<T> {
  return { passed: true, lineList, value };
}

/** A failed stage; `lineList` is what it had already reported before the problems. */
export function failed(
  problemList: readonly string[],
  lineList: readonly ReportLine[] = [],
): FailedReport {
  return { passed: false, lineList: [...lineList, ...reportLines('error', problemList)] };
}
