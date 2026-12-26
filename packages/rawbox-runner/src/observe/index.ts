/**
 * `@rawbox/runner/observe`: reading what runs left behind — registry entry
 * types, crash classification and the NDJSON logs. Read-only, and separate from
 * the main entry point: nothing that executes a workflow imports it.
 */

export { classifyDisplayStatus } from './classify.js';
export {
  EXPLAIN_DEFAULT_DEPTH,
  explainStep,
  type ExplainStepOptions,
  type ExplainStepTarget,
} from './explain.js';
export {
  NOT_EXPANDED,
  STEP_NOT_FOUND,
  UNKNOWN_SOURCE,
  type ExplainedInput,
  type ExplainedStep,
  type InputSource,
  type KeyKind,
  type NotExpandedReason,
  type SeedSource,
  type StepExplanation,
  type StepNotFound,
  type StepNotFoundReason,
  type StepSource,
  type UnknownSource,
  type UnknownSourceReason,
} from './explain-types.js';
export { formatDurationMs } from './format.js';
export {
  HEALTH_VERDICT,
  type CurrentStep,
  type HealthVerdict,
  type RunHealth,
  type WorkflowHealth,
} from './health-rules.js';
export {
  readWorkspaceHealth,
  type WorkspaceHealth,
  type WorkspaceHealthOptions,
  type WorkspaceHealthTarget,
} from './health.js';
export { MISSING_EVIDENCE, type KeyHealth, type MissingEvidence } from './key-freshness.js';
export {
  initTailState,
  parseSince,
  readAllMerged,
  readNewEvents,
  sortMerged,
  type LogSource,
  type MergedEvent,
  type TailState,
} from './log-merge.js';
export {
  INITIAL_SEGMENT_CURSOR,
  listLogSegments,
  readNewSegmentBytes,
  type SegmentCursor,
} from './log-segments.js';
export {
  createLatestRunSummarizer,
  summarizeRunLog,
  type RunLogSummary,
  type SummarizeLatestRun,
} from './log-summary.js';
export {
  listRegistryEntries,
  parseRegistryEntry,
  readRegistryEntry,
  registryFilePathFor,
  runsDirFor,
} from './registry-read.js';
export {
  DISPLAY_STATUS,
  RUN_REGISTRY_FORMAT,
  RUN_STATUS,
  RunRegistryEntry,
  isTerminalStatus,
  type DisplayStatus,
  type RunStatus,
} from './types.js';
export { listWorkflowRuns, type RecordedRun, type WorkflowRunsQuery } from './workflow-runs.js';
