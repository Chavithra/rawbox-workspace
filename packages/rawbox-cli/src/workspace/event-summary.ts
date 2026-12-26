/**
 * One NDJSON run-log event reduced to the single line `workspace logs`
 * prints after the workflow prefix. Events come straight from a log file, so
 * every field is checked rather than trusted.
 */

import { isPlainObject } from '@rawbox/runner';

type EventRecord = Record<string, unknown>;

/** `HH:MM:SS.mmm` out of an ISO-8601 UTC instant — a plain substring, since `ts` is always that shape. */
export function clockOf(tsIso: string): string {
  if (tsIso.length >= 23) {
    return tsIso.slice(11, 23);
  }
  const parsed = new Date(tsIso);
  return Number.isNaN(parsed.getTime()) ? '??:??:??.???' : parsed.toISOString().slice(11, 23);
}

export function stepLabelOf(step: unknown): string {
  if (!isPlainObject(step)) {
    return '?';
  }
  if (typeof step['label'] === 'string') {
    return step['label'];
  }
  return typeof step['index'] === 'number' ? `step-${step['index']}` : '?';
}

export function errorMessageOf(errorField: unknown): string | undefined {
  if (!isPlainObject(errorField)) {
    return undefined;
  }
  const message = errorField['message'];
  return typeof message === 'string' ? message : undefined;
}

/** Longest value shown on a line, before the ellipsis. */
const VALUE_MAX = 200;

/** A logged value as one line of compact JSON, cut to {@link VALUE_MAX}. */
function compactJson(value: unknown): string {
  // JSON leaves these raw, and some terminals and pagers break lines on them.
  const text = JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  if (text.length <= VALUE_MAX) {
    return text;
  }
  // Never between the two halves of a surrogate pair.
  const end = /[\ud800-\udbff]/.test(text.charAt(VALUE_MAX - 1)) ? VALUE_MAX - 1 : VALUE_MAX;
  return `${text.slice(0, end)}…`;
}

/** `name=<json>` for each of the event's fields that is present. */
function valueParts(event: EventRecord, nameList: readonly string[]): string[] {
  return nameList
    .filter((name) => event[name] !== undefined)
    .map((name) => `${name}=${compactJson(event[name])}`);
}

function onOneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

/** The `<n>ms` and `error="…"` parts `run.end` and `step.end` share, in that order. */
function durationAndErrorParts(event: EventRecord): string[] {
  const partList: string[] = [];
  if (typeof event['duration_ms'] === 'number') {
    partList.push(`${event['duration_ms']}ms`);
  }
  const message = errorMessageOf(event['error']);
  if (message !== undefined) {
    partList.push(`error="${message}"`);
  }
  return partList;
}

function summarizeRunEnd(event: EventRecord): string {
  const total = event['steps_total'];
  const failed = event['steps_failed'];
  const partList = [`outcome=${event['outcome'] ?? '?'}`];
  if (typeof total === 'number') {
    partList.push(`steps=${total - (typeof failed === 'number' ? failed : 0)}/${total}`);
  }
  return `run.end ${[...partList, ...durationAndErrorParts(event)].join(' ')}`;
}

function summarizeStepStart(event: EventRecord, verbose: boolean): string {
  const partList = [stepLabelOf(event['step']), ...(verbose ? valueParts(event, ['input']) : [])];
  return `step.start ${partList.join(' ')}`;
}

function summarizeStepEnd(event: EventRecord, verbose: boolean): string {
  const partList = [
    stepLabelOf(event['step']),
    `outcome=${event['outcome'] ?? '?'}`,
    ...durationAndErrorParts(event),
    ...(verbose ? valueParts(event, ['output', 'error']) : []),
  ];
  return `step.end ${partList.join(' ')}`;
}

function summarizeLog(event: EventRecord): string {
  const data = event['data'] === undefined ? '' : ` ${compactJson(event['data'])}`;
  return onOneLine(`log[${event['level'] ?? '?'}] ${event['message'] ?? ''}`) + data;
}

function summarizeStepProgress(event: EventRecord): string {
  const partList = ['step.progress'];
  if (event['step'] !== undefined) {
    partList.push(stepLabelOf(event['step']));
  }
  if (typeof event['message'] === 'string') {
    partList.push(event['message']);
  }
  if (event['data'] !== undefined) {
    partList.push(compactJson(event['data']));
  }
  return onOneLine(partList.join(' '));
}

function summarizeBootstrapError(event: EventRecord): string {
  const message = typeof event['message'] === 'string' ? event['message'].split('\n')[0] : '';
  return `bootstrap.error stage=${event['stage'] ?? '?'} ${message}`;
}

const SUMMARY_BY_KIND: Readonly<Record<string, (event: EventRecord, verbose: boolean) => string>> = {
  'run.start': () => 'run.start',
  'run.plan': ({ steps }) => `run.plan steps=${Array.isArray(steps) ? steps.length : '?'}`,
  'run.end': summarizeRunEnd,
  'step.start': summarizeStepStart,
  'step.end': summarizeStepEnd,
  'storage.seed': (event) =>
    `storage.seed keys=${event['key_count'] ?? '?'} writes=${event['seed_count'] ?? '?'}`,
  'bootstrap.error': summarizeBootstrapError,
  'step.progress': summarizeStepProgress,
  log: summarizeLog,
};

/** `verbose` adds the values a step read, wrote and failed with. */
export function summarizeEvent(event: EventRecord, verbose = false): string {
  const kind = typeof event['event'] === 'string' ? event['event'] : 'unknown';
  // An own-property check: a log line naming `constructor` must stay an unknown kind.
  const summarize = Object.hasOwn(SUMMARY_BY_KIND, kind) ? SUMMARY_BY_KIND[kind] : undefined;
  return summarize === undefined ? kind : summarize(event, verbose);
}
