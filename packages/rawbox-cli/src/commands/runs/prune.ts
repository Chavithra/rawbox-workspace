/**
 * `runs prune [workspace] [--keep N | --older-than D | --max-bytes B]` — the
 * CLI-facing wrapper around `runs/prune.ts`'s `pruneRuns`
 * (OBSERVABILITY.md, "Retention"). Flags override a workspace's own
 * `logs.prune:`; `--keep` falls back to a built-in default
 * (`DEFAULT_PRUNE_KEEP`) when neither supplies one — `--max-bytes` does not,
 * and stays unset (no bound of that kind) unless a flag or the workspace
 * document supplies it. All three are resolved by `@rawbox/runner`'s
 * `resolveLogsConfig` (`workspace/logs.ts`) — CLI flag > `logs.prune:` >
 * built-in default, per bound.
 *
 * `workspace` is optional, like `runs list`, but must be a document or a
 * directory holding one, never a bare name: given, only that
 * workspace's runs are pruned, against *that* workspace's own `logs.prune:`.
 * Omitted, every `.rawbox/runs` directory found under `cwd` is pruned
 * independently — and **each now answers for itself**: the workspace
 * document found directly alongside its target folder (the default
 * `<workspaceDir>/.rawbox` layout — see {@link findWorkspaceDocumentIn})
 * supplies that workspace's own bounds, rather than every workspace under
 * `cwd` sharing one project-wide file the way `rawbox.config.json` did. A
 * target folder with no single workspace document beside it (a customised
 * `targetFolder:` pointing elsewhere) uses the built-in default. A workspace
 * document that exists but does not load is reported and its target is not
 * pruned; the other targets still are, and the command exits 1.
 */

import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { ok, err, type Result } from 'neverthrow';
import {
  findWorkspaceDocumentIn,
  loadAndValidateWorkspace,
  resolveLogsConfig,
  type LogsOverride,
} from '@rawbox/runner';

import { getErrorMessage } from '../../utils/error.js';
import { numericOptionProblem } from '../../utils/numeric-options.js';
import { formatBytes } from '../../runs/format.js';
import { findTargetSubdirs } from '../../workspace/target-scan.js';
import { resolveStoreTarget } from '../../store/target.js';
import { pruneOptionsFromResolvedLogs, pruneRuns, type PruneOptions, type PruneResult } from '../../runs/prune.js';
import type { ExitCode } from '../../utils/exit.js';

interface RunsPruneOptions {
  workspace?: string;
  keep?: number;
  olderThanDays?: number;
  maxBytes?: number;
  output?: 'text' | 'json';
  cwd?: string;
}

function printResult(targetFolder: string, result: PruneResult): void {
  if (result.prunedList.length === 0) {
    p.log.info(`${targetFolder}: nothing to prune — ${result.survivorCount} run(s) already within bounds.`);
    return;
  }
  p.log.info(
    `${targetFolder}: pruned ${result.prunedList.length} run(s), freeing ` +
      `${formatBytes(result.bytesFreed)} — ${result.survivorCount} remaining.`,
  );
  for (const pruned of result.prunedList) {
    console.log(`  - ${pruned.runId} (${formatBytes(pruned.bytes)})`);
  }
}

/**
 * One target folder to prune, paired with the workspace document (if any)
 * that answers for its `logs.prune:` bounds.
 *
 * `workspaceFile` is `undefined` only when the no-argument scan finds zero or
 * several workspace documents directly beside a `.rawbox` target folder
 * (`findWorkspaceDocumentIn`); that target is pruned by the built-in default,
 * the same way a workspace declaring no `logs:` block is.
 */
interface PruneTarget {
  targetFolder: string;
  workspaceFile: string | undefined;
}

/**
 * Resolves `logs.prune:` for one target, folding in the CLI's own flags.
 *
 * A workspace document that exists but does not load is an `Err`: the
 * built-in defaults are not that workspace's bounds, and pruning by them
 * could delete runs its own `logs.prune:` keeps.
 */
async function resolvePruneOptions(
  target: PruneTarget,
  override: LogsOverride,
): Promise<Result<PruneOptions, string>> {
  if (target.workspaceFile === undefined) {
    return ok(pruneOptionsFromResolvedLogs(resolveLogsConfig({ override }).prune));
  }
  const loaded = await loadAndValidateWorkspace(target.workspaceFile);
  if (loaded.isErr()) {
    return err(
      `Not pruning "${target.targetFolder}": its workspace document "${target.workspaceFile}" ` +
        `does not load, so its logs.prune bounds are unknown.\n  ${loaded.error}`,
    );
  }
  return ok(
    pruneOptionsFromResolvedLogs(resolveLogsConfig({ workspace: loaded.value, override }).prune),
  );
}

/** The CLI's own flags as a `logs.prune:` override — the highest precedence over every target's own bounds. */
function pruneOverrideFrom(options: RunsPruneOptions): LogsOverride {
  return {
    prune: {
      ...(options.keep !== undefined ? { keep: options.keep } : {}),
      ...(options.olderThanDays !== undefined ? { olderThanDays: options.olderThanDays } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    },
  };
}

/** The one target a `workspace` argument names. A bare name is refused: see the comment inside. */
async function resolveNamedTarget(workspace: string, cwd: string): Promise<Result<PruneTarget[], string>> {
  const resolved = await resolveStoreTarget(workspace, cwd);
  if (resolved.isErr()) {
    return err(`Nothing was pruned: ${resolved.error}`);
  }
  const { targetFolder, workspaceDocPath } = resolved.value;
  if (workspaceDocPath === undefined) {
    // A bare name is looked up by its data folder, and an unknown one falls
    // back to the only root found. That is harmless for a read; here it
    // would delete another workspace's runs.
    return err(
      `Nothing was pruned: "${workspace}" is not a workspace document, ` +
        `nor a directory holding one.`,
    );
  }
  return ok([{ targetFolder, workspaceFile: workspaceDocPath }]);
}

/**
 * Every `.rawbox/runs` under `cwd`. Each hit answers for itself: the workspace
 * document (if exactly one) found directly beside *this* target folder, not
 * one document shared across every workspace under `cwd`.
 */
async function scanTargets(cwd: string): Promise<PruneTarget[]> {
  const hitList = await findTargetSubdirs(cwd, 'runs');
  return Promise.all(
    hitList.map(async (hit) => ({
      targetFolder: hit.targetFolder,
      workspaceFile: await findWorkspaceDocumentIn(path.dirname(hit.targetFolder)),
    })),
  );
}

async function resolveTargets(options: RunsPruneOptions, cwd: string): Promise<Result<PruneTarget[], string>> {
  try {
    return options.workspace !== undefined
      ? await resolveNamedTarget(options.workspace, cwd)
      : ok(await scanTargets(cwd));
  } catch (error) {
    return err(`Failed to resolve target folder(s): ${getErrorMessage(error)}`);
  }
}

async function pruneAllTargets(
  targetList: readonly PruneTarget[],
  options: RunsPruneOptions,
): Promise<ExitCode> {
  // Built once: the flags do not vary per target folder.
  const override = pruneOverrideFrom(options);
  const jsonResultList: Array<{ targetFolder: string; result: PruneResult }> = [];
  let anyTargetRefused = false;

  for (const target of targetList) {
    const effectiveOptions = await resolvePruneOptions(target, override);
    if (effectiveOptions.isErr()) {
      p.log.error(pc.red(effectiveOptions.error));
      anyTargetRefused = true;
      continue;
    }
    const result = await pruneRuns(target.targetFolder, effectiveOptions.value);

    if (options.output === 'json') {
      jsonResultList.push({ targetFolder: target.targetFolder, result });
    } else {
      printResult(target.targetFolder, result);
    }
  }

  if (options.output === 'json') {
    console.log(JSON.stringify(jsonResultList, null, 2));
  }
  return anyTargetRefused ? 1 : 0;
}

export async function runsPruneCommand(options: RunsPruneOptions = {}): Promise<ExitCode> {
  const cwd = options.cwd ?? process.cwd();

  const optionProblem = numericOptionProblem([
    ['--keep', options.keep, { integer: true, min: 0 }],
    ['--older-than', options.olderThanDays, { integer: false, min: 0 }],
    ['--max-bytes', options.maxBytes, { integer: true, min: 0 }],
  ]);
  if (optionProblem !== undefined) {
    p.log.error(pc.red(optionProblem));
    return 1;
  }

  const targetResult = await resolveTargets(options, cwd);
  if (targetResult.isErr()) {
    p.log.error(pc.red(targetResult.error));
    return 1;
  }
  const targetList = targetResult.value;

  if (targetList.length === 0) {
    if (options.output === 'json') {
      console.log(JSON.stringify([], null, 2));
    } else {
      p.log.info('No runs directories found.');
    }
    return 0;
  }

  return pruneAllTargets(targetList, options);
}
