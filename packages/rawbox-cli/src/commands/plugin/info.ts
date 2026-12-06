import fs from 'node:fs/promises';
import path from 'node:path';

import * as p from '@clack/prompts';
import pc from 'picocolors';

import {
  DOCUMENT_KIND,
  RAWBOX_LOCK_FILENAME,
  canonicalLockSpecifier,
  collectWorkflowDependencies,
  discoverWorkspace,
  lookupRawboxLockEntry,
  parseConfig,
  rawboxLockPath,
  readRawboxLock,
  resolveDependencyEnvDir,
  resolvePluginLockEntries,
  validateWorkflowType,
  verifyRawboxLock,
  type PluginDependency,
  type RawboxLock,
  type ResolvedPluginLockEntry,
  type Workflow,
} from '@rawbox/runner';
import { resolveWorkspaceTargetFolderOrWarn } from '../../workspace/target-folder.js';

import {
  ContractRegistryCache,
  type Contract,
  type ContractRegistry,
} from '@rawbox/plugin/core';

import { getErrorMessage } from '../../utils/error.js';

// ---------------------------------------------------------------------------
// `plugin info`
//
// This command exists so an agent authoring a workflow can find out *why* a
// plugin will not resolve, without running the workflow. It answers, for every
// `(plugin, specifier)` pair declared across the workflow's steps:
//
//   - what the step asked for (the specifier) and what npm actually gave
//     it (the resolved version);
//   - whether that package is installed and its contract registry compiles;
//   - the contract-registry hash, and whether `rawbox.lock` agrees with it;
//   - which operations the workflow actually references from it.
//
// The last one is the reason the command is worth having and the easiest to
// fake: "the plugin resolves" and "the plugin provides the operation this
// workflow names" are different questions, and only the second one predicts
// whether the run will start.
//
// Nothing here is mutated. `plugin info` reads the workflow, the workspace's
// envs/`node_modules`, and the lock; it writes none of them.
// ---------------------------------------------------------------------------

export interface PluginInfoOptions {
  /** Path to the workspace config, used to locate `rawbox.lock`. */
  workspace?: string;
}

// ---------------------------------------------------------------------------
// Package resolution — delegated to the shared loader
// ---------------------------------------------------------------------------

/** What this command knows about one declared `(plugin, specifier)` dependency. */
type DependencyResolution =
  | {
      dependency: PluginDependency;
      envDir: string | undefined;
      status: 'available';
      entry: ResolvedPluginLockEntry;
    }
  | {
      dependency: PluginDependency;
      envDir: string | undefined;
      status: 'unavailable';
      reason: string;
    };

/**
 * Resolves each declared `(plugin, specifier)` pair against its env (or cwd
 * when no workspace is present).
 *
 * `resolvePluginLockEntries` is asked about **one target per call**. It
 * collects every failure and returns a single `err` for the batch — the right
 * shape for locking, where one unresolvable package means there is no lock to
 * write, but the wrong shape here: a batch `err` discards the entries it *did*
 * resolve, and this command's whole job is the per-dependency breakdown.
 */
async function resolveDeclaredDependencies(
  dependencies: readonly PluginDependency[],
  resolveTargetFor: (dep: PluginDependency) => {
    envDir: string | undefined;
    resolveFrom: readonly string[];
  },
  registryCache: ContractRegistryCache,
): Promise<DependencyResolution[]> {
  const resolutionList: DependencyResolution[] = [];

  for (const dependency of dependencies) {
    const { envDir, resolveFrom } = resolveTargetFor(dependency);
    const result = await resolvePluginLockEntries(
      [{ plugin: dependency.plugin, specifier: dependency.specifier, resolveFrom }],
      registryCache,
    );

    if (result.isErr()) {
      resolutionList.push({
        dependency,
        envDir,
        status: 'unavailable',
        reason: result.error,
      });
      continue;
    }

    const [entry] = result.value;
    if (!entry) {
      resolutionList.push({
        dependency,
        envDir,
        status: 'unavailable',
        reason: `Plugin "${dependency.plugin}" resolved without producing a registry entry.`,
      });
      continue;
    }

    resolutionList.push({ dependency, envDir, status: 'available', entry });
  }

  return resolutionList;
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

function dependencyKey(plugin: string, specifier: string): string {
  return `${plugin}\0${canonicalLockSpecifier(specifier)}`;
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
  contractKeySet?: ReadonlySet<string>,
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
  contractKeySet: ReadonlySet<string>,
): string[] {
  if (!usage) return [];
  return usage.operationList.filter(
    (operation) => !contractKeySet.has(operationDefinitionPath(operation)),
  );
}

// ---------------------------------------------------------------------------
// Lock agreement
// ---------------------------------------------------------------------------

interface LockAgreement {
  /** The `(rawbox.lock: …)` annotation on the `Registry Hash:` line. */
  note: string;
  /** Full mismatch diagnostic from `verifyRawboxLock`, when it disagreed. */
  mismatch?: string;
  /** Version recorded in the lock, when there is an entry for this package. */
  lockedVersion?: string;
  /** Hash recorded in the lock, when there is an entry for this package. */
  lockedHash?: string;
}

function describeLockAgreement(
  name: string,
  specifier: string,
  installedHash: string | undefined,
  lock: RawboxLock | undefined,
  lockLocated: boolean,
): LockAgreement {
  if (!lockLocated) {
    return { note: pc.dim(`${RAWBOX_LOCK_FILENAME}: not located`) };
  }

  if (!lock) {
    // Absent is the convenient development default, not a fault.
    return {
      note: pc.dim(`${RAWBOX_LOCK_FILENAME}: absent — unlocked, no integrity guarantee`),
    };
  }

  const entry = lookupRawboxLockEntry(lock, name, specifier);
  if (!entry) {
    // A present lock missing one entry leaves a partially locked workspace
    // usable; that package is simply unlocked.
    return {
      note: pc.yellow(`${RAWBOX_LOCK_FILENAME}: ⚠️ no entry — this package is unlocked`),
    };
  }

  if (installedHash === undefined) {
    return {
      note: pc.yellow(
        `${RAWBOX_LOCK_FILENAME}: entry exists but nothing is installed to compare it with`,
      ),
      lockedVersion: entry.resolved,
      lockedHash: entry.registryHash,
    };
  }

  const canonicalSpec = canonicalLockSpecifier(specifier);
  // Delegated so the mismatch wording is the one every other command emits.
  const verification = verifyRawboxLock(
    lock,
    { [name]: { [canonicalSpec]: installedHash } },
    [{ plugin: name, specifier }],
  );

  if (verification.isErr()) {
    return {
      note: pc.red(`${RAWBOX_LOCK_FILENAME}: ❌ MISMATCH`),
      mismatch: verification.error,
      lockedVersion: entry.resolved,
      lockedHash: entry.registryHash,
    };
  }

  return {
    note: pc.green(`${RAWBOX_LOCK_FILENAME}: ✅ matches`),
    lockedVersion: entry.resolved,
    lockedHash: entry.registryHash,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Width of the rules that bracket each package block. */
const RULE = '-'.repeat(70);

/** Label column width, so every field value starts at the same column. */
const LABEL_WIDTH = 15;

function field(label: string, value: string): string {
  return `${`${label}:`.padEnd(LABEL_WIDTH)}${value}`;
}

/** Registry hashes are 64 hex characters; the report shows a prefix. */
function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/**
 * Renders the plugin report: package, env, specifier plus resolved version,
 * install/compile status, registry hash with `rawbox.lock` agreement, and the
 * operations the workflow references.
 *
 * Exits non-zero when the report contains something that would stop the
 * workflow from running — a package that will not resolve, a lock mismatch, or
 * a missing operation. An absent lock is none of those and exits zero.
 */
export async function pluginInfo(
  workflowPath: string,
  options: PluginInfoOptions = {},
): Promise<void> {
  const absoluteWorkflowPath = path.resolve(process.cwd(), workflowPath);

  try {
    // -- 1. Load and schema-check the workflow -----------------------------
    const content = await fs.readFile(absoluteWorkflowPath, 'utf-8');
    const parsed = parseConfig(content, absoluteWorkflowPath);
    if (parsed.isErr()) {
      p.log.error(pc.red(parsed.error));
      process.exit(1);
      return;
    }
    const document = parsed.value;

    const typeResult = validateWorkflowType(document, workflowPath);
    if (typeResult.isErr()) {
      p.log.error(pc.red(`Workflow schema is invalid:\n${typeResult.error.message}`));
      process.exit(1);
      return;
    }

    const workflow = document as Workflow;

    // -- 2. Locate the workspace -------------------------------------------
    let workspaceFile: string | undefined = options.workspace
      ? path.resolve(process.cwd(), options.workspace)
      : undefined;

    if (!workspaceFile) {
      const discovery = await discoverWorkspace(absoluteWorkflowPath);

      if (discovery.ambiguousList) {
        p.log.error(
          pc.red(
            `Several workspace documents were found in one directory:\n` +
              discovery.ambiguousList.map((file) => `  - ${file}`).join('\n') +
              `\nPass the one to report against explicitly: --workspace <file>`,
          ),
        );
        process.exit(1);
        return;
      }

      workspaceFile = discovery.file;

      if (workspaceFile) {
        p.log.info(
          `Auto-discovered workspace ${pc.green(workspaceFile)} (kind: ${DOCUMENT_KIND.WORKSPACE}).`,
        );
      } else {
        p.log.warn(
          `No "kind: ${DOCUMENT_KIND.WORKSPACE}" document found in:\n` +
            discovery.searchedList.map((directory) => `  - ${directory}`).join('\n') +
            (discovery.unreadableList
              ? `\nCould not read:\n${discovery.unreadableList.map((entry) => `  - ${entry}`).join('\n')}`
              : '') +
            `\nReporting without a workspace context: packages resolve from the current ` +
            `directory and ${RAWBOX_LOCK_FILENAME} cannot be located, so integrity is not ` +
            `checked. Pass --workspace <file> to include it.`,
        );
      }
    }

    const resolveFromDirectory = workspaceFile
      ? path.dirname(workspaceFile)
      : process.cwd();

    const targetFolder = workspaceFile
      ? await resolveWorkspaceTargetFolderOrWarn(workspaceFile)
      : undefined;

    // -- 3. Read the lock --------------------------------------------------
    let lock: RawboxLock | undefined;
    const lockLocated = workspaceFile !== undefined;

    if (lockLocated) {
      const lockResult = await readRawboxLock(resolveFromDirectory);
      if (lockResult.isErr()) {
        p.log.error(pc.red(lockResult.error));
        process.exit(1);
        return;
      }
      lock = lockResult.value;
    }

    // -- 4. Resolve every step-declared `(plugin, specifier)` --------------
    const declaredDependencyList = collectWorkflowDependencies(workflow);
    const usageByDependency = collectOperationUsage(workflow);

    if (declaredDependencyList.length === 0) {
      p.log.warn(
        `Workflow "${workflow.name}" declares no plugins (its steps list is empty).`,
      );
    }

    const registryCache = new ContractRegistryCache();

    const s = p.spinner();
    s.start(
      `Resolving ${declaredDependencyList.length} plugin dependency/dependencies...`,
    );
    const resolutionList = await resolveDeclaredDependencies(
      declaredDependencyList,
      (dep) => {
        if (targetFolder === undefined) {
          return { envDir: undefined, resolveFrom: [resolveFromDirectory] };
        }
        const envDir = resolveDependencyEnvDir(targetFolder, dep, resolveFromDirectory);
        return {
          envDir,
          resolveFrom: [...new Set([envDir, targetFolder, resolveFromDirectory])],
        };
      },
      registryCache,
    );
    s.stop(`Inspected ${resolutionList.length} declared plugin(s).`);

    // -- 5. Render the report ----------------------------------------------
    p.log.message(
      `📦 Required Plugins for workflow "${pc.cyan(workflow.name)}":\n${RULE}`,
    );

    const unavailableList: string[] = [];
    const mismatchList: string[] = [];
    const missingOperationList: string[] = [];
    const typeboxNoteList: string[] = [];

    for (const resolution of resolutionList) {
      const { dependency, envDir } = resolution;
      const { plugin: name, specifier } = dependency;
      const usage = usageByDependency.get(dependencyKey(name, specifier));

      const installedHash =
        resolution.status === 'available' ? resolution.entry.registryHash : undefined;

      const registry: ContractRegistry<Contract> | undefined =
        installedHash !== undefined
          ? registryCache.getContractRegistry(installedHash)
          : undefined;
      const contractKeySet = registry
        ? new Set(Object.keys(registry.contractRecord))
        : undefined;

      const agreement = describeLockAgreement(name, specifier, installedHash, lock, lockLocated);

      const lineList: string[] = [field('Package', pc.cyan(name))];
      if (envDir !== undefined) {
        lineList.push(field('Env', pc.green(envDir)));
      }

      if (resolution.status === 'available') {
        lineList.push(
          field(
            'Specifier',
            `${specifier}${' '.repeat(Math.max(1, 18 - specifier.length))}(resolved: ${resolution.entry.resolved})`,
          ),
          field('Status', pc.green('✅ Installed & Compiled')),
          field(
            'Registry Hash',
            `${shortHash(resolution.entry.registryHash)}${' '.repeat(Math.max(1, 18 - shortHash(resolution.entry.registryHash).length))}(${agreement.note})`,
          ),
        );
      } else {
        unavailableList.push(`${name}@${specifier}`);
        const lockedNote =
          agreement.lockedVersion !== undefined
            ? `; ${RAWBOX_LOCK_FILENAME} records ${agreement.lockedVersion}`
            : '';
        lineList.push(
          field('Specifier', `${specifier}  (resolved: not installed${lockedNote})`),
          field('Status', pc.red('❌ Unavailable — see the diagnostic below')),
          field(
            'Registry Hash',
            `${pc.dim('unavailable')}${' '.repeat(8)}(${agreement.note})`,
          ),
        );
      }

      lineList.push(field('Operations', describeOperations(usage, contractKeySet)));

      const typeboxNote =
        resolution.status === 'available' ? resolution.entry.typeboxVersionNote : undefined;
      if (typeboxNote) {
        lineList.push(field('Typebox', pc.dim('ℹ️ version note — see below')));
      }

      lineList.push(RULE);

      p.log.message(lineList.join('\n'));

      if (resolution.status === 'unavailable') {
        p.log.error(pc.red(resolution.reason));
      }
      if (typeboxNote) {
        typeboxNoteList.push(name);
        p.log.message(pc.dim(typeboxNote));
      }
      if (agreement.mismatch) {
        mismatchList.push(name);
        p.log.error(pc.red(agreement.mismatch));
      }

      if (contractKeySet) {
        const missingList = missingOperations(usage, contractKeySet);
        for (const operation of missingList) {
          missingOperationList.push(`${name} (${specifier}) → ${operation}`);
          p.log.error(
            pc.red(
              `Plugin "${name}" (${specifier}) has no operation "${operation}".\n` +
                `  Looked for contract "${operationDefinitionPath(operation)}".\n` +
                `  This registry provides:\n` +
                [...contractKeySet]
                  .sort()
                  .map((key) => `    - ${key}`)
                  .join('\n'),
            ),
          );
        }
      }
    }

    // -- 6. Outcome ---------------------------------------------------------
    const problemList: string[] = [];
    if (unavailableList.length > 0) {
      problemList.push(`${unavailableList.length} plugin(s) unavailable`);
    }
    if (mismatchList.length > 0) {
      problemList.push(`${mismatchList.length} ${RAWBOX_LOCK_FILENAME} mismatch(es)`);
    }
    if (missingOperationList.length > 0) {
      problemList.push(
        `${missingOperationList.length} operation(s) missing from their registry`,
      );
    }

    if (problemList.length > 0) {
      p.log.error(
        pc.red(
          `This workflow will not resolve: ${problemList.join(', ')}. ` +
            `Install with: npx rawbox-cli workspace setup <workspace file> [target folder]` +
            (mismatchList.length > 0
              ? `, then re-lock with: npx rawbox-cli workflow lock ${workflowPath}`
              : '.'),
        ),
      );
      p.outro(pc.red('❌ Plugin report complete — problems found.'));
      process.exit(1);
      return;
    }

    if (lockLocated && !lock) {
      p.log.warn(
        `No ${RAWBOX_LOCK_FILENAME} in "${path.dirname(rawboxLockPath(resolveFromDirectory))}" — ` +
          `resolving whatever is installed, with no integrity guarantee. ` +
          `Create one with: npx rawbox-cli workflow lock ${workflowPath}`,
      );
    }

    p.outro(pc.green('✅ All declared plugins resolve.'));
  } catch (error) {
    p.log.error(
      pc.red(
        `Failed to report plugins for workflow "${workflowPath}": ${getErrorMessage(error)}`,
      ),
    );
    process.exit(1);
  }
}
