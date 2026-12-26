import path from 'node:path';

import { err, ok, type Result } from 'neverthrow';
import pc from 'picocolors';
import { Compile } from 'typebox/compile';

import {
  DOCUMENT_KIND,
  Workspace,
  collectBackendEnvProblems,
  collectLogRotationProblems,
  collectSeedOverridePathProblems,
  collectUnknownBackendProblems,
  collectWorkflowDependencies,
  formatValidationErrors,
  workspaceKindError,
  type Workflow,
} from '@rawbox/runner';
import {
  LMDB_BUDGET_RESIDUAL_FACTOR,
  recommendedVolumeBytesFor,
  type StorageBudget,
} from '@rawbox/store';

import {
  budgetForWorkflow,
  formatStorageBudgetSummaryLines,
  formatWorkflowBudgetLines,
  formatWorkspaceUnbudgetableKeyLines,
} from '../../utils/budget-report.js';
import { reportLine, reportLines, type ReportLine } from '../../utils/report.js';

// ---------------------------------------------------------------------------
// What `workspace verify` checks and says
//
// Nothing here reads a file, the environment or the clock: `verify.ts` loads
// the documents and prints these lines. Unlike `workflow verify`, a problem
// past the workspace document itself never stops the report — every one is
// collected, and any error line fails the command.
// ---------------------------------------------------------------------------

const workspaceValidator = Compile(Workspace);

/** Where the workspace document is, and what diagnostics call it. */
export interface WorkspaceLocation {
  /** The path as the user gave it. */
  readonly source: string;
  readonly directory: string;
}

/**
 * The parsed document as a `Workspace`, or why it is not one.
 *
 * `kind` is required, and its absence is an error rather than a warning: a
 * workspace without it is undiscoverable, so passing it would let `workspace
 * verify` and `workflow verify` disagree about the same tree.
 */
export function readWorkspace(document: unknown, source: string): Result<Workspace, string> {
  const kindError = workspaceKindError(document, source);
  if (kindError !== undefined) {
    const kindList = Object.values(DOCUMENT_KIND).map((kind) => `"${kind}"`);
    return err(`${kindError}\nValid kinds are: ${kindList.join(', ')}.`);
  }

  if (!workspaceValidator.Check(document)) {
    const errors = formatValidationErrors(workspaceValidator.Errors(document), document);
    return err(`Workspace config schema is invalid:\n${errors}`);
  }

  return ok(document);
}

/**
 * **Every declared backend is checked, referenced or not.** This command
 * verifies the workspace document, and a backend whose connection names a
 * variable nobody set is broken whether or not a workflow reaches for it today;
 * `workflow verify` checks only the ids its workflow references
 * (`collectBackendEnvProblems`).
 *
 * An unset variable is an error, not a warning: a run that connects to
 * `localhost` because `${BACKEND_URL}` expanded to nothing answers the wrong
 * questions, and a warning is a thing a script ignores.
 */
export function checkBackends(
  { backends }: Workspace,
  source: string,
  env: Record<string, string | undefined>,
): ReportLine[] {
  const idList = Object.keys(backends ?? {});
  if (idList.length === 0) {
    return [];
  }

  const problemList = collectBackendEnvProblems({ backends, source, env });
  if (problemList.length > 0) {
    return reportLines('error', problemList);
  }

  return [
    reportLine(
      'step',
      `${idList.length} storage ` +
        `${idList.length === 1 ? 'backend' : 'backends'} declared ` +
        `(${idList.map((id) => `"${pc.cyan(id)}"`).join(', ')}), every ` +
        `environment variable set.`,
    ),
  ];
}

// ---------------------------------------------------------------------------
// The workflows
// ---------------------------------------------------------------------------

/** One entry of `workflowPathList`, and what loading it came to. */
export type ListedWorkflow = {
  /** The entry as the document spells it. */
  readonly path: string;
} & (
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unparsable'; readonly message: string }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'valid'; readonly workflow: Workflow }
);

type ValidWorkflow = Extract<ListedWorkflow, { kind: 'valid' }>;

function validWorkflowList(listedWorkflowList: readonly ListedWorkflow[]): ValidWorkflow[] {
  return listedWorkflowList.filter((listed) => listed.kind === 'valid');
}

/**
 * The workspace's own cross-field rules. `workflow verify` and a run check both
 * too, but for a workflow nobody is running today this is the only command that
 * reports them.
 */
export function checkWorkspaceFields(
  workspace: Workspace,
  { source, directory }: WorkspaceLocation,
): ReportLine[] {
  return reportLines('error', [
    ...collectSeedOverridePathProblems({
      seedOverrides: workspace.seedOverrides,
      workflowPathList: workspace.workflowPathList,
      workspaceDir: directory,
      source,
    }),
    ...collectLogRotationProblems({ logs: workspace.logs, source }),
  ]);
}

/**
 * One workflow's lines. `isKnownInWorkspace` answers whether a cross-workflow
 * read's owner is one of this workspace's workflows, wherever the two fall in
 * `workflowPathList`.
 */
function checkListedWorkflow(
  listed: ListedWorkflow,
  workspace: Workspace,
  source: string,
  isKnownInWorkspace: (owningWorkflow: string) => boolean,
): ReportLine[] {
  switch (listed.kind) {
    case 'not-found':
      return [reportLine('error', `Workflow file not found: ${listed.path}`)];
    case 'unparsable':
      return [
        reportLine('error', `Workflow file ${listed.path} could not be parsed: ${listed.message}`),
      ];
    case 'invalid':
      return [reportLine('error', `Workflow ${listed.path} is invalid:\n${listed.message}`)];
    case 'valid': {
      const { workflow } = listed;
      return [
        reportLine(
          'step',
          `Workflow ${pc.green(listed.path)} is valid: "${pc.cyan(workflow.name)}".`,
        ),
        ...reportLines(
          'error',
          collectUnknownBackendProblems({
            document: workflow,
            backends: workspace.backends,
            workflowLabel: `workflow "${listed.path}"`,
            workspaceSource: source,
          }),
        ),
        ...formatWorkflowBudgetLines(
          workflow,
          budgetForWorkflow(workflow),
          isKnownInWorkspace,
        ).map((line) => reportLine('step', `  ${line}`)),
      ];
    }
  }
}

/** Every listed workflow's lines, in the order the document lists them. */
export function checkWorkflows(
  workspace: Workspace,
  source: string,
  listedWorkflowList: readonly ListedWorkflow[],
): ReportLine[] {
  const nameSet = new Set(validWorkflowList(listedWorkflowList).map(({ workflow }) => workflow.name));

  return listedWorkflowList.flatMap((listed) =>
    checkListedWorkflow(listed, workspace, source, (name) => nameSet.has(name)),
  );
}

// ---------------------------------------------------------------------------
// Storage budget, workspace total
// ---------------------------------------------------------------------------

function sumOf(
  budgetList: readonly StorageBudget[],
  field: 'dataBytesMax' | 'entryCount' | 'pageCountMax',
): number {
  return budgetList.reduce((total, budget) => total + budget[field], 0);
}

/**
 * The budget of every workflow that loaded, as one figure; nothing when none
 * did. A workflow that failed to load has no `storage:` block to trust, so it
 * is named as left out rather than estimated.
 *
 * `dataBytesMax`, `entryCount` and the **page counts** are summed, then one
 * `recommendedVolumeBytes` is derived from the pages. Summing the per-workflow
 * recommendations would charge LMDB's environment overhead once per workflow,
 * where one environment holds them all. One dbi is one workflow, so this is the
 * one call site that knows `workflowCount`.
 *
 * Per-workflow page counts are already rounded up, so the sum over-counts by
 * under one page per workflow: high, the correct direction for a provisioning
 * figure.
 */
export function describeBudgetTotal(
  workspaceName: string,
  listedWorkflowList: readonly ListedWorkflow[],
): ReportLine[] {
  const budgetedList = validWorkflowList(listedWorkflowList).map(({ workflow }) => ({
    workflowName: workflow.name,
    budget: budgetForWorkflow(workflow),
  }));
  if (budgetedList.length === 0) {
    return [];
  }

  const workflowCount = budgetedList.length;
  const budgetList = budgetedList.map(({ budget }) => budget);
  const pageCountMax = sumOf(budgetList, 'pageCountMax');
  const summaryLineList = formatStorageBudgetSummaryLines(
    {
      dataBytesMax: sumOf(budgetList, 'dataBytesMax'),
      entryCount: sumOf(budgetList, 'entryCount'),
      pageCountMax,
      recommendedVolumeBytes: recommendedVolumeBytesFor(pageCountMax, { workflowCount }),
      workflowCount,
      residualFactor: LMDB_BUDGET_RESIDUAL_FACTOR,
    },
    `Workspace "${workspaceName}"`,
  );
  const unbudgetableKeyList = budgetedList.flatMap(({ workflowName, budget }) =>
    budget.unbudgetableKeyList.map((unbudgetableKey) => ({ workflowName, unbudgetableKey })),
  );

  return [
    reportLine('info', pc.cyan('Workspace storage budget total:')),
    ...reportLines('step', summaryLineList),
    ...reportLines('step', formatWorkspaceUnbudgetableKeyLines(unbudgetableKeyList)),
    ...(workflowCount < listedWorkflowList.length
      ? [
          reportLine(
            'warn',
            `Only ${workflowCount} of ${listedWorkflowList.length} declared ` +
              `workflow(s) contributed to this total — the rest failed to load or validate ` +
              `(see errors above) and are excluded rather than estimated.`,
          ),
        ]
      : []),
  ];
}

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

/** Prefix of a specifier pointing at a directory rather than a registry. */
const FILE_SPECIFIER_PREFIX = 'file:';

/** One distinct `(plugin, specifier)` declared by the workspace's workflows. */
export interface DeclaredPlugin {
  readonly plugin: string;
  readonly specifier: string;
  /** The directory a `file:` specifier names; `undefined` for a registry range. */
  readonly targetPath: string | undefined;
}

/**
 * Every distinct pair, the specifiers of one package together, both in
 * first-seen order. Two specifiers for one package is not a conflict: each pair
 * installs into its own env.
 */
export function collectDeclaredPlugins(
  listedWorkflowList: readonly ListedWorkflow[],
  workspaceDirectory: string,
): DeclaredPlugin[] {
  const specifierSetByPlugin = new Map<string, Set<string>>();
  for (const { workflow } of validWorkflowList(listedWorkflowList)) {
    for (const { plugin, specifier } of collectWorkflowDependencies(workflow)) {
      const specifierSet = specifierSetByPlugin.get(plugin) ?? new Set<string>();
      specifierSetByPlugin.set(plugin, specifierSet.add(specifier));
    }
  }

  return [...specifierSetByPlugin].flatMap(([plugin, specifierSet]) =>
    [...specifierSet].map((specifier) => ({
      plugin,
      specifier,
      targetPath: specifier.startsWith(FILE_SPECIFIER_PREFIX)
        ? path.resolve(workspaceDirectory, specifier.slice(FILE_SPECIFIER_PREFIX.length))
        : undefined,
    })),
  );
}

/**
 * A registry range has nothing to check before it is installed, but a `file:`
 * specifier names a directory, and one that holds no package is a definite
 * error. `packageDirectorySet` holds the `targetPath`s that do hold one.
 */
export function checkDeclaredPlugins(
  declaredPluginList: readonly DeclaredPlugin[],
  packageDirectorySet: ReadonlySet<string>,
  workspaceDirectory: string,
): ReportLine[] {
  if (declaredPluginList.length === 0) {
    return [reportLine('step', "No plugins are declared by this workspace's workflows.")];
  }

  return declaredPluginList.map(({ plugin, specifier, targetPath }) => {
    if (targetPath === undefined) {
      return reportLine('step', `Plugin ${pc.green(plugin)} → ${specifier}`);
    }
    if (packageDirectorySet.has(targetPath)) {
      return reportLine('step', `Plugin ${pc.green(plugin)} → ${specifier} (${targetPath})`);
    }
    return reportLine(
      'error',
      `Plugin "${plugin}" declares "${specifier}", but ` +
        `"${targetPath}" is not a directory containing a package.json.\n` +
        `A relative \`file:\` specifier resolves against the workspace directory ` +
        `("${workspaceDirectory}").`,
    );
  });
}
