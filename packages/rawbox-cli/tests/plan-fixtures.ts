import { stripVTControlCharacters } from 'node:util';

import { parseConfig, validateWorkflowType, type Workflow } from '@rawbox/runner';

import type { ReportLine } from '../src/utils/report.js';
import { FAKE_PLUGIN } from './fake-plugin.js';

// ---------------------------------------------------------------------------
// Authored documents for the planner tests, parsed and validated in memory, and
// the planners' reports as plain text
// ---------------------------------------------------------------------------

export function parseYaml(yaml: string): unknown {
  return parseConfig(yaml, 'main.yaml')._unsafeUnwrap();
}

/** A schema-valid workflow from its YAML; throws when it is not one. */
export function workflowFrom(yaml: string): Workflow {
  return validateWorkflowType(parseYaml(yaml), 'main.yaml')._unsafeUnwrap();
}

export interface WorkflowParts {
  name?: string;
  /** `storage.defaultStrategy`, as a YAML flow mapping. */
  strategy?: string;
  /** Entries of `storage.keys`, each as `key: <flow value>`. */
  keyList?: readonly string[];
  /** Entries of `steps`, each as a YAML flow mapping. */
  stepList?: readonly string[];
  /** Any other top-level lines. */
  extra?: string;
}

export function workflowYaml(parts: WorkflowParts = {}): string {
  const keyList = parts.keyList ?? ['sleep_ms: { seed: 500 }'];
  const stepList = parts.stepList ?? [SLEEP_STEP];
  return [
    'kind: Workflow',
    'formatVersion: "1.0"',
    `name: ${parts.name ?? 'sleep-workflow'}`,
    ...(parts.extra ? [parts.extra] : []),
    'storage:',
    `  defaultStrategy: ${parts.strategy ?? '{ name: lmdb-kv, valueSizeMax: 1900 }'}`,
    ...(keyList.length > 0 ? ['  keys:', ...keyList.map((entry) => `    ${entry}`)] : []),
    ...(stepList.length > 0 ? ['steps:', ...stepList.map((step) => `  - ${step}`)] : ['steps: []']),
  ].join('\n');
}

/** One step of the fake plugin, as a YAML flow mapping. */
export function fakeStep(operation: string, fields: string, specifier = '^1.0.0'): string {
  return `{ plugin: ${FAKE_PLUGIN}, specifier: "${specifier}", operation: ${operation}, ${fields} }`;
}

export const SLEEP_STEP = fakeStep(
  'time/sleep',
  'label: sleep, inputs: { ms: sleep_ms }, outputs: { timestamp: slept_at }',
);

/** A report's lines as `<level>: <text>`, uncoloured. */
export function textOf(lineList: readonly ReportLine[]): string[] {
  return lineList.map(({ level, text }) => `${level}: ${stripVTControlCharacters(text)}`);
}
