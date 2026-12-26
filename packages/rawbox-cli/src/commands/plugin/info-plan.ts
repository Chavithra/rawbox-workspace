import pc from 'picocolors';

import {
  DOCUMENT_KIND,
  RAWBOX_LOCK_FILENAME,
  canonicalLockSpecifier,
  dependencyKey,
  lookupRawboxLockEntry,
  verifyRawboxLock,
  type PluginDependency,
  type RawboxLock,
  type ResolvedPluginLockEntry,
  type Workflow,
  type WorkspaceDiscovery,
} from '@rawbox/runner';

import { reportLine, type ReportLine } from '../../utils/report.js';
import { describeSearchedDirectories } from '../../workspace/discovery-messages.js';

// ---------------------------------------------------------------------------
// What `plugin info` says
//
// Nothing here reads a file: `info.ts` resolves the plugins and reads the lock,
// and prints these lines.
// ---------------------------------------------------------------------------

/** What this command knows about one declared `(plugin, specifier)` dependency. */
export type DependencyResolution = {
  readonly dependency: PluginDependency;
  /** The dependency's own env; `undefined` without a workspace. */
  readonly envDir: string | undefined;
} & (
  | {
      readonly status: 'available';
      readonly entry: ResolvedPluginLockEntry;
      /** The keys of the registry's `contractRecord`, when it is at hand. */
      readonly contractKeySet: ReadonlySet<string> | undefined;
    }
  | { readonly status: 'unavailable'; readonly reason: string }
);

/** The workspace's `rawbox.lock`; without a workspace there is nowhere to look for one. */
export type LockState =
  | { readonly kind: 'not-located' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly lock: RawboxLock };

/** Warns that the report has no workspace, and what that leaves unchecked. */
export function describeMissingWorkspace(
  discovery: Extract<WorkspaceDiscovery, { kind: 'not-found' }>,
): ReportLine {
  return reportLine(
    'warn',
    `No "kind: ${DOCUMENT_KIND.WORKSPACE}" document found in:\n` +
      describeSearchedDirectories(discovery) +
      `\nReporting without a workspace context: packages resolve from the current ` +
      `directory and ${RAWBOX_LOCK_FILENAME} cannot be located, so integrity is not ` +
      `checked. Pass --workspace <file> to include it.`,
  );
}

// ---------------------------------------------------------------------------
// Operation references — what the workflow actually uses
// ---------------------------------------------------------------------------

/** Which operations of one `(plugin, specifier)` pair the workflow's steps name, in file order. */
interface OperationUsage {
  /** Distinct `operation:` values, first-reference order. */
  operationList: string[];
  /** How many steps reference this `(plugin, specifier)` pair at all. */
  stepCount: number;
}

/**
 * Groups the workflow's steps by `(step.plugin, canonicalLockSpecifier(step.specifier))`.
 */
function collectOperationUsage(
  workflow: Workflow,
): Map<string, OperationUsage> {
  const usageByDependency = new Map<string, OperationUsage>();

  for (const step of workflow.steps) {
    const key = dependencyKey(step.plugin, step.specifier);
    let usage = usageByDependency.get(key);
    if (!usage) {
      usage = { operationList: [], stepCount: 0 };
      usageByDependency.set(key, usage);
    }
    usage.stepCount += 1;
    if (!usage.operationList.includes(step.operation)) {
      usage.operationList.push(step.operation);
    }
  }

  return usageByDependency;
}

/**
 * An `operation:` value addresses `./<operation>.definition.js` in the
 * package's `contractRecord`. Same mapping the resolver applies; if the
 * two ever disagree this report would claim an operation exists that resolution
 * cannot find.
 */
function operationDefinitionPath(operation: string): string {
  return `./${operation}.definition.js`;
}

/**
 * The `Operations:` line for one `(plugin, specifier)` dependency.
 *
 * When the package resolved, each referenced operation is checked against the
 * registry that was actually loaded and marked. "The plugin resolves" and "the
 * plugin provides the operation this workflow names" are separate questions,
 * and only the second one predicts whether the run will start — so the report must
 * not conflate them.
 */
function describeOperations(
  usage: OperationUsage | undefined,
  contractKeySet: ReadonlySet<string> | undefined,
): string {
  if (!usage || usage.stepCount === 0) {
    return pc.yellow('no steps reference this plugin');
  }

  const stepWord = usage.stepCount === 1 ? 'step' : 'steps';
  const rendered = usage.operationList
    .map((operation) => {
      if (!contractKeySet) return operation;
      return contractKeySet.has(operationDefinitionPath(operation))
        ? pc.green(`${operation} ✅`)
        : pc.red(`${operation} ❌ not in registry`);
    })
    .join(', ');

  return `${usage.stepCount} ${stepWord} referenced (${rendered})`;
}

/** Referenced operations the loaded registry does not provide. */
function missingOperations(
  usage: OperationUsage | undefined,
  contractKeySet: ReadonlySet<string> | undefined,
): string[] {
  if (!usage || !contractKeySet) return [];
  return usage.operationList.filter(
    (operation) => !contractKeySet.has(operationDefinitionPath(operation)),
  );
}

// ---------------------------------------------------------------------------
// Lock agreement
// ---------------------------------------------------------------------------

interface LockAgreement {
  /** The `(rawbox.lock: …)` annotation on the `Registry Hash:` line. */
  readonly note: string;
  /** Full mismatch diagnostic from `verifyRawboxLock`, when it disagreed. */
  readonly mismatch?: string;
  /** Version recorded in the lock, when there is an entry for this package. */
  readonly lockedVersion?: string;
}

function describeLockAgreement(
  { plugin, specifier }: PluginDependency,
  installedHash: string | undefined,
  lockState: LockState,
): LockAgreement {
  if (lockState.kind === 'not-located') {
    return { note: pc.dim(`${RAWBOX_LOCK_FILENAME}: not located`) };
  }

  if (lockState.kind === 'absent') {
    // Absent is the convenient development default, not a fault.
    return {
      note: pc.dim(`${RAWBOX_LOCK_FILENAME}: absent — unlocked, no integrity guarantee`),
    };
  }

  const { lock } = lockState;
  const entry = lookupRawboxLockEntry(lock, plugin, specifier);
  if (!entry) {
    // A present lock missing one entry leaves a partially locked workspace
    // usable; that package is simply unlocked.
    return {
      note: pc.yellow(`${RAWBOX_LOCK_FILENAME}: ⚠️ no entry — this package is unlocked`),
    };
  }

  const lockedVersion = entry.resolved;
  if (installedHash === undefined) {
    return {
      note: pc.yellow(
        `${RAWBOX_LOCK_FILENAME}: entry exists but nothing is installed to compare it with`,
      ),
      lockedVersion,
    };
  }

  // Delegated so the mismatch wording is the one every other command emits.
  return verifyRawboxLock(
    lock,
    { [plugin]: { [canonicalLockSpecifier(specifier)]: { registryHash: installedHash } } },
    [{ plugin, specifier }],
  ).match<LockAgreement>(
    () => ({ note: pc.green(`${RAWBOX_LOCK_FILENAME}: ✅ matches`), lockedVersion }),
    (mismatch) => ({
      note: pc.red(`${RAWBOX_LOCK_FILENAME}: ❌ MISMATCH`),
      mismatch,
      lockedVersion,
    }),
  );
}

// ---------------------------------------------------------------------------
// One dependency
// ---------------------------------------------------------------------------

/** Width of the rules that bracket each package block. */
const RULE = '-'.repeat(70);

/** Label column width, so every field value starts at the same column. */
const LABEL_WIDTH = 15;

/** Width of the value before a parenthesised note, so the notes line up. */
const VALUE_WIDTH = 18;

function field(label: string, value: string): string {
  return `${`${label}:`.padEnd(LABEL_WIDTH)}${value}`;
}

/** Registry hashes are 64 hex characters; the report shows a prefix. */
function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
}

function withNote(value: string, note: string): string {
  return `${value}${' '.repeat(Math.max(1, VALUE_WIDTH - value.length))}(${note})`;
}

/** One dependency, checked against the lock and the operations the workflow names. */
interface DependencyAssessment {
  readonly resolution: DependencyResolution;
  readonly usage: OperationUsage | undefined;
  readonly agreement: LockAgreement;
  /** What the loaded registry provides; `undefined` when none loaded, so nothing can be missing from it. */
  readonly contractKeySet: ReadonlySet<string> | undefined;
  readonly missingOperationList: readonly string[];
}

function assessDependency(
  resolution: DependencyResolution,
  usage: OperationUsage | undefined,
  lockState: LockState,
): DependencyAssessment {
  const { installedHash, contractKeySet } =
    resolution.status === 'available'
      ? { installedHash: resolution.entry.registryHash, contractKeySet: resolution.contractKeySet }
      : {};
  return {
    resolution,
    usage,
    agreement: describeLockAgreement(resolution.dependency, installedHash, lockState),
    contractKeySet,
    missingOperationList: missingOperations(usage, contractKeySet),
  };
}

function describeInstallFields({ resolution, agreement }: DependencyAssessment): string[] {
  const { specifier } = resolution.dependency;

  if (resolution.status === 'unavailable') {
    const lockedNote =
      agreement.lockedVersion !== undefined
        ? `; ${RAWBOX_LOCK_FILENAME} records ${agreement.lockedVersion}`
        : '';
    return [
      field('Specifier', `${specifier}  (resolved: not installed${lockedNote})`),
      field('Status', pc.red('❌ Unavailable — see the diagnostic below')),
      field('Registry Hash', `${pc.dim('unavailable')}${' '.repeat(8)}(${agreement.note})`),
    ];
  }

  const { resolved, registryHash } = resolution.entry;
  return [
    field('Specifier', withNote(specifier, `resolved: ${resolved}`)),
    field('Status', pc.green('✅ Installed & Compiled')),
    field('Registry Hash', withNote(shortHash(registryHash), agreement.note)),
  ];
}

/** Set when the plugin resolves its own `typebox`; context, never a problem. */
function typeboxNoteOf(resolution: DependencyResolution): string | undefined {
  return resolution.status === 'available' ? resolution.entry.typeboxVersionNote : undefined;
}

/** Set when an uncomparable specifier resolved outside its own env; warning, never a problem. */
function specifierWarningOf(resolution: DependencyResolution): string | undefined {
  return resolution.status === 'available' ? resolution.entry.specifierWarning : undefined;
}

/** The block of fields for one dependency. */
function describeBlock(assessment: DependencyAssessment): string {
  const { resolution, usage, contractKeySet } = assessment;

  return [
    field('Package', pc.cyan(resolution.dependency.plugin)),
    ...(resolution.envDir !== undefined ? [field('Env', pc.green(resolution.envDir))] : []),
    ...describeInstallFields(assessment),
    field('Operations', describeOperations(usage, contractKeySet)),
    ...(typeboxNoteOf(resolution) ? [field('Typebox', pc.dim('ℹ️ version note — see below'))] : []),
    ...(specifierWarningOf(resolution)
      ? [field('Warning', pc.yellow('⚠️ specifier not verified — see below'))]
      : []),
    RULE,
  ].join('\n');
}

function describeMissingOperation(
  { plugin, specifier }: PluginDependency,
  operation: string,
  contractKeySet: ReadonlySet<string> | undefined,
): string {
  return (
    `Plugin "${plugin}" (${specifier}) has no operation "${operation}".\n` +
    `  Looked for contract "${operationDefinitionPath(operation)}".\n` +
    `  This registry provides:\n` +
    [...(contractKeySet ?? [])]
      .sort()
      .map((key) => `    - ${key}`)
      .join('\n')
  );
}

/** The diagnostics the block refers to, printed below it. */
function describeDiagnostics({
  resolution,
  agreement,
  contractKeySet,
  missingOperationList,
}: DependencyAssessment): ReportLine[] {
  const typeboxNote = typeboxNoteOf(resolution);
  const specifierWarning = specifierWarningOf(resolution);

  return [
    ...(resolution.status === 'unavailable' ? [reportLine('error', resolution.reason)] : []),
    ...(typeboxNote ? [reportLine('message', pc.dim(typeboxNote))] : []),
    ...(specifierWarning ? [reportLine('warn', specifierWarning)] : []),
    ...(agreement.mismatch ? [reportLine('error', agreement.mismatch)] : []),
    ...missingOperationList.map((operation) =>
      reportLine(
        'error',
        describeMissingOperation(resolution.dependency, operation, contractKeySet),
      ),
    ),
  ];
}

// ---------------------------------------------------------------------------
// The whole report
// ---------------------------------------------------------------------------

/** What would stop the workflow from running and what to do, or `undefined` when nothing would. */
function summarizeProblems(
  assessmentList: readonly DependencyAssessment[],
  workflowPath: string,
): string | undefined {
  const unavailableCount = assessmentList.filter(
    ({ resolution }) => resolution.status === 'unavailable',
  ).length;
  const mismatchCount = assessmentList.filter(({ agreement }) => agreement.mismatch).length;
  const missingOperationCount = assessmentList.flatMap(
    ({ missingOperationList }) => missingOperationList,
  ).length;

  const problemList = [
    { count: unavailableCount, what: 'plugin(s) unavailable' },
    { count: mismatchCount, what: `${RAWBOX_LOCK_FILENAME} mismatch(es)` },
    { count: missingOperationCount, what: 'operation(s) missing from their registry' },
  ].filter(({ count }) => count > 0);
  if (problemList.length === 0) {
    return undefined;
  }

  return (
    `This workflow will not resolve: ` +
    `${problemList.map(({ count, what }) => `${count} ${what}`).join(', ')}. ` +
    `Install with: npx rawbox-cli workspace setup <workspace file> [target folder]` +
    (mismatchCount > 0
      ? `, then re-lock with: npx rawbox-cli workflow lock ${workflowPath}`
      : '.')
  );
}

export interface PluginReportInput {
  readonly workflow: Workflow;
  /** The workflow as the user named it, for the commands the report suggests. */
  readonly workflowPath: string;
  readonly resolutionList: readonly DependencyResolution[];
  readonly lockState: LockState;
  /** Where `rawbox.lock` is, or would be. */
  readonly workspaceDirectory: string;
}

/**
 * The report: one block per dependency with its diagnostics below it, then the
 * outcome.
 *
 * `hasProblem` is set by what would stop the workflow from running — a package
 * that will not resolve, a lock mismatch, a missing operation. An absent lock is
 * none of those.
 */
export function describePlugins(input: PluginReportInput): {
  lineList: ReportLine[];
  hasProblem: boolean;
} {
  const { workflow, workflowPath, resolutionList, lockState, workspaceDirectory } = input;
  const usageByDependency = collectOperationUsage(workflow);
  const assessmentList = resolutionList.map((resolution) => {
    const { plugin, specifier } = resolution.dependency;
    return assessDependency(
      resolution,
      usageByDependency.get(dependencyKey(plugin, specifier)),
      lockState,
    );
  });

  const lineList = [
    reportLine(
      'message',
      `📦 Required Plugins for workflow "${pc.cyan(workflow.name)}":\n${RULE}`,
    ),
    ...assessmentList.flatMap((assessment) => [
      reportLine('message', describeBlock(assessment)),
      ...describeDiagnostics(assessment),
    ]),
  ];

  const problem = summarizeProblems(assessmentList, workflowPath);
  if (problem !== undefined) {
    return { lineList: [...lineList, reportLine('error', problem)], hasProblem: true };
  }
  if (lockState.kind === 'absent') {
    lineList.push(
      reportLine(
        'warn',
        `No ${RAWBOX_LOCK_FILENAME} in "${workspaceDirectory}" — ` +
          `resolving whatever is installed, with no integrity guarantee. ` +
          `Create one with: npx rawbox-cli workflow lock ${workflowPath}`,
      ),
    );
  }
  return { lineList, hasProblem: false };
}
