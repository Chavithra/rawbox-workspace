/**
 * The public surface of `@rawbox/runner`: what `@rawbox/cli` uses, what the
 * README documents, and the types their signatures name. A symbol nobody
 * outside this package needs is left off, so that it can change freely.
 */

// --- Documents -----------------------------------------------------------------
export { ResolvedStep, Step } from './workflow/step-types.js';
export {
  DOCUMENT_KIND,
  FORMAT_VERSION,
  ResolvedWorkflow,
  Storage,
  Workflow,
} from './workflow/workflow-types.js';
export { parseConfig } from './utils/config.js';
export { isPlainObject } from './utils/guards.js';
export { loadWorkflowFile, type WorkflowLoadFailure } from './workflow/load-workflow.js';
// Every per-key rule is expressed against this one reading of `storage.keys`.
export { boxStorageFor, resolveKeyTable, type ResolvedStorageKey } from './workflow/key-table.js';

// --- Validation and resolution ---------------------------------------------------
export {
  collectBoundStorageKeyList,
  collectBoundStorageKeys,
  collectStorageBindingList,
  collectTimeoutWarnings,
  formatValidationErrors,
  validateResolvedWorkflow,
  validateSeedData,
  validateStorageBoundaries,
  validateWorkflowType,
  type BoundStorageKey,
  type StorageBinding,
} from './workflow/validation.js';
export {
  resolveWorkflow,
  type LoadedPluginRef,
  type RegistryHashByDependency,
} from './workflow/resolver.js';

// --- Workspace documents ----------------------------------------------------------
export {
  RAWBOX_DOT_FOLDER,
  Workspace,
  resolveTargetFolder,
  workspaceKindError,
} from './workspace/workspace-types.js';
export { resolveWorkspaceWorkflowPath } from './workspace/workflow-path.js';
export {
  discoverWorkspace,
  findWorkspaceDocumentIn,
  type WorkspaceDiscovery,
} from './workspace/discovery.js';
export {
  BackendConnection,
  BackendMap,
  collectBackendEnvProblems,
  collectBackendReferenceList,
  collectUnknownBackendProblems,
  resolveBackendConnection,
  type BackendReference,
} from './workspace/backends.js';
export {
  SeedOverrideMap,
  applySeedOverrides,
  collectSeedOverridePathProblems,
  formatSeedOverridePathProblems,
  seedOverrideLayerFor,
  summarizeAppliedSeedOverrides,
  type SeedOverrideApplication,
  type SeedOverrideLayer,
} from './workspace/seed-overrides.js';
export {
  DEFAULT_PRUNE_KEEP,
  collectLogRotationProblems,
  resolveLogsConfig,
  type LogsOverride,
  type ResolvedLogPrune,
  type ResolvedLogRotate,
  type ResolvedLogsConfig,
} from './workspace/logs.js';
// The naming scheme of log segments, shared by the writer and every reader.
export { segmentIndexListOf, segmentPathFor } from './workspace/log-segment-path.js';

// --- Plugins: envs, loading, locking ------------------------------------------------
export {
  DEPENDENCY_ENVS_DIRNAME,
  DEPENDENCY_ENV_HASH_PATTERN,
  DEPENDENCY_ENV_READY_FILENAME,
  DEPENDENCY_ENV_SETUP_LOCK_FILENAME,
  canonicalLockSpecifier,
  collectWorkflowDependencies,
  dependencyEnvHash,
  dependencyKey,
  groupDependencyEnvs,
  normalizeDependencySpecifier,
  resolveDependencyEnvDir,
  type DependencyEnvGroup,
  type PluginDependency,
} from './workflow/dependency-env.js';
export {
  findUnresolvedPlugins,
  loadPluginDependencies,
  type PluginDependencyLoadOptions,
  type PluginDependencyLoadResult,
  type PluginDependencyWarning,
  type SkippedPluginDependency,
} from './workflow/plugin-dependencies.js';
export {
  checkPluginSpecifier,
  formatSpecifierMismatchDetail,
  type SpecifierCheckResult,
} from './workflow/specifier-match.js';
export {
  contractRegistrySpecifier,
  loadPluginContractRegistry,
  type LoadPluginContractRegistryOptions,
  type LoadedPluginRegistry,
  type PluginRegistryLoadFailure,
} from './workflow/plugin-registry-loader.js';
export { resolveFrameworkPluginVersion } from './workflow/typebox-compat.js';
export { RAWBOX_LOCK_FILENAME, RawboxLock } from './workflow/lock-types.js';
export {
  lockWorkspacePlugins,
  lookupRawboxLockEntry,
  rawboxLockPath,
  readRawboxLock,
  resolvePluginLockEntries,
  verifyRawboxLock,
  writeRawboxLock,
  type LockWorkspacePluginsOptions,
  type LockWorkspacePluginsResult,
  type PluginLockResolveTarget,
  type ResolvedPluginLockEntry,
} from './workflow/lock.js';
export {
  loadAndValidateWorkflows,
  loadAndValidateWorkspace,
  resolveWorkspaceTargetFolder,
  setupDependencyEnv,
  setupWorkspace,
  type LoadedWorkflow,
  type ResolvedWorkspaceTargetFolder,
  type SetupOptions,
  type SetupWorkspaceResult,
} from './tool/setup-workspace.js';

// --- Running -------------------------------------------------------------------------
export {
  createRunId,
  isValidRunId,
  runWorkflowInstance,
  type RunConclusion,
  type RunWorkflowOptions,
  type WorkspaceSource,
} from './tool/run-workflow.js';
export {
  CHECKPOINT_FORMAT,
  checkpointLocationFor,
  parseRunCheckpoint,
  type CheckpointTarget,
  type RunCheckpoint,
} from './machine/checkpoint.js';
export type { WorkflowPhase, WorkflowRunSnapshot } from './machine/machine-types.js';
export {
  WorkflowRun,
  type WorkflowRunInput,
  type WorkflowRunOptions,
} from './machine/workflow-run.js';

// --- The run-event stream ---------------------------------------------------------------
export {
  BOOTSTRAP_STAGE,
  MemoryRunEventSink,
  OTEL_ATTRIBUTE,
  OTEL_METRIC,
  OUTCOME,
  RUN_EVENT,
  RUN_SPAN_NAME,
  RunEvent,
  RunEventStep,
  SEVERITY,
  STEP_DETAIL_LIST,
  Severity,
  createNdjsonFileSink,
  createNdjsonStdoutSink,
  createOtelSink,
  stepLabel,
  type NdjsonSinkOptions,
  type OtelSinkOptions,
  type RunEventSink,
  type SegmentRotationInfo,
  type StepDetail,
  type StepHandlerContextHandle,
} from './events/index.js';

// --- File and process primitives shared with the CLI's run registry -----------------------
export { writeFileAtomicSync } from './utils/atomic-write.js';
export {
  acquireFileLock,
  releaseFileLock,
  waitForFileLockRelease,
  withFileLock,
  type AcquireFileLockOptions,
  type AcquireFileLockResult,
  type StaleLockRecovery,
  type WaitForFileLockOptions,
  type WaitForFileLockResult,
} from './utils/file-lock.js';
export {
  START_TIME_TOLERANCE_MS,
  getProcessStartedAtMs,
  isProcessAlive,
  probeProcess,
  startTimesMatch,
  type ProbeFn,
  type ProcessProbe,
} from './utils/pid-probe.js';
