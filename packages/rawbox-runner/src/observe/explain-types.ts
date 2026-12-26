/** What `explainStep` answers. Plain data: `runs explain --output json` prints it as it is. */

import type { Outcome } from '../events/event-types.js';

/** Why the source of an input cannot be told. */
export const UNKNOWN_SOURCE = {
  /** The key is a queue. Queues are not traced. */
  QUEUE: 'queue',
  /** Neither the store nor a workflow document says whether the key is a queue. */
  KEY_KIND_UNKNOWN: 'key-kind-unknown',
  /** The log of the reading or the writing run does not say which step uses which key. */
  NO_RUN_PLAN: 'no-run-plan',
  /** The workflow that owns the key has no recorded run that started before the read. */
  OWNER_RUN_NOT_FOUND: 'owner-run-not-found',
  /** No log that remains shows a write. */
  NEVER_WRITTEN: 'never-written',
  /** Rotation deleted the part of the log that may hold the write. */
  LOG_TRIMMED: 'log-trimmed',
  LOG_UNREADABLE: 'log-unreadable',
  /** A line that is not an event may hide the write. */
  LOG_DAMAGED: 'log-damaged',
  /** `logs.steps: off`: a step may have written the key unseen. */
  NO_STEP_EVENTS: 'no-step-events',
  /** The log lacks events of steps that did run, and one of them may show the write. */
  LOG_INCOMPLETE: 'log-incomplete',
  /** Several writes are possible, and the logs hold no value to choose one by. */
  VALUES_NOT_RECORDED: 'values-not-recorded',
  /** Every write that could have been read wrote another value. */
  VALUE_MISMATCH: 'value-mismatch',
} as const;

export type UnknownSourceReason = (typeof UNKNOWN_SOURCE)[keyof typeof UNKNOWN_SOURCE];

/** Why a step is named without its inputs. */
export const NOT_EXPANDED = {
  DEPTH_LIMIT: 'depth-limit',
  /** The step (workflow and index) is already on the path from the explained one. */
  ALREADY_ON_PATH: 'already-on-path',
} as const;

export type NotExpandedReason = (typeof NOT_EXPANDED)[keyof typeof NOT_EXPANDED];

/** Whether a key is a queue, and what says so. */
export type KeyKind =
  | {
      readonly kind: 'plain' | 'queue';
      /**
       * `storage`: how the key is laid out in the store. `workflow-document`: what
       * the documents declare now, which may have changed since the run.
       */
      readonly from: 'storage' | 'workflow-document';
    }
  | { readonly kind: 'unknown' };

/**
 * Links rest on timestamps and values logged by separate processes, so each is
 * marked `inferred`.
 */
interface InferredLink {
  readonly inferred: true;
  /** Whether the log holds the written value and it equals the one read. */
  readonly valueConfirmed: boolean;
  /** Another write the step may have read instead is not ruled out. */
  readonly ambiguous?: true;
}

export interface StepSource extends InferredLink {
  readonly kind: 'step';
  /** When the step ended. Its outputs were committed just after. */
  readonly writtenAt: string;
  /** `error`: an `errors:` binding, written because the step failed. */
  readonly binding: 'output' | 'error';
  readonly field: string;
  readonly step: ExplainedStep;
}

export interface SeedSource extends InferredLink {
  readonly kind: 'seed';
  readonly runId: string;
  readonly seededAt: string;
}

export interface UnknownSource {
  readonly kind: 'unknown';
  readonly reason: UnknownSourceReason;
  /** The run whose log is the reason. */
  readonly runId?: string;
  /** Why that log could not be read. */
  readonly error?: string;
}

export type InputSource = StepSource | SeedSource | UnknownSource;

export interface ExplainedInput {
  readonly field: string;
  /** `workflow:key`. Absent when the log has no `run.plan`. */
  readonly key?: string;
  readonly keyKind?: KeyKind;
  /** Absent when the log does not record it. */
  readonly value?: unknown;
  readonly source: InputSource;
}

/** One execution of one step. */
export interface ExplainedStep {
  readonly workflow: string;
  readonly runId: string;
  readonly index: number;
  readonly iteration: number;
  readonly label?: string;
  readonly operation?: string;
  /** Computed from its end when rotation deleted its start. */
  readonly startedAt: string;
  /** Absent, like `durationMs`, when the log does not show the step's end. */
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly outcome: Outcome | 'unfinished';
  /** Absent when there is none, or the log does not record it. */
  readonly output?: Readonly<Record<string, unknown>>;
  readonly error?: Readonly<Record<string, unknown>>;
  /** Present when the step has inputs that are not listed. */
  readonly notExpanded?: NotExpandedReason;
  /** Absent exactly when `notExpanded` is present. */
  readonly inputList?: readonly ExplainedInput[];
}

export interface StepExplanation {
  readonly workspace: string;
  /** How many steps deep inputs are listed, the explained one included. */
  readonly depth: number;
  readonly step: ExplainedStep;
}

/** Why there is no execution to explain. */
export const STEP_NOT_FOUND = {
  /** The run has no step of that label or index. */
  NO_SUCH_STEP: 'no-such-step',
  /** The step is in the plan of the run, which never reached it. */
  NEVER_RAN: 'never-ran',
  /** The step ran, but not that many times. */
  NO_SUCH_ITERATION: 'no-such-iteration',
  NO_STEP_EVENTS: 'no-step-events',
  LOG_TRIMMED: 'log-trimmed',
  /** No line shows it, but one that cannot be read may have. */
  LOG_DAMAGED: 'log-damaged',
  LOG_UNREADABLE: 'log-unreadable',
} as const;

export type StepNotFoundReason = (typeof STEP_NOT_FOUND)[keyof typeof STEP_NOT_FOUND];

export interface StepNotFound {
  readonly reason: StepNotFoundReason;
  /** The reason as a sentence, for a human. */
  readonly message: string;
}
