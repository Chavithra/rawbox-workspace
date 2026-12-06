import { ok, err, type Result } from 'neverthrow';

import {
  descriptorFor,
  type BoxStrategy,
  type ReadBoxLocation,
  type WriteBoxLocation,
} from '@rawbox/store';
import type {
  Contract,
  ContractRegistry,
  ContractRegistryCache,
} from '@rawbox/plugin/core';

import type { RawboxLock } from './lock-types.js';
import {
  canonicalLockSpecifier,
  collectWorkflowDependencies,
} from './dependency-env.js';
import {
  checkFifoSeedIsList,
  collectLiteralBindingProblems,
  collectStorageOwnershipProblems,
} from './validation.js';
import { resolveKeyTable } from './key-table.js';
import type { ResolvedWorkflow, Seed, Workflow } from './workflow-types.js';
import {
  CONTROL_FLOW_OPERATION_PREFIX,
  TIMEOUT_MS_MAX,
  UNBOUNDED_TIMEOUT,
  type OutputRef,
  type ResolvedStep,
  type Step,
} from './step-types.js';

// ---------------------------------------------------------------------------
// Contract shapes
//
// The resolver reads exactly two fields off a contract, and both are
// host-execution policy rather than schema:
//
//   - `type`, to cross-check the `control-flow/` path convention against the
//     contract's real kind;
//   - `timeoutMs`, the bound a step's own `timeoutMs:` overrides.
//
// It deliberately reads neither `inputSchema` nor the other schemas. A seed
// value is checked against the field that consumes it in `validateSeedData`,
// on the resolved model, and keeping that split means the resolver never has to
// know what a schema is.
//
// A contract is *data from a third-party package*, not something this codebase
// typechecked: a plugin may be plain JavaScript, or compiled against an older
// `@rawbox/plugin` that had no `timeoutMs` at all. `Contract` now declares the
// field as `number | undefined`, which is what a well-behaved plugin provides
// and not what this layer may assume it holds — hence `BoundedContract`, which
// re-widens it to `unknown` so that reading it forces a check.
// ---------------------------------------------------------------------------

const CONTRACT_TYPE_OPERATION = 'operation';
const CONTRACT_TYPE_CONTROL_FLOW = 'control-flow';

/**
 * A contract as the resolver must treat one: `timeoutMs` widened back to
 * `unknown`.
 *
 * `Omit` is required rather than stylistic — an interface extending `Contract`
 * may only narrow a property, and `unknown` widens `number | undefined`.
 */
interface BoundedContract extends Omit<Contract, 'timeoutMs'> {
  timeoutMs?: unknown;
}

// ---------------------------------------------------------------------------
// Small text helpers — error quality is a deliverable, not polish.
// ---------------------------------------------------------------------------

/** Levenshtein distance, used only to suggest a nearest match in errors. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);

  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = current[j - 1]! + 1;
      const deletion = previous[j]! + 1;
      current[j] = Math.min(substitution, insertion, deletion);
    }
    previous = current;
  }

  return previous[b.length]!;
}

/**
 * Picks the closest candidate to `target`, or `undefined` when nothing is close
 * enough to be worth suggesting.
 */
function nearestMatch(
  target: string,
  candidates: readonly string[],
): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const distance = editDistance(target, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }

  if (best === undefined) return undefined;

  // Deliberately strict: the full candidate list is always printed, so a
  // missing suggestion costs nothing while a wrong one ("did you mean
  // @rawbox/rawbox-plugin-default?" for @acme/rawbox-plugin-kraken) actively
  // misleads. This admits typos and transpositions, not different names.
  const threshold = Math.max(2, Math.floor(Math.min(target.length, best.length) * 0.25));
  return bestDistance <= threshold ? best : undefined;
}

/**
 * Whether a value is a bound this runner could actually enforce: a whole number
 * of milliseconds from 1 to {@link TIMEOUT_MS_MAX}.
 *
 * The same predicate the SDK applies at registry setup and the same one the
 * document schema expresses as `Type.Integer({ minimum: 1, maximum: … })`. It
 * is restated here because the value being checked came out of a third-party
 * package rather than out of either of those.
 */
function isBoundedTimeoutMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= TIMEOUT_MS_MAX
  );
}

/**
 * Renders a rejected `timeoutMs` for a diagnostic.
 *
 * Guarded rather than a bare `JSON.stringify`, because the value came out of a
 * third-party package and may be a `BigInt`, a cycle or a `Symbol` — all of
 * which throw. A diagnostic that crashes while describing bad data is worse
 * than the bad data.
 */
function renderTimeoutValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Renders a bullet list, or a `(none)` marker when empty. */
function bulletList(items: readonly string[]): string {
  if (items.length === 0) return '  (none)';
  return items.map((item) => `  - ${item}`).join('\n');
}

/** Human-readable identity of a step, for error messages. */
function describeStep(step: Step, index: number): string {
  return step.label ? `step "${step.label}" (steps[${index}])` : `steps[${index}]`;
}

// ---------------------------------------------------------------------------
// Plugin → registry
//
// The `(packageName, canonicalSpecifier) → { registryHash, registryPath? }`
// mapping is supplied by the caller. It cannot be recovered from
// `ContractRegistryCache`, which is keyed by content hash: two versions of the
// same plugin can share an identical contract hash while living in separate
// env directories on disk, and a symlinked plugin loses its package name in
// `contractRegistryPath`. The caller has the pairing already from loading each
// `(plugin, specifier)` env.
// ---------------------------------------------------------------------------

/** What the caller reports for one loaded `(plugin, specifier)` dependency. */
export interface LoadedPluginRef {
  readonly registryHash: string;
  readonly registryPath?: string;
}

export type LoadedPluginEntry = string | LoadedPluginRef;

/** `(plugin, canonicalSpecifier) → hash` (or `{ registryHash, registryPath? }`). */
export type RegistryHashByDependency = Readonly<
  Record<string, Readonly<Record<string, LoadedPluginEntry>>>
>;

/** A declared `(plugin, specifier)` paired with the loaded registry that provides it. */
interface ResolvedPlugin {
  hash: string;
  registryPath?: string;
  registry: ContractRegistry<Contract>;
}

function dependencyKey(plugin: string, canonicalSpecifier: string): string {
  return `${plugin}\0${canonicalSpecifier}`;
}

function lookupLoadedPluginEntry(
  registryHashByDependency: RegistryHashByDependency,
  plugin: string,
  rawSpecifier: string,
): LoadedPluginRef | undefined {
  const bySpecifier = registryHashByDependency[plugin];
  if (!bySpecifier) return undefined;

  const canonical = canonicalLockSpecifier(rawSpecifier);
  const entry = bySpecifier[canonical] ?? bySpecifier[rawSpecifier];
  if (entry === undefined) return undefined;

  return typeof entry === 'string' ? { registryHash: entry } : entry;
}

function formatSuppliedDependencies(
  registryHashByDependency: RegistryHashByDependency,
): string[] {
  const entries: string[] = [];
  for (const [plugin, bySpecifier] of Object.entries(registryHashByDependency)) {
    for (const specifier of Object.keys(bySpecifier)) {
      entries.push(`${plugin}@${specifier}`);
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// resolveWorkflow
// ---------------------------------------------------------------------------

/**
 * Translates an authored workflow into the runtime model the XState machine consumes.
 *
 * - `(plugin, specifier)` → `contractRegistryHash` (plus `contractRegistryPath`
 *   when supplied), a lookup in `registryHashByDependency`. A step whose
 *   `(plugin, specifier)` was not loaded lists the loaded `plugin@specifier`
 *   entries and suggests the nearest package match.
 * - `operation:` → `definitionPath: "./<operation>.definition.js"`, including
 *   nested control-flow paths. An unmatched value lists the registry's contract
 *   keys and suggests the nearest.
 * - bare key and long form → `BoxLocation`, with the strategy taken from
 *   `storage.keys[key].strategy ?? storage.defaultStrategy`.
 * - each `storage.keys` entry's `seed:` → `seedData`, one `Seed` per write. A
 *   seed for an `lmdb-fifo` key MUST be a list and is expanded into one `Seed`
 *   per element; a non-list is an error naming the key and its strategy.
 * - the `control-flow/` operation-path convention is cross-checked against the
 *   contract's real `type`, which the schema layer cannot see.
 * - `timeoutMs` → the step's effective bound, `step.timeoutMs ??
 *   contract.timeoutMs ?? unbounded`. The document overrides rather than
 *   tightens, so `timeoutMs: unbounded` removes a bound the contract declared;
 *   the word itself does not survive, because an absent `timeoutMs` on the
 *   resolved step *is* unbounded. A contract whose own `timeoutMs` is malformed
 *   is an error naming the plugin, since no edit to the document can fix it.
 * - when `lock` is supplied, each `(plugin, specifier)` pair's registry hash is
 *   verified and a mismatch is a hard error naming the package and specifier.
 *
 * Every problem found is reported, not just the first: these documents are
 * authored by agents iterating against `workflow verify`, so a single pass
 * should surface the whole fix list.
 *
 * Pure: it reads no files. The caller supplies the lock.
 *
 * @param workflow - The parsed, schema-valid authoring document.
 * @param registryCache - Cache already populated with the workspace's plugins.
 *   Needed to reach each contract once its hash is known.
 * @param registryHashByDependency - `(plugin, specifier) → { registryHash, registryPath? }`
 *   produced by whoever loaded the plugins.
 * @param lock - Optional `rawbox.lock` contents to verify against.
 * @returns The resolved runtime workflow, or a multi-line diagnostic string.
 */
export function resolveWorkflow(
  workflow: Workflow,
  registryCache: ContractRegistryCache,
  registryHashByDependency: RegistryHashByDependency,
  lock?: RawboxLock,
): Result<ResolvedWorkflow, string> {
  const errors: string[] = [];
  const { storage } = workflow;

  // `resolveKeyTable` is the one place `keys:` is read — see `key-table.ts`.
  const { byKey, entryList } = resolveKeyTable(storage);

  const strategyFor = (key: string): BoxStrategy =>
    byKey.get(key)?.strategy ?? storage.defaultStrategy;

  const ownerFor = (key: string): string | undefined => byKey.get(key)?.workflow;

  // -- Rejected `{ value: … }` binding ---------------------------------------
  errors.push(...collectLiteralBindingProblems(workflow));

  // -- Writes to a key another workflow owns ---------------------------------
  errors.push(...collectStorageOwnershipProblems(workflow));

  // -- Plugin → registry -----------------------------------------------------
  const declaredDependencies = collectWorkflowDependencies(workflow);
  const suppliedPlugins = Object.keys(registryHashByDependency);
  const suppliedLabels = formatSuppliedDependencies(registryHashByDependency);
  const resolvedPlugins = new Map<string, ResolvedPlugin>();

  const pluginPathList: string[] = [];
  const seenPlugins = new Set<string>();

  for (const dep of declaredDependencies) {
    if (!seenPlugins.has(dep.plugin)) {
      seenPlugins.add(dep.plugin);
      pluginPathList.push(dep.plugin);
    }

    const canonicalSpec = canonicalLockSpecifier(dep.specifier);
    const key = dependencyKey(dep.plugin, canonicalSpec);
    const loadedRef = lookupLoadedPluginEntry(
      registryHashByDependency,
      dep.plugin,
      dep.specifier,
    );

    if (loadedRef === undefined) {
      const suggestion = nearestMatch(dep.plugin, suppliedPlugins);
      errors.push(
        `Plugin "${dep.plugin}" (${dep.specifier}) is referenced by this workflow, ` +
          `but no contract registry was loaded for it.\n` +
          `Registries were loaded for (${suppliedLabels.length}):\n` +
          `${bulletList(suppliedLabels)}` +
          (suggestion ? `\nDid you mean "${suggestion}"?` : '') +
          `\nInstall and compile the package, then retry ` +
          `(npx rawbox-cli workspace setup <workspace file> [target folder]).`,
      );
      continue;
    }

    const registry = registryCache.getContractRegistry(loadedRef.registryHash);
    if (!registry) {
      errors.push(
        `Plugin "${dep.plugin}" (${dep.specifier}) was loaded with contract registry hash ` +
          `${loadedRef.registryHash}, but no registry with that hash is in the cache.\n` +
          `The hash map and the registry cache disagree — they are produced together when ` +
          `a workspace's plugins are loaded, so this is a stale map rather than an ` +
          `authoring mistake.`,
      );
      continue;
    }

    resolvedPlugins.set(key, {
      hash: loadedRef.registryHash,
      ...(loadedRef.registryPath === undefined
        ? {}
        : { registryPath: loadedRef.registryPath }),
      registry,
    });
  }

  // -- rawbox.lock verification ----------------------------------------------
  // A missing lock means "resolve whatever is installed"; a missing *entry* in
  // a present lock is treated the same way, so a partially locked workspace is
  // usable. A present entry that disagrees is a hard error. Entries are keyed
  // by specifier too, so two steps pinning different versions of one package
  // each check their own lock entry.
  if (lock) {
    for (const dep of declaredDependencies) {
      const canonicalSpec = canonicalLockSpecifier(dep.specifier);
      const entry = lock.dependencies[dep.plugin]?.[canonicalSpec];
      const resolved = resolvedPlugins.get(dependencyKey(dep.plugin, canonicalSpec));
      if (!entry || !resolved) continue;
      if (entry.registryHash !== resolved.hash) {
        errors.push(
          `rawbox.lock mismatch for plugin "${dep.plugin}".\n` +
            `  specifier: ${canonicalSpec}\n` +
            `  locked   : ${entry.registryHash} (resolved version ${entry.resolved})\n` +
            `  installed: ${resolved.hash}\n` +
            `The installed package's contracts differ from the locked ones. ` +
            `Re-lock with: npx rawbox-cli workflow lock <workflow file>`,
        );
      }
    }
  }

  // -- Steps ----------------------------------------------------------------
  const stepList: ResolvedStep[] = [];

  workflow.steps.forEach((step, index) => {
    const where = describeStep(step, index);
    const canonicalSpec = canonicalLockSpecifier(step.specifier);
    const resolvedPlugin = resolvedPlugins.get(dependencyKey(step.plugin, canonicalSpec));
    // The "no registry loaded" error was already reported once per unique
    // `(plugin, specifier)`; repeating it per step would bury the real fix list.
    if (!resolvedPlugin) return;

    const definitionPath = `./${step.operation}.definition.js`;
    const contractKeys = Object.keys(resolvedPlugin.registry.contractRecord).sort();
    const contract = resolvedPlugin.registry.contractRecord[definitionPath] as
      | BoundedContract
      | undefined;

    if (!contract) {
      const suggestion = nearestMatch(definitionPath, contractKeys);
      const asOperation = (path: string): string =>
        path.replace(/^\.\//, '').replace(/\.definition\.js$/, '');
      errors.push(
        `${where}: operation "${step.operation}" was not found in plugin ` +
          `"${step.plugin}" (${step.specifier}) (looked for "${definitionPath}").\n` +
          `Operations provided by this plugin:\n` +
          `${bulletList(contractKeys.map(asOperation))}` +
          (suggestion ? `\nDid you mean "${asOperation(suggestion)}"?` : ''),
      );
      return;
    }

    // -- Control-flow cross-check -------------------------------------------
    const pathSaysControlFlow = step.operation.startsWith(
      CONTROL_FLOW_OPERATION_PREFIX,
    );
    const outputs =
      (step as { outputs?: Record<string, OutputRef> }).outputs ?? {};
    const declaresOutputs = Object.keys(outputs).length > 0;

    if (
      contract.type !== CONTRACT_TYPE_OPERATION &&
      contract.type !== CONTRACT_TYPE_CONTROL_FLOW
    ) {
      errors.push(
        `${where}: contract "${definitionPath}" in plugin "${step.plugin}" declares ` +
          `an unrecognised type "${contract.type}". Expected ` +
          `"${CONTRACT_TYPE_OPERATION}" or "${CONTRACT_TYPE_CONTROL_FLOW}".`,
      );
      return;
    }

    if (contract.type === CONTRACT_TYPE_CONTROL_FLOW && declaresOutputs) {
      errors.push(
        `${where}: operation "${step.operation}" resolves to a control-flow contract ` +
          `(type: "${CONTRACT_TYPE_CONTROL_FLOW}"), which produces no outputs, but the ` +
          `step declares outputs: ${Object.keys(outputs).join(', ')}.\n` +
          `Remove \`outputs:\`. Note that this step's operation path does not start ` +
          `with "${CONTROL_FLOW_OPERATION_PREFIX}", so the schema could not reject it.`,
      );
      return;
    }

    if (contract.type === CONTRACT_TYPE_OPERATION && pathSaysControlFlow) {
      errors.push(
        `${where}: operation "${step.operation}" is under "${CONTROL_FLOW_OPERATION_PREFIX}" ` +
          `but its contract in plugin "${step.plugin}" declares type ` +
          `"${CONTRACT_TYPE_OPERATION}".\n` +
          `The schema forbids \`outputs:\` on any step whose operation path starts with ` +
          `"${CONTROL_FLOW_OPERATION_PREFIX}", so this operation's outputs could never be ` +
          `written. Move the definition out of "${CONTROL_FLOW_OPERATION_PREFIX}", or ` +
          `declare its contract as "${CONTRACT_TYPE_CONTROL_FLOW}".`,
      );
      return;
    }

    // -- Bounded step -------------------------------------------------------
    const declaredContractTimeout: unknown = contract.timeoutMs;

    if (
      declaredContractTimeout !== undefined &&
      !isBoundedTimeoutMs(declaredContractTimeout)
    ) {
      errors.push(
        `${where}: contract "${definitionPath}" in plugin "${step.plugin}" declares ` +
          `an invalid timeoutMs (${renderTimeoutValue(declaredContractTimeout)}). ` +
          `A contract's timeoutMs must be a whole number of milliseconds from 1 to ` +
          `${TIMEOUT_MS_MAX}, or be omitted entirely to declare the component unbounded.\n` +
          `This is the plugin's own declaration, not this document's — nothing in ` +
          `this workflow can correct it. Report it to the plugin's author, or pin ` +
          `a version that does not carry it.`,
      );
      return;
    }

    const contractTimeoutMs = isBoundedTimeoutMs(declaredContractTimeout)
      ? declaredContractTimeout
      : undefined;

    const effectiveTimeout = step.timeoutMs ?? contractTimeoutMs;
    const resolvedTimeoutMs =
      effectiveTimeout === UNBOUNDED_TIMEOUT ? undefined : effectiveTimeout;

    // -- Storage locations --------------------------------------------------
    const inputRecord: Record<string, ReadBoxLocation> = {};
    const outputRecord: Record<string, WriteBoxLocation> = {};
    const errorRecord: Record<string, WriteBoxLocation> = {};

    for (const [field, ref] of Object.entries(step.inputs ?? {})) {
      const key = typeof ref === 'string' ? ref : ref.key;
      const strategy = strategyFor(key);
      const workflowName =
        (typeof ref === 'string' ? undefined : ref.workflow) ?? ownerFor(key);

      inputRecord[field] = {
        key,
        strategy,
        ...(workflowName === undefined ? {} : { workflow: workflowName }),
      };
    }

    for (const [field, ref] of Object.entries(outputs)) {
      const key = typeof ref === 'string' ? ref : ref.key;
      outputRecord[field] = { key, strategy: strategyFor(key) };
    }

    for (const [field, ref] of Object.entries(step.errors ?? {})) {
      const key = typeof ref === 'string' ? ref : ref.key;
      errorRecord[field] = { key, strategy: strategyFor(key) };
    }

    stepList.push({
      definitionLocation: {
        contractRegistryHash: resolvedPlugin.hash,
        definitionPath,
        ...(resolvedPlugin.registryPath === undefined
          ? {}
          : { contractRegistryPath: resolvedPlugin.registryPath }),
      },
      storageLocation: {
        error: errorRecord,
        input: inputRecord,
        output: outputRecord,
      },
      ...(step.label === undefined ? {} : { label: step.label }),
      ...(resolvedTimeoutMs === undefined ? {} : { timeoutMs: resolvedTimeoutMs }),
    });
  });

  // -- Seeds ----------------------------------------------------------------
  const seedData: Seed[] = [];

  for (const entry of entryList) {
    if (!entry.hasSeed) continue;

    const { key, strategy, seed: value, declaredAt } = entry;

    if (!descriptorFor(strategy).seedExpandsList) {
      seedData.push({ key, strategy, value });
      continue;
    }

    const shapeProblem = checkFifoSeedIsList({
      value,
      strategy,
      subject: declaredAt.seed!,
      strategyLabel: declaredAt.strategy,
    });
    if (shapeProblem) {
      errors.push(shapeProblem);
      continue;
    }

    for (const element of value as readonly unknown[]) {
      seedData.push({ key, strategy, value: element });
    }
  }

  if (errors.length > 0) {
    return err(
      `Failed to resolve workflow "${workflow.name}":\n\n${errors.join('\n\n')}`,
    );
  }

  return ok({
    name: workflow.name,
    pluginPathList,
    stepList,
    ...(seedData.length === 0 ? {} : { seedData }),
  });
}
