import { DOCUMENT_KIND, FORMAT_VERSION } from '@rawbox/runner';
import {
  DEFAULT_STORAGE_STRATEGY,
  renderAnnotatedYaml,
} from './scaffold-yaml.js';

export const MULTI_PROCESS_WORKFLOW_PATHS = [
  './workflows/producer.workflow.yaml',
  './workflows/guard.workflow.yaml',
] as const;

export interface MultiProcessWorkflowOptions {
  /** Path as it appears in `workflowPathList`, used in the header's commands. */
  relativePath: string;
  /** Package name declared on each step's `plugin:`. */
  pluginPackage: string;
  /** npm dependency specifier declared on each step's `specifier:`. */
  pluginSpecifier: string;
}

/**
 * Multi-process example (1/2): increments `reading` once per second and owns
 * the key so sibling workflows can observe it read-only.
 */
export function renderProducerWorkflowDocument(
  options: MultiProcessWorkflowOptions,
): string {
  const { relativePath, pluginPackage, pluginSpecifier } = options;

  return renderAnnotatedYaml(
    {
      kind: DOCUMENT_KIND.WORKFLOW,
      formatVersion: FORMAT_VERSION,
      name: 'producer',
      description:
        'Multi-process example (1/2): increments reading every second and writes it to shared storage.',
      storage: {
        defaultStrategy: { ...DEFAULT_STORAGE_STRATEGY },
        keys: {
          reading: { seed: 0, maxAgeMs: 4000 },
          tick_ms: { seed: 1000 },
          last_tick_at: { seed: 0 },
          log_level: { seed: 'info' },
          log_msg: { seed: 'reading' },
          label_tick: { seed: 'tick' },
        },
      },
      steps: [
        {
          label: 'tick',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'value-ops/increment',
          inputs: { value: 'reading' },
          outputs: { value: 'reading' },
          errors: { message: 'increment_error' },
        },
        {
          label: 'announce',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'observability/log',
          inputs: { level: 'log_level', message: 'log_msg', data: 'reading' },
          outputs: { timestamp: 'announced_at' },
        },
        {
          label: 'throttle',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'time/workflow-throttle',
          inputs: { ms: 'tick_ms', lastTimestamp: 'last_tick_at' },
          outputs: { timestamp: 'last_tick_at', throttledMs: 'throttled_ms' },
          errors: { message: 'throttle_error' },
        },
        {
          label: 'loop',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'control-flow/jump',
          inputs: { label: 'label_tick' },
          errors: { message: 'jump_error' },
        },
      ],
    },
    `Rawbox workflow — format v${FORMAT_VERSION} (multi-process example 1/2).\n` +
      `\n` +
      `Producer owns \`reading\` and increments it every second in an infinite loop.\n` +
      `Start this workflow before \`guard\` so \`producer:reading\` exists in shared\n` +
      `storage before the first cross-workflow read.\n` +
      `\n` +
      `Check changes with:\n` +
      `  npx rawbox-cli workflow verify ${relativePath}\n` +
      `\n` +
      `Stop cleanly with Ctrl-C / SIGTERM (recorded as \`interrupted\`). After a\n` +
      `hard crash (SIGKILL), continue from the last checkpoint without resetting\n` +
      `\`reading\` to its seed:\n` +
      `  npx rawbox-cli run ${relativePath} --resume <run-id>`,
    [
      {
        path: ['storage', 'keys', 'reading'],
        inline: 'single-writer key; maxAgeMs lets `workspace health` detect stalls',
      },
      {
        path: ['steps', 0],
        before:
          'Reads and writes the same key (`reading`) so the counter accumulates\n' +
          'across loop iterations. Fresh runs reset it to the seed; `--resume` skips\n' +
          'seeding and continues from the checkpoint.',
        spaceBefore: false,
      },
      { path: ['steps', 0, 'specifier'], quote: true },
      { path: ['steps', 1, 'specifier'], quote: true },
      { path: ['steps', 2, 'specifier'], quote: true },
      { path: ['steps', 3, 'specifier'], quote: true },
      {
        path: ['steps', 3],
        before:
          'Control-flow steps steer execution and never declare `outputs:`.',
      },
    ],
  );
}

/**
 * Multi-process example (2/2): cross-reads `producer:reading`, compares it
 * against a seeded `threshold`, owns `alarm_active`, and logs a warning on
 * breach.
 */
export function renderGuardWorkflowDocument(
  options: MultiProcessWorkflowOptions,
): string {
  const { relativePath, pluginPackage, pluginSpecifier } = options;

  return renderAnnotatedYaml(
    {
      kind: DOCUMENT_KIND.WORKFLOW,
      formatVersion: FORMAT_VERSION,
      name: 'guard',
      description:
        'Multi-process example (2/2): watches producer:reading and raises an alarm when it exceeds threshold.',
      storage: {
        defaultStrategy: { ...DEFAULT_STORAGE_STRATEGY },
        keys: {
          reading: { workflow: 'producer' },
          threshold: { seed: 5 },
          op_gt: { seed: 'gt' },
          alarm_active: { seed: false, maxAgeMs: 4000 },
          check_ms: { seed: 1000 },
          last_check_at: { seed: 0 },
          warn_level: { seed: 'warn' },
          alarm_msg: { seed: 'Threshold exceeded' },
          label_alarm: { seed: 'raise-alarm' },
          label_throttle: { seed: 'throttle' },
          label_loop: { seed: 'check' },
        },
      },
      steps: [
        {
          label: 'check',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'value-ops/compare',
          inputs: { a: 'reading', b: 'threshold', operator: 'op_gt' },
          outputs: { result: 'alarm_active' },
          errors: { message: 'compare_error' },
        },
        {
          label: 'decide',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'control-flow/branch',
          inputs: {
            condition: 'alarm_active',
            thenLabel: 'label_alarm',
            elseLabel: 'label_throttle',
          },
          errors: { message: 'branch_error' },
        },
        {
          label: 'raise-alarm',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'observability/log',
          inputs: { level: 'warn_level', message: 'alarm_msg', data: 'reading' },
          outputs: { timestamp: 'last_alarm_at' },
        },
        {
          label: 'throttle',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'time/workflow-throttle',
          inputs: { ms: 'check_ms', lastTimestamp: 'last_check_at' },
          outputs: { timestamp: 'last_check_at', throttledMs: 'throttled_ms' },
          errors: { message: 'throttle_error' },
        },
        {
          label: 'loop',
          plugin: pluginPackage,
          specifier: pluginSpecifier,
          operation: 'control-flow/jump',
          inputs: { label: 'label_loop' },
          errors: { message: 'jump_error' },
        },
      ],
    },
    `Rawbox workflow — format v${FORMAT_VERSION} (multi-process example 2/2).\n` +
      `\n` +
      `Guard reads \`producer:reading\` across workflow boundaries, compares it\n` +
      `against \`threshold\`, writes \`alarm_active\`, and logs a warning on breach.\n` +
      `\n` +
      `Check changes with:\n` +
      `  npx rawbox-cli workflow verify ${relativePath}\n` +
      `\n` +
      `Override a seed for one run without editing this file:\n` +
      `  npx rawbox-cli run ${relativePath} --seed threshold=2\n` +
      `\n` +
      `Trace any branch decision back across both workflows:\n` +
      `  npx rawbox-cli runs explain <guard-run-id> decide`,
    [
      {
        path: ['storage', 'keys', 'reading'],
        inline: 'cross-workflow read: owned by `producer` (no seed, no maxAgeMs, never written here)',
      },
      {
        path: ['storage', 'keys', 'alarm_active'],
        inline: 'owned by `guard`; maxAgeMs lets `workspace health` detect stalls',
      },
      {
        path: ['steps', 0],
        before:
          'Compares the live `producer:reading` value against this workflow\'s seeded\n' +
          '`threshold` and updates `alarm_active`.',
        spaceBefore: false,
      },
      { path: ['steps', 0, 'specifier'], quote: true },
      { path: ['steps', 1, 'specifier'], quote: true },
      { path: ['steps', 2, 'specifier'], quote: true },
      { path: ['steps', 3, 'specifier'], quote: true },
      { path: ['steps', 4, 'specifier'], quote: true },
      {
        path: ['steps', 1],
        before:
          'Control-flow steps steer execution and never declare `outputs:`. Run\n' +
          '`rawbox-cli runs explain <guard-run-id> decide` to trace `condition` back\n' +
          'to `producer:reading` and `threshold`.',
      },
    ],
  );
}
