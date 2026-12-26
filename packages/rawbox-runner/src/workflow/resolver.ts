import { ok, err, type Result } from 'neverthrow';

import {
  descriptorFor,
  type BoxStrategy,
  type ReadBoxLocation,
  type WriteBoxLocation,
} from '@rawbox/store';
import {
  CONTRACT_TYPE,
  type Contract,
  type ContractRegistry,
  type ContractRegistryCache,
} from '@rawbox/plugin/core';

import {
  canonicalLockSpecifier,
  collectWorkflowDependencies,
  dependencyKey,
} from './dependency-env.js';
import {
  checkFifoSeedIsList,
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
  type StorageLocation,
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
// The `(packageName, canonicalSpecifier) → { registryHash, registryPath }`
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
  readonly registryPath: string;
}

/** `(plugin, canonicalSpecifier) → { registryHash, registryPath }`. */
export type RegistryHashByDependency = Readonly<
  Record<string, Readonly<Record<string, LoadedPluginRef>>>
>;

/** A declared `(plugin, specifier)` paired with the loaded registry that provides it. */
interface ResolvedPlugin {
  hash: string;
  registryPath: string;
  registry: ContractRegistry<Contract>;
}

function lookupLoadedPluginEntry(
  registryHashByDependency: RegistryHashByDependency,
  plugin: string,
  rawSpecifier: string,
): LoadedPluginRef | undefined {
  const bySpecifier = registryHashByDependency[plugin];
  if (!bySpecifier) return undefined;

  const canonical = canonicalLockSpecifier(rawSpecifier);
  return bySpecifier[canonical] ?? bySpecifier[rawSpecifier];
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
 * Translates an authored workflow into the runtime model the machine layer consumes.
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
 *
 * Every problem found is reported, not just the first: these documents are
 * authored by agents iterating against `workflow verify`, so a single pass
 * should surface the whole fix list.
 *
 * Pure: it reads no files. `rawbox.lock` is checked by `verifyRawboxLock`,
 * before this runs.
 *
 * @param workflow - A document accepted by `validateWorkflowType`, which has
 *   already rejected `{ value: … }` literals and writes to another workflow's key.
 * @param registryCache - Cache already populated with the workspace's plugins.
 *   Needed to reach each contract once its hash is known.
 * @param registryHashByDependency - `(plugin, specifier) → { registryHash, registryPath }`
 *   produced by whoever loaded the plugins.
 * @returns The resolved runtime workflow, or a multi-line diagnostic string.
 */
export function resolveWorkflow(
  workflow: Workflow,
  registryCache: ContractRegistryCache,
  registryHashByDependency: RegistryHashByDependency,
): Result<ResolvedWorkflow, string> {
  const { storage } = workflow;

  // `resolveKeyTable` is the one place `keys:` is read — see `key-table.ts`.
  const { byKey, entryList } = resolveKeyTable(storage);

  const keyLocations: KeyLocations = {
    strategyFor: (key) => byKey.get(key)?.strategy ?? storage.defaultStrategy,
    ownerFor: (key) => byKey.get(key)?.owner?.workflow,
  };

  const plugins = resolvePlugins(
    collectWorkflowDependencies(workflow),
    registryCache,
    registryHashByDependency,
  );

  const stepList: ResolvedStep[] = [];
  const stepErrors: string[] = [];
  workflow.steps.forEach((step, index) => {
    const resolved = resolveStep(step, index, plugins.resolvedPlugins, keyLocations);
    if (resolved === undefined) return;
    if (resolved.isErr()) stepErrors.push(resolved.error);
    else stepList.push(resolved.value);
  });

  const seeds = resolveSeeds(entryList);

  const errors = [...plugins.errors, ...stepErrors, ...seeds.errors];
  if (errors.length > 0) {
    return err(
      `Failed to resolve workflow "${workflow.name}":\n\n${errors.join('\n\n')}`,
    );
  }

  return ok({
    name: workflow.name,
    pluginPathList: plugins.pluginPathList,
    stepList,
    ...(seeds.seedData.length === 0 ? {} : { seedData: seeds.seedData }),
  });
}

// ---------------------------------------------------------------------------
// Stages of resolveWorkflow
// ---------------------------------------------------------------------------

/** How a storage key maps to its strategy and owning workflow. */
interface KeyLocations {
  strategyFor(key: string): BoxStrategy;
  ownerFor(key: string): string | undefined;
}

interface PluginResolution {
  /** Each distinct plugin name, in first-declared order. */
  pluginPathList: string[];
  /** Keyed by `dependencyKey(plugin, canonicalSpecifier)`. */
  resolvedPlugins: Map<string, ResolvedPlugin>;
  errors: string[];
}

/** Pairs every declared `(plugin, specifier)` with its loaded registry. */
function resolvePlugins(
  declaredDependencies: ReturnType<typeof collectWorkflowDependencies>,
  registryCache: ContractRegistryCache,
  registryHashByDependency: RegistryHashByDependency,
): PluginResolution {
  const errors: string[] = [];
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
      registryPath: loadedRef.registryPath,
      registry,
    });
  }

  return { pluginPathList, resolvedPlugins, errors };
}

/**
 * Resolves one step, or returns `undefined` when its plugin has no registry:
 * that error was already reported once per unique `(plugin, specifier)`, and
 * repeating it per step would bury the real fix list.
 */
function lookupStepContract(
  step: Step,
  where: string,
  resolvedPlugin: ResolvedPlugin,
): Result<{ contract: BoundedContract; definitionPath: string }, string> {
  const definitionPath = `./${step.operation}.definition.js`;
  const contract: BoundedContract | undefined =
    resolvedPlugin.registry.contractRecord[definitionPath];

  if (!contract) {
    const contractKeys = Object.keys(resolvedPlugin.registry.contractRecord).sort();
    const suggestion = nearestMatch(definitionPath, contractKeys);
    const asOperation = (contractPath: string): string =>
      contractPath.replace(/^\.\//, '').replace(/\.definition\.js$/, '');
    return err(
      `${where}: operation "${step.operation}" was not found in plugin ` +
        `"${step.plugin}" (${step.specifier}) (looked for "${definitionPath}").\n` +
        `Operations provided by this plugin:\n` +
        `${bulletList(contractKeys.map(asOperation))}` +
        (suggestion ? `\nDid you mean "${asOperation(suggestion)}"?` : ''),
    );
  }

  return ok({ contract, definitionPath });
}

function resolveStep(
  step: Step,
  index: number,
  resolvedPlugins: ReadonlyMap<string, ResolvedPlugin>,
  keyLocations: KeyLocations,
): Result<ResolvedStep, string> | undefined {
  const where = describeStep(step, index);
  const resolvedPlugin = resolvedPlugins.get(dependencyKey(step.plugin, step.specifier));
  if (!resolvedPlugin) return undefined;

  const contractResult = lookupStepContract(step, where, resolvedPlugin);
  if (contractResult.isErr()) return err(contractResult.error);
  const { contract, definitionPath } = contractResult.value;

  const outputs = step.outputs ?? {};
  const kindProblem = checkContractKind(step, where, contract, definitionPath, outputs);
  if (kindProblem !== undefined) return err(kindProblem);

  const timeout = resolveEffectiveTimeout(step, where, contract, definitionPath);
  if (timeout.isErr()) return err(timeout.error);
  const resolvedTimeoutMs = timeout.value;

  const { retry } = step;
  return ok({
    definitionLocation: {
      contractRegistryHash: resolvedPlugin.hash,
      definitionPath,
      contractRegistryPath: resolvedPlugin.registryPath,
    },
    storageLocation: resolveStorageLocation(step, outputs, keyLocations),
    ...(step.label === undefined ? {} : { label: step.label }),
    ...(resolvedTimeoutMs === undefined ? {} : { timeoutMs: resolvedTimeoutMs }),
    ...(retry === undefined ? {} : { retry }),
  });
}

/**
 * Cross-checks the `control-flow/` operation-path convention against the
 * contract's real `type`. Returns the diagnostic, or `undefined` when they agree.
 */
function checkContractKind(
  step: Step,
  where: string,
  contract: BoundedContract,
  definitionPath: string,
  outputs: Record<string, OutputRef>,
): string | undefined {
  if (
    contract.type !== CONTRACT_TYPE.OPERATION &&
    contract.type !== CONTRACT_TYPE.CONTROL_FLOW
  ) {
    return (
      `${where}: contract "${definitionPath}" in plugin "${step.plugin}" declares ` +
      `an unrecognised type "${contract.type}". Expected ` +
      `"${CONTRACT_TYPE.OPERATION}" or "${CONTRACT_TYPE.CONTROL_FLOW}".`
    );
  }

  if (contract.type === CONTRACT_TYPE.CONTROL_FLOW && Object.keys(outputs).length > 0) {
    return (
      `${where}: operation "${step.operation}" resolves to a control-flow contract ` +
      `(type: "${CONTRACT_TYPE.CONTROL_FLOW}"), which produces no outputs, but the ` +
      `step declares outputs: ${Object.keys(outputs).join(', ')}.\n` +
      `Remove \`outputs:\`. Note that this step's operation path does not start ` +
      `with "${CONTROL_FLOW_OPERATION_PREFIX}", so the schema could not reject it.`
    );
  }

  if (
    contract.type === CONTRACT_TYPE.OPERATION &&
    step.operation.startsWith(CONTROL_FLOW_OPERATION_PREFIX)
  ) {
    return (
      `${where}: operation "${step.operation}" is under "${CONTROL_FLOW_OPERATION_PREFIX}" ` +
      `but its contract in plugin "${step.plugin}" declares type ` +
      `"${CONTRACT_TYPE.OPERATION}".\n` +
      `The schema forbids \`outputs:\` on any step whose operation path starts with ` +
      `"${CONTROL_FLOW_OPERATION_PREFIX}", so this operation's outputs could never be ` +
      `written. Move the definition out of "${CONTROL_FLOW_OPERATION_PREFIX}", or ` +
      `declare its contract as "${CONTRACT_TYPE.CONTROL_FLOW}".`
    );
  }

  return undefined;
}

/**
 * The step's effective bound, `step.timeoutMs ?? contract.timeoutMs`, with
 * `unbounded` (and no declaration at all) as `undefined`.
 */
function resolveEffectiveTimeout(
  step: Step,
  where: string,
  contract: BoundedContract,
  definitionPath: string,
): Result<number | undefined, string> {
  const declaredContractTimeout: unknown = contract.timeoutMs;

  if (
    declaredContractTimeout !== undefined &&
    !isBoundedTimeoutMs(declaredContractTimeout)
  ) {
    return err(
      `${where}: contract "${definitionPath}" in plugin "${step.plugin}" declares ` +
        `an invalid timeoutMs (${renderTimeoutValue(declaredContractTimeout)}). ` +
        `A contract's timeoutMs must be a whole number of milliseconds from 1 to ` +
        `${TIMEOUT_MS_MAX}, or be omitted entirely to declare the component unbounded.\n` +
        `This is the plugin's own declaration, not this document's — nothing in ` +
        `this workflow can correct it. Report it to the plugin's author, or pin ` +
        `a version that does not carry it.`,
    );
  }

  const contractTimeoutMs = isBoundedTimeoutMs(declaredContractTimeout)
    ? declaredContractTimeout
    : undefined;

  const effectiveTimeout = step.timeoutMs ?? contractTimeoutMs;
  return ok(effectiveTimeout === UNBOUNDED_TIMEOUT ? undefined : effectiveTimeout);
}

/** A storage ref's key, whichever of the shorthand and long forms it uses. */
function refKey(ref: string | { key: string }): string {
  return typeof ref === 'string' ? ref : ref.key;
}

function resolveStorageLocation(
  step: Step,
  outputs: Record<string, OutputRef>,
  { strategyFor, ownerFor }: KeyLocations,
): StorageLocation {
  const input: Record<string, ReadBoxLocation> = {};
  const output: Record<string, WriteBoxLocation> = {};
  const error: Record<string, WriteBoxLocation> = {};

  for (const [field, ref] of Object.entries(step.inputs ?? {})) {
    const key = refKey(ref);
    const workflowName =
      (typeof ref === 'string' ? undefined : ref.workflow) ?? ownerFor(key);

    input[field] = {
      key,
      strategy: strategyFor(key),
      ...(workflowName === undefined ? {} : { workflow: workflowName }),
    };
  }

  for (const [field, ref] of Object.entries(outputs)) {
    const key = refKey(ref);
    output[field] = { key, strategy: strategyFor(key) };
  }

  for (const [field, ref] of Object.entries(step.errors ?? {})) {
    const key = refKey(ref);
    error[field] = { key, strategy: strategyFor(key) };
  }

  return { error, input, output };
}

/** One `Seed` per write; an `lmdb-fifo` list seed expands to one per element. */
function resolveSeeds(
  entryList: ReturnType<typeof resolveKeyTable>['entryList'],
): { seedData: Seed[]; errors: string[] } {
  const seedData: Seed[] = [];
  const errors: string[] = [];

  for (const entry of entryList) {
    const { key, strategy, seed, declaredAt } = entry;
    if (seed === undefined) continue;
    const { value } = seed;

    if (!descriptorFor(strategy).seedExpandsList) {
      seedData.push({ key, strategy, value });
      continue;
    }

    const shapeProblem = checkFifoSeedIsList({
      value,
      strategy,
      subject: seed.declaredAt,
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

  return { seedData, errors };
}
