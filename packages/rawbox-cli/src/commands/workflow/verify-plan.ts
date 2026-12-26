import pc from 'picocolors';
import {
  DOCUMENT_KIND,
  RAWBOX_LOCK_FILENAME,
  applySeedOverrides,
  collectBackendEnvProblems,
  collectBackendReferenceList,
  collectLogRotationProblems,
  collectTimeoutWarnings,
  collectUnknownBackendProblems,
  formatSeedOverridePathProblems,
  formatSpecifierMismatchDetail,
  isPlainObject,
  resolveWorkflow,
  resolveWorkspaceWorkflowPath,
  seedOverrideLayerFor,
  summarizeAppliedSeedOverrides,
  validateSeedData,
  validateStorageBoundaries,
  verifyRawboxLock,
  type BackendMap,
  type BackendReference,
  type PluginDependency,
  type PluginRegistryLoadFailure,
  type RawboxLock,
  type RegistryHashByDependency,
  type ResolvedWorkflow,
  type SeedOverrideLayer,
  type Workflow,
  type WorkflowLoadFailure,
  type WorkspaceDiscovery,
} from '@rawbox/runner';
import type { ContractRegistryCache } from '@rawbox/plugin/core';
import { budgetForWorkflow, formatWorkflowBudgetLines } from '../../utils/budget-report.js';
import {
  failed,
  passed,
  reportLine,
  reportLines,
  type ReportLine,
  type StageReport,
} from '../../utils/report.js';
import { describeSearchedDirectories } from '../../workspace/discovery-messages.js';

// ---------------------------------------------------------------------------
// What `workflow verify` checks and says, stage by stage
//
// Nothing here reads a file, the environment or the clock: `verify.ts` loads
// what each stage needs, prints its lines, and stops at the first stage that
// did not pass. The stages are separate because work that can be slow or can
// throw sits between them, and what is already known must be on screen by then.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

const SECTION_LIST = [
  { section: 'inputs', writeNoun: undefined },
  { section: 'outputs', writeNoun: 'output' },
  { section: 'errors', writeNoun: 'error' },
] as const;

function describeBindingViolations(
  where: string,
  binding: Record<string, unknown>,
  writeNoun: string | undefined,
): string[] {
  const problemList: string[] = [];

  if ('workspace' in binding) {
    problemList.push(
      `${where} declares a "workspace" property. Storage is always scoped to the ` +
        `workspace the workflow runs in, so no binding may name another workspace — ` +
        `remove it.`,
    );
  }
  if (writeNoun !== undefined && 'workflow' in binding) {
    problemList.push(
      `${where} declares a "workflow" property. A step may only write into its own ` +
        `workflow; only \`inputs:\` may name another workflow (a cross-workflow read). ` +
        `Remove "workflow" from this ${writeNoun} binding.`,
    );
  }

  return problemList;
}

function describeStepViolations(step: unknown, stepIndex: number): string[] {
  if (!isPlainObject(step)) {
    return [];
  }

  const stepName =
    typeof step.label === 'string' && step.label.length > 0
      ? `step "${step.label}" (steps[${stepIndex}])`
      : `steps[${stepIndex}]`;

  return SECTION_LIST.flatMap(({ section, writeNoun }) => {
    const record = step[section];
    return Object.entries(isPlainObject(record) ? record : {}).flatMap(([field, binding]) =>
      isPlainObject(binding)
        ? describeBindingViolations(`${stepName}: ${section} "${field}"`, binding, writeNoun)
        : [],
    );
  });
}

/**
 * The two storage-boundary mistakes in a raw document, each explained in the
 * vocabulary of FORMAT.md, "Bindings".
 *
 * The binding schemas reject both structurally, but as an opaque union mismatch
 * that never says the word "workspace". These files are authored by agents
 * iterating against this exact command, so the message has to name the rule.
 */
function describeBoundaryViolations(document: unknown): string[] {
  return isPlainObject(document) && Array.isArray(document.steps)
    ? document.steps.flatMap(describeStepViolations)
    : [];
}

/** Why a workflow document could not be used, one problem per entry. */
export function describeWorkflowLoadFailure(failure: WorkflowLoadFailure): string[] {
  if (failure.kind === 'unparsable') {
    return [failure.message];
  }
  return [
    `Workflow schema is invalid:\n${failure.message}`,
    ...describeBoundaryViolations(failure.document).map(
      (problem) => `Storage boundary violation: ${problem}`,
    ),
  ];
}

/**
 * What the workflow's `storage:` block can cost, from the *authored* document.
 *
 * The resolved model's `seedData` only carries seeded keys, so a total read
 * from it would drop a key declared with no `seed:`. No workspace is known at
 * this point, so a cross-workflow read cannot be said to belong to it or not.
 */
export function describeStorageBudget(workflow: Workflow): ReportLine[] {
  return [
    reportLine(
      'info',
      pc.cyan(
        'Storage budget (a figure to size a volume or container with, not a limit the store enforces):',
      ),
    ),
    ...reportLines('step', formatWorkflowBudgetLines(workflow, budgetForWorkflow(workflow))),
  ];
}

// ---------------------------------------------------------------------------
// The workspace
// ---------------------------------------------------------------------------

/**
 * What a workflow is verified against.
 *
 * The document's blocks are kept as written, not through the `Workspace`
 * schema: `workspace verify` is what validates that document, and this command
 * must not report a second document's schema errors.
 */
export interface WorkspaceContext {
  readonly name: string;
  readonly directory: string;
  /**
   * The workspace document, or `undefined` for a context synthesized by
   * `--workspace-name`, which has no document and so declares no block at all.
   */
  readonly file: string | undefined;
  readonly backends: BackendMap | undefined;
  /** Ids under `backends:` whose entry has no `connection:` string. */
  readonly malformedBackendIdList: readonly string[];
  readonly seedOverrides: unknown;
  readonly workflowPathList: unknown;
  readonly logs: unknown;
}

/** How a diagnostic names the workspace: its document, or its name when there is none. */
function workspaceSource(workspace: WorkspaceContext): string {
  return workspace.file ?? workspace.name;
}

/**
 * A missing workspace is a failure, not a pass with reduced coverage: without
 * one, most of what this command checks cannot run.
 */
export function describeMissingWorkspace(
  discovery: Extract<WorkspaceDiscovery, { kind: 'not-found' }>,
): string {
  return (
    `Verification could not be completed: no "kind: ${DOCUMENT_KIND.WORKSPACE}" ` +
    `document was found, so no workspace context is available. The workflow document ` +
    `itself is schema-valid, but without a workspace the following were NOT checked:\n` +
    `  - plugin resolution\n` +
    `  - operation existence against the contract registry\n` +
    `  - seed validation against contract input schemas\n` +
    `  - ${RAWBOX_LOCK_FILENAME} integrity\n` +
    `Directories searched:\n` +
    describeSearchedDirectories(discovery) +
    `\nPass --workspace <file> to verify against a specific workspace.\n` +
    `Or run without a workspace document at all: --workspace-name <name>.`
  );
}

/**
 * The `--workspace-name` context. `directory` is the workflow's own, as it is
 * for `run --workspace-name`, so both agree about where a lock file or an
 * installed plugin would live.
 */
export function synthesizeWorkspace(name: string, directory: string): StageReport<WorkspaceContext> {
  return passed(
    {
      name,
      directory,
      file: undefined,
      backends: undefined,
      malformedBackendIdList: [],
      seedOverrides: undefined,
      workflowPathList: undefined,
      logs: undefined,
    },
    [
      reportLine(
        'info',
        `state persisted under workspace ${pc.green(`"${name}"`)} — reruns ` +
          `with the same name share it.`,
      ),
      reportLine('info', `Verifying against synthesized (workspace-less) workspace: ${pc.green(name)}`),
    ],
  );
}

/** The usable entries of a `backends:` block, and the ids of the rest. */
function readBackends(
  block: unknown,
): Pick<WorkspaceContext, 'backends' | 'malformedBackendIdList'> {
  if (!isPlainObject(block)) {
    return { backends: undefined, malformedBackendIdList: [] };
  }

  const backends: BackendMap = {};
  const malformedBackendIdList: string[] = [];
  for (const [id, entry] of Object.entries(block)) {
    if (isPlainObject(entry) && typeof entry.connection === 'string') {
      backends[id] = { connection: entry.connection };
    } else {
      malformedBackendIdList.push(id);
    }
  }
  return { backends, malformedBackendIdList };
}

/** Whether a `workflowPathList` names the workflow, through the resolution every workspace path goes through. */
function listsWorkflow(
  workflowPathList: readonly unknown[],
  workspaceDirectory: string,
  absoluteWorkflowPath: string,
): boolean {
  return workflowPathList.some(
    (entry) =>
      typeof entry === 'string' &&
      resolveWorkspaceWorkflowPath(workspaceDirectory, entry) === absoluteWorkflowPath,
  );
}

/** The context a parsed workspace document provides. */
export function readWorkspaceDocument(input: {
  document: unknown;
  file: string;
  directory: string;
  absoluteWorkflowPath: string;
}): StageReport<WorkspaceContext> {
  const { file, directory, absoluteWorkflowPath } = input;
  // An empty or scalar document simply has no fields to read.
  const document = isPlainObject(input.document) ? input.document : {};

  if (document.kind !== undefined && document.kind !== DOCUMENT_KIND.WORKSPACE) {
    return failed([
      `"${file}" declares kind ${JSON.stringify(document.kind)}, ` +
        `but --workspace expects a document of kind "${DOCUMENT_KIND.WORKSPACE}".`,
    ]);
  }

  const name = String(document.name ?? '<unnamed workspace>');
  const { workflowPathList } = document;
  const lineList = [reportLine('info', `Verifying against workspace: ${pc.green(file)}`)];

  // A workflow the workspace does not list will never be installed or run as
  // part of it: worth saying, but not a reason to fail the document.
  if (
    Array.isArray(workflowPathList) &&
    !listsWorkflow(workflowPathList, directory, absoluteWorkflowPath)
  ) {
    lineList.push(
      reportLine(
        'warn',
        `Workspace "${name}" does not list this workflow in workflowPathList. ` +
          `It will not be installed or run as part of that workspace.`,
      ),
    );
  }

  return passed(
    {
      name,
      directory,
      file,
      ...readBackends(document.backends),
      seedOverrides: document.seedOverrides,
      workflowPathList,
      logs: document.logs,
    },
    lineList,
  );
}

// ---------------------------------------------------------------------------
// The workflow against its workspace
// ---------------------------------------------------------------------------

export interface WorkspaceCheckInput {
  readonly workflow: Workflow;
  /** The workflow as the user named it, for diagnostics. */
  readonly workflowPath: string;
  readonly absoluteWorkflowPath: string;
  readonly workspace: WorkspaceContext;
  /** The `--seed` flags, applied over the workspace's `seedOverrides:`. */
  readonly cliSeedOverrideLayer: SeedOverrideLayer | undefined;
  readonly env: Record<string, string | undefined>;
}

function describeBackendsWithoutWorkspace(referenceList: readonly BackendReference[]): string {
  return (
    `This workflow names ${referenceList.length} storage ` +
    `${referenceList.length === 1 ? 'backend' : 'backends'} ` +
    `(${referenceList.map((reference) => `"${reference.backendId}" at ${reference.path}`).join(', ')}), ` +
    `but it is being verified against a synthesized workspace ` +
    `(--workspace-name), which declares no "backends:" map.\n` +
    `  A "backend:" is an id into that map, and the map lives in the ` +
    `workspace document — so this workflow cannot be connection-verified, ` +
    `or run, without one.\n` +
    `  Verify against the real workspace instead: --workspace <file>.`
  );
}

/**
 * Every `backend:` the workflow names, against the workspace's `backends:` map.
 *
 * Only the ids *this* workflow references: one touching no external backend
 * must not fail because the workspace also declares a `prod` backend whose
 * password this developer does not hold (`collectBackendEnvProblems`).
 */
function checkBackends(input: WorkspaceCheckInput): StageReport<undefined> {
  const { workflow, workflowPath, workspace, env } = input;
  const referenceList = collectBackendReferenceList(workflow);
  if (referenceList.length === 0) {
    return passed(undefined);
  }
  if (workspace.file === undefined) {
    // A failure rather than a warning: the run this stands in for cannot
    // resolve the id either.
    return failed([describeBackendsWithoutWorkspace(referenceList)]);
  }

  const source = workspace.file;
  const backendIdList = referenceList.map((reference) => reference.backendId);

  const malformedIdList = workspace.malformedBackendIdList.filter((id) => backendIdList.includes(id));
  if (malformedIdList.length > 0) {
    return failed(
      malformedIdList.map(
        (id) =>
          `Backend "${id}" is declared in "${source}" without a ` +
          `"connection:" string, so it cannot be resolved.\n` +
          `  Check that document with: npx rawbox-cli workspace verify ${source}`,
      ),
    );
  }

  const { backends } = workspace;
  const problemList = [
    ...collectUnknownBackendProblems({
      document: workflow,
      backends,
      workflowLabel: `"${workflowPath}"`,
      workspaceSource: source,
    }),
    ...collectBackendEnvProblems({ backends, source, env, backendIdList }),
  ];
  if (problemList.length > 0) {
    return failed(problemList);
  }

  return passed(undefined, [
    reportLine(
      'step',
      `${referenceList.length} storage backend ` +
        `${referenceList.length === 1 ? 'reference' : 'references'} resolved ` +
        `against "${source}", with every environment variable set.`,
    ),
  ]);
}

/**
 * The workflow with every seed override applied: the workspace's
 * `seedOverrides:` block for it, then `--seed` (`CLI > workspace > workflow`).
 * The same object when none applied.
 *
 * The block's keys are workflow paths, so a misspelt one is caught here from
 * this document alone. Unchecked, it would pass this command and then seed the
 * workflow's own value at run time.
 */
function mergeSeedOverrides(input: WorkspaceCheckInput): StageReport<Workflow> {
  const { workflow, workflowPath, absoluteWorkflowPath, workspace, cliSeedOverrideLayer } = input;
  const source = workspaceSource(workspace);
  // Without a document there is no path base and no block to select.
  const block = {
    seedOverrides: workspace.seedOverrides,
    workspaceDir: workspace.file === undefined ? undefined : workspace.directory,
    source,
  };

  const pathProblem = formatSeedOverridePathProblems({
    ...block,
    workflowPathList: workspace.workflowPathList,
  });
  if (pathProblem !== undefined) {
    return failed([pathProblem]);
  }

  const layerList = [
    seedOverrideLayerFor({ ...block, workflowPath: absoluteWorkflowPath }),
    cliSeedOverrideLayer,
  ].filter((layer) => layer !== undefined);

  const merged = applySeedOverrides({ workflow, workflowSource: workflowPath, layerList });
  if (merged.isErr()) {
    return failed([merged.error]);
  }
  if (merged.value === workflow) {
    return passed(workflow);
  }

  // A `--seed` override has no file and no diff anywhere, so these lines are
  // the only place it can be reviewed before a run.
  return passed(merged.value, [
    reportLine(
      'step',
      `Seed overrides from ${pc.green(source)} applied ` +
        `to workflow "${pc.cyan(workflow.name)}".`,
    ),
    ...summarizeAppliedSeedOverrides(layerList).map((application) =>
      reportLine('step', `  ${pc.cyan(application.key)} ← ${application.source}`),
    ),
  ]);
}

/**
 * Every check that needs both documents and nothing else, answering with the
 * workflow as it would run: what follows must read the merged seeds, or it
 * would pass a document whose run then writes a different value.
 */
export function checkAgainstWorkspace(input: WorkspaceCheckInput): StageReport<Workflow> {
  const rotationProblemList = collectLogRotationProblems({
    logs: input.workspace.logs,
    source: workspaceSource(input.workspace),
  });
  if (rotationProblemList.length > 0) {
    return failed(rotationProblemList);
  }

  const backendReport = checkBackends(input);
  if (!backendReport.passed) {
    return backendReport;
  }

  const seedReport = mergeSeedOverrides(input);
  return { ...seedReport, lineList: [...backendReport.lineList, ...seedReport.lineList] };
}

// ---------------------------------------------------------------------------
// The workflow against its plugins
// ---------------------------------------------------------------------------

export interface PluginLoadFailure {
  readonly dependency: PluginDependency;
  readonly failure: PluginRegistryLoadFailure;
}

/**
 * Names *every* directory searched for a package that is not installed: the
 * reader declared one that is not where this command looked.
 */
function describeRegistryFailure(failure: PluginRegistryLoadFailure): string {
  switch (failure.kind) {
    case 'unresolved':
      return (
        `not installed — no "${failure.specifier}" resolvable from ` +
        failure.searchedList.map((directory) => `"${directory}"`).join(' or ')
      );
    case 'import-failed':
      return `its contract registry failed to import: ${failure.cause}`;
    case 'not-a-registry':
      return (
        `"${failure.registryPath}" has no default-exported ContractRegistry` +
        (failure.cause ? ` (${failure.cause})` : '')
      );
    case 'specifier-mismatch':
      return (
        `resolved outside its dependency env to "${failure.registryPath}", ` +
        `but ${formatSpecifierMismatchDetail(failure.declaredSpecifier, failure.installedVersion)}`
      );
  }
}

/**
 * A package that did not load is a warning: the resolver turns the missing
 * entry into an error that also lists what *was* loaded.
 */
export function describePluginLoadFailures(failureList: readonly PluginLoadFailure[]): ReportLine[] {
  return failureList.map(({ dependency, failure }) =>
    reportLine(
      'warn',
      `Plugin "${dependency.plugin}" (${dependency.specifier}) could not be loaded: ` +
        `${describeRegistryFailure(failure)}\n` +
        `Install the workspace's plugins first: npx rawbox-cli workspace setup ` +
        `<workspace file> [target folder]`,
    ),
  );
}

export interface LoadedPlugins {
  readonly registryCache: ContractRegistryCache;
  readonly registryHashByDependency: RegistryHashByDependency;
}

/** The installed registries against `rawbox.lock`; no lock means nothing to check. */
export function checkLock(
  lock: RawboxLock | undefined,
  registryHashByDependency: RegistryHashByDependency,
  dependencyList: readonly PluginDependency[],
): StageReport<undefined> {
  const lineList =
    lock === undefined
      ? []
      : [reportLine('info', `Checking plugin integrity against ${pc.green(RAWBOX_LOCK_FILENAME)}.`)];

  return verifyRawboxLock(lock, registryHashByDependency, dependencyList).match<StageReport<undefined>>(
    () => passed(undefined, lineList),
    (problem) => failed([problem], lineList),
  );
}

/**
 * Resolves the workflow and validates the *result*. An authored document has
 * `steps`, not `stepList`, so checking the raw file would pass vacuously.
 *
 * The bounds `collectTimeoutWarnings` reports are legal, and an author may mean
 * something surprising, so they are warnings and never a failure.
 */
export function checkResolution(
  workflow: Workflow,
  workspaceName: string,
  plugins: LoadedPlugins,
): StageReport<ResolvedWorkflow> {
  const resolution = resolveWorkflow(
    workflow,
    plugins.registryCache,
    plugins.registryHashByDependency,
  );
  if (resolution.isErr()) {
    return failed([resolution.error]);
  }
  const resolved = resolution.value;

  const boundaryResult = validateStorageBoundaries(resolved, workspaceName);
  if (boundaryResult.isErr()) {
    return failed([`Storage boundary validation failed:\n  ${boundaryResult.error.message}`]);
  }

  // Where a value an author wrote meets the `inputSchema` of the field that
  // consumes it.
  const seedResult = validateSeedData(resolved, plugins.registryCache);
  if (seedResult.isErr()) {
    return failed([seedResult.error.message]);
  }

  return passed(
    resolved,
    reportLines('warn', collectTimeoutWarnings(resolved, plugins.registryCache)),
  );
}

/** What was verified: each registry, each authored step, and the seeds. */
export function describeVerifiedWorkflow(
  workflow: Workflow,
  resolved: ResolvedWorkflow,
  registryHashByDependency: RegistryHashByDependency,
): ReportLine[] {
  const registryLineList = Object.entries(registryHashByDependency).flatMap(
    ([packageName, refBySpecifier]) =>
      Object.entries(refBySpecifier).map(
        ([specifier, ref]) =>
          `Plugin ${pc.cyan(packageName)} (${specifier}) → registry ${pc.dim(ref.registryHash.slice(0, 12))}…`,
      ),
  );
  const stepLineList = workflow.steps.map(
    (step, index) =>
      `Step "${step.label ?? `#${index}`}" verified: ${pc.cyan(step.plugin)} → ${pc.cyan(step.operation)}.`,
  );
  const seedCount = resolved.seedData?.length ?? 0;

  return reportLines('step', [
    ...registryLineList,
    ...stepLineList,
    ...(seedCount > 0
      ? [`${seedCount} seed value(s) validated against their contract input schemas.`]
      : []),
  ]);
}
