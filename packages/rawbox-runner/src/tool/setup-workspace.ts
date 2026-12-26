import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Compile } from 'typebox/compile';
import { ok, err, type Result } from 'neverthrow';

import { Workspace, resolveTargetFolder, workspaceKindError } from '../workspace/workspace-types.js';
import { resolveWorkspaceWorkflowPath } from '../workspace/workflow-path.js';
import { type Workflow } from '../workflow/workflow-types.js';
import {
  DEPENDENCY_ENVS_DIRNAME,
  DEPENDENCY_ENV_HASH_PATTERN,
  DEPENDENCY_ENV_READY_FILENAME,
  DEPENDENCY_ENV_SETUP_LOCK_FILENAME,
  PLUGINS_SETUP_LOCK_DIRNAME,
  collectWorkflowDependencies,
  groupDependencyEnvs,
  normalizeDependencySpecifier,
  resolveDependencyEnvDir,
  type DependencyEnvGroup,
  type PluginDependency,
} from '../workflow/dependency-env.js';
import { formatValidationErrors } from '../workflow/validation.js';
import { loadWorkflowFile } from '../workflow/load-workflow.js';
import { parseConfig } from '../utils/config.js';
import { getErrorCode, getErrorMessage } from '../utils/error.js';
import { isPlainObject } from '../utils/guards.js';
import { acquireFileLock, releaseFileLock, withFileLock } from '../utils/file-lock.js';


const workspaceValidator = Compile(Workspace);

const execFileAsync = promisify(execFile);

/** Env installs `setupWorkspace` runs at once when `SetupOptions.concurrency` is unset. */
const DEFAULT_SETUP_CONCURRENCY = 2;

/**
 * Upper bound on the output buffered from one `npm install`. Only stderr is
 * ever read, but `execFile` buffers both streams and kills the child when
 * either overflows, so the bound has to be generous rather than tight.
 */
const NPM_INSTALL_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Why `--install-links` fails more often than it looks like it should.
 *
 * Without the flag npm *links* a `file:` dependency: it symlinks the directory
 * and never looks at that package's own dependencies, so an unpublished one is
 * simply never consulted. `--install-links` copies instead, which forces npm to
 * build a real dependency tree for the copied package — and a workspace-internal
 * dependency that was only ever resolved by hoisting (`@rawbox/plugin: "*"` in
 * this monorepo) is then looked up in the registry and 404s.
 *
 * So the flag works for a self-contained plugin whose dependencies are all
 * published, and cannot work for a local monorepo plugin. That is worth stating
 * outright, because the failure surfaces as a 404 for a package the user never
 * wrote down.
 */
const INSTALL_LINKS_HINT =
  `\`--install-links\` copies each \`file:\` plugin instead of linking it, so npm must ` +
  `resolve that plugin's own dependencies — including its peers — from the registry. A ` +
  `plugin needing an unpublished package cannot be installed this way; the 404 above ` +
  `names it. Re-run without \`--install-links\` to link the plugin instead, which ` +
  `resolves its dependencies from where it already lives.\n\n` +
  `Do not reach for \`--legacy-peer-deps\` to force this through: it makes the install ` +
  `succeed while leaving the peer absent, so the copied plugin fails later with ` +
  `"Cannot find package" at the moment it is imported. An install-time 404 is the better ` +
  `of the two failures.`;

export async function loadAndValidateWorkspace(workspacePath: string): Promise<Result<Workspace, string>> {
  const absoluteWorkspacePath = path.resolve(workspacePath);
  
  try {
    const content = await fs.readFile(absoluteWorkspacePath, 'utf-8');
    const parsed = parseConfig(content, absoluteWorkspacePath);
    if (parsed.isErr()) {
      return err(parsed.error);
    }
    const workspaceData: unknown = parsed.value;

    // Identity before schema, for the same reason `validateWorkflowType` checks
    // it first: a document with no `kind:` is missing exactly one line, and
    // saying so beats a schema error reading `Path "/kind" : Expected required
    // property`.
    const kindError = workspaceKindError(workspaceData, absoluteWorkspacePath);
    if (kindError !== undefined) {
      return err(kindError);
    }

    if (!workspaceValidator.Check(workspaceData)) {
      const errorDetails = formatValidationErrors(
        workspaceValidator.Errors(workspaceData),
        workspaceData,
      );
      return err(`Workspace JSON validation failed for "${absoluteWorkspacePath}":\n${errorDetails}`);
    }
    
    return ok(workspaceData);
  } catch (e) {
    return err(`Failed to read or parse workspace JSON at "${absoluteWorkspacePath}": ${getErrorMessage(e)}`);
  }
}

/**
 * Reads a workspace document and answers where its plugins live on disk.
 *
 * Every command that resolves a declared package — `workflow verify`,
 * `workflow lock`, `plugin info` — has to agree with `workflow run` about this,
 * or a workspace that declares `targetFolder:` would run fine while the tooling
 * meant to check it ahead of time reported the plugins as missing.
 *
 * An unreadable or invalid document falls back to the workspace directory
 * rather than failing: every caller already reports document problems through
 * its own validation path, and none of them should die inside a path lookup.
 * The fallback is **named**, though — `fallbackReason` carries why — because a
 * document that declares `targetFolder: ../shared` and has one schema error
 * would otherwise send plugin resolution and the LMDB data directory
 * somewhere its author never wrote, with nothing saying so.
 */
export interface ResolvedWorkspaceTargetFolder {
  readonly targetFolder: string;
  /**
   * Set when the workspace document could not be loaded and `targetFolder`
   * is the workspace directory by fallback rather than by declaration.
   */
  readonly fallbackReason?: string;
}

export async function resolveWorkspaceTargetFolder(
  workspacePath: string,
): Promise<ResolvedWorkspaceTargetFolder> {
  const workspaceDir = path.dirname(path.resolve(workspacePath));
  const workspaceResult = await loadAndValidateWorkspace(workspacePath);
  return workspaceResult.isOk()
    ? { targetFolder: resolveTargetFolder(workspaceDir, workspaceResult.value) }
    : { targetFolder: workspaceDir, fallbackReason: workspaceResult.error };
}

/**
 * A validated workflow paired with the relative path — as written in the
 * workspace's `workflowPathList` — it was loaded from.
 *
 * The path travels with the workflow (rather than being re-derived later)
 * because {@link setupWorkspace} needs it to name *which* workflows use an env
 * whose install failed, and by then the workflow object alone no longer
 * carries that information.
 */
export interface LoadedWorkflow {
  /** As declared in `workspace.workflowPathList`, e.g. `./workflows/a.workflow.yaml`. */
  readonly path: string;
  readonly workflow: Workflow;
}

/**
 * Loads and validates all workflows listed in the workspace from their relative
 * paths.
 *
 * Goes through `validateWorkflowType` rather than compiling `Workflow` here, so
 * that every entry point that reads a workflow document gets the same
 * diagnostics rather than a union branch dump.
 */
export async function loadAndValidateWorkflows(workspacePath: string, workspace: Workspace): Promise<Result<LoadedWorkflow[], string>> {
  const workspaceDir = path.dirname(path.resolve(workspacePath));
  const workflows: LoadedWorkflow[] = [];

  for (const relWorkflowPath of workspace.workflowPathList) {
    const absoluteWorkflowPath = resolveWorkspaceWorkflowPath(
      workspaceDir,
      relWorkflowPath,
    );
    try {
      const loaded = await loadWorkflowFile(absoluteWorkflowPath, absoluteWorkflowPath);
      if (loaded.isErr()) {
        return err(
          loaded.error.kind === 'unparsable'
            ? `Workflow "${relWorkflowPath}" could not be parsed: ${loaded.error.message}`
            : `Workflow validation failed for "${relWorkflowPath}":\n${loaded.error.message}`,
        );
      }

      workflows.push({ path: relWorkflowPath, workflow: loaded.value });
    } catch (e) {
      return err(`Failed to read or parse workflow JSON at "${relWorkflowPath}": ${getErrorMessage(e)}`);
    }
  }

  return ok(workflows);
}

/** Knobs shared by `setupDependencyEnv` and `setupWorkspace`. */
export interface SetupOptions {
  /**
   * Pass `--install-links` to `npm install`.
   *
   * npm treats a `file:` dependency as a **link**: it symlinks the package and
   * does not install that package's own dependencies into the env, so the env
   * holds the symlink and nothing else. That is the default here on purpose —
   * a symlinked plugin keeps the local development loop live, since editing
   * and rebuilding the plugin is picked up by the next run with no second
   * `workspace setup`.
   *
   * `--install-links` makes npm *copy* the package and install its transitive
   * dependencies, producing an env that is self-contained and portable at the
   * cost of being a snapshot: further edits to the plugin are invisible until
   * setup is run again. Opt in when the target folder is going to be moved to a
   * machine that has not installed the plugin independently.
   */
  installLinks?: boolean | undefined;
  /**
   * `setupWorkspace` only: after every install succeeded, delete each
   * `envs/<16-hex>/` directory no workflow of the workspace references.
   * Defaults to `true`.
   *
   * An env holding `.rawbox-setup.lock` is skipped, since some process is
   * installing into it right now. Nothing else is checked — in particular not
   * whether a running daemon still resolves from an unreferenced env, because
   * the run registry belongs to `@rawbox/cli`. That is acceptable because only
   * an explicit `workspace setup` prunes, never a run's auto-setup.
   */
  pruneStaleEnvs?: boolean | undefined;
  /**
   * `setupWorkspace` only: how many env installs may run at once. Defaults
   * to 2 — enough to overlap one install's network wait with another's
   * linking, without several npm processes contending for one tarball cache.
   */
  concurrency?: number | undefined;
  /**
   * `setupWorkspace` only: wraps each env's install. Defaults to
   * {@link withDirectoryLock}, the same file `workflow run`'s auto-setup
   * locks, so the two serialize across processes.
   */
  withEnvLock?: (<T>(envDir: string, fn: () => Promise<T>) => Promise<T>) | undefined;
  /**
   * Wraps an auto-install at `<workspaceDir>/plugins/` when `plugins/package.json`
   * defines an npm workspace, so concurrent `workspace setup` and `run` auto-setup
   * processes serialize `npm install` inside `plugins/` using `<targetFolder>/.plugins-setup`.
   * Defaults to {@link withDirectoryLock}.
   */
  withPluginsLock?: (<T>(lockDir: string, fn: () => Promise<T>) => Promise<T>) | undefined;
}

/** Runs `fn` holding `<directory>/.rawbox-setup.lock`, waiting for any other holder. */
function withDirectoryLock<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  return withFileLock(path.join(directory, DEPENDENCY_ENV_SETUP_LOCK_FILENAME), fn);
}

/** What `.rawbox-env-ready.json` records about a finished install. */
interface DependencyEnvReadyMarker {
  hash: string;
  plugin: string;
  specifier: string;
  installLinks: boolean;
  installedAt: string;
}

function hasNonEmptyDependencyRecord(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}

async function readPackageJsonObject(dir: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function isNpmWorkspaceRoot(dir: string): Promise<boolean> {
  const pkg = await readPackageJsonObject(dir);
  return pkg !== undefined && Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0;
}

function isStrictlyInsideDir(rootDir: string, targetDir: string): boolean {
  const rel = path.relative(rootDir, targetDir);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function declaresAnyDependencies(pkg: Record<string, unknown>): boolean {
  return (
    hasNonEmptyDependencyRecord(pkg.dependencies) ||
    hasNonEmptyDependencyRecord(pkg.devDependencies) ||
    hasNonEmptyDependencyRecord(pkg.peerDependencies)
  );
}

/**
 * Propagates the workspace's `.npmrc` into `destDir` byte-for-byte when the
 * workspace defines one, keeping `<workspaceDir>/.npmrc` as the single source
 * of truth. Used for both `<targetFolder>/envs/<hash>/` (which is its own npm
 * project root, so npm will not walk up to the workspace's `.npmrc`) and
 * `<workspaceDir>/plugins/`.
 */
async function copyWorkspaceNpmrc(workspaceDir: string, destDir: string): Promise<void> {
  try {
    await fs.copyFile(path.join(path.resolve(workspaceDir), '.npmrc'), path.join(destDir, '.npmrc'));
  } catch (e) {
    if (getErrorCode(e) !== 'ENOENT') {
      throw e;
    }
    // No workspace `.npmrc` — ambient npm configuration applies.
  }
}

/** What `npm` wrote to stderr, from the error `execFile` rejects with. */
function npmStderrOf(error: unknown): string | undefined {
  return isPlainObject(error) && typeof error.stderr === 'string'
    ? error.stderr.trim()
    : undefined;
}

async function runNpmInstall(cwd: string, targetLabel: string): Promise<Result<void, string>> {
  try {
    await execFileAsync('npm', ['install'], {
      cwd,
      encoding: 'utf-8',
      maxBuffer: NPM_INSTALL_MAX_BUFFER,
      shell: process.platform === 'win32',
    });
    return ok(undefined);
  } catch (e) {
    const npmOutput = npmStderrOf(e);
    return err(
      `Failed to install dependencies for ${targetLabel} with \`npm install\`.` +
        (npmOutput ? `\n\nnpm reported:\n${npmOutput}` : ''),
    );
  }
}

/**
 * Installs dependencies for a workspace-local plugin under `<workspaceDir>/plugins/`.
 *
 * When `<workspaceDir>/plugins/package.json` configures npm `workspaces`,
 * dependencies hoist to `plugins/node_modules/` and each workspace plugin is
 * linked there as `plugins/node_modules/<pkgName>`. Checks that link path and
 * serializes `npm install` at `plugins/` (in-process and via `withPluginsLock`)
 * while keeping `<workspaceDir>/.npmrc` synced to `plugins/.npmrc`.
 *
 * Otherwise, falls back to the legacy per-plugin install inside
 * `localPluginDir`. Strictly scoped to `<workspaceDir>/plugins/` so external
 * `file:` plugins (e.g. monorepo siblings) are never mutated.
 */
async function ensureLocalWorkspacePluginInstalled(
  localPluginDir: string,
  workspaceDir: string,
  targetFolder: string,
  options: SetupOptions = {},
): Promise<Result<void, string>> {
  const resolvedWorkspaceDir = path.resolve(workspaceDir);
  const pluginsRoot = path.join(resolvedWorkspaceDir, 'plugins');
  const resolvedPluginDir = path.resolve(localPluginDir);
  if (!isStrictlyInsideDir(pluginsRoot, resolvedPluginDir)) {
    return ok(undefined);
  }

  const pkg = await readPackageJsonObject(resolvedPluginDir);
  if (pkg === undefined || !declaresAnyDependencies(pkg)) {
    return ok(undefined);
  }

  if (await isNpmWorkspaceRoot(pluginsRoot)) {
    return installIntoPluginsWorkspace({
      pkg,
      pluginsRoot,
      workspaceDir: resolvedWorkspaceDir,
      targetFolder,
      options,
    });
  }

  return installLegacyLocalPlugin(resolvedPluginDir, resolvedWorkspaceDir);
}

/**
 * The npm-workspaces case: dependencies hoist to `pluginsRoot`, and a plugin is
 * installed once its `node_modules/<pkgName>` link exists. The install is
 * serialised under `withPluginsLock`, and the link is looked for again inside
 * the lock, because another process may have installed it while this one waited.
 */
async function installIntoPluginsWorkspace(parameters: {
  pkg: Record<string, unknown>;
  pluginsRoot: string;
  workspaceDir: string;
  targetFolder: string;
  options: SetupOptions;
}): Promise<Result<void, string>> {
  const { pkg, pluginsRoot, workspaceDir, targetFolder, options } = parameters;

  const pkgName = typeof pkg.name === 'string' && pkg.name.length > 0 ? pkg.name : undefined;
  const expectedLinkPath = pkgName
    ? path.join(pluginsRoot, 'node_modules', ...pkgName.split('/'))
    : path.join(pluginsRoot, 'node_modules');

  if (await pathExists(expectedLinkPath)) {
    await copyWorkspaceNpmrc(workspaceDir, pluginsRoot);
    return ok(undefined);
  }

  const pluginsLockDir = path.join(path.resolve(targetFolder), PLUGINS_SETUP_LOCK_DIRNAME);
  const withLock = options.withPluginsLock ?? withDirectoryLock;
  try {
    return await withLock(pluginsLockDir, async () => {
      await copyWorkspaceNpmrc(workspaceDir, pluginsRoot);
      if (await pathExists(expectedLinkPath)) {
        return ok(undefined);
      }
      return await runNpmInstall(pluginsRoot, `plugins workspace "${pluginsRoot}"`);
    });
  } catch (e) {
    return err(getErrorMessage(e));
  }
}

/** A plugin outside any npm workspace installs into its own directory, once. */
async function installLegacyLocalPlugin(
  pluginDir: string,
  workspaceDir: string,
): Promise<Result<void, string>> {
  if (await pathExists(path.join(pluginDir, 'node_modules'))) {
    return ok(undefined);
  }

  const workspaceNpmrc = path.join(workspaceDir, '.npmrc');
  const pluginNpmrc = path.join(pluginDir, '.npmrc');
  if ((await pathExists(workspaceNpmrc)) && !(await pathExists(pluginNpmrc))) {
    await fs.copyFile(workspaceNpmrc, pluginNpmrc);
  }

  return runNpmInstall(pluginDir, `local plugin "${pluginDir}"`);
}

/**
 * Installs one `(plugin, specifier)` dependency into its own env,
 * `<targetFolder>/envs/<hash>/`, and returns that directory.
 *
 * The env is a complete npm project of its own: a generated `package.json`
 * holding `{ [dependency.plugin]: normalizedSpecifier }`, and a copy of the
 * workspace's `.npmrc`. `npm install` then resolves registry, `file:` and
 * `git+...` specifiers alike, with no per-plugin loop or local-directory
 * probe: npm performs resolution instead of us.
 *
 * `<targetFolder>/package.json` is never read or written. A declared
 * `targetFolder:` can point anywhere, including at a directory an author
 * already made an npm package of, and only the env directory is rawbox's.
 *
 * The ready marker is removed before npm runs and written only after it
 * succeeded, so an interrupted or failed install never leaves an env that
 * looks finished.
 */
export async function setupDependencyEnv(
  targetFolder: string,
  dependency: PluginDependency,
  workspaceDir: string,
  options: SetupOptions = {},
): Promise<Result<string, string>> {
  const envDir = resolveDependencyEnvDir(targetFolder, dependency, workspaceDir);
  const hash = path.basename(envDir);
  const normalizedSpecifier = normalizeDependencySpecifier(dependency.specifier, workspaceDir);
  const readyMarkerPath = path.join(envDir, DEPENDENCY_ENV_READY_FILENAME);

  try {
    await fs.mkdir(envDir, { recursive: true });
    await fs.rm(readyMarkerPath, { force: true });

    await writeEnvManifest(envDir, hash, dependency.plugin, normalizedSpecifier);
    await copyWorkspaceNpmrc(workspaceDir, envDir);

    // `--install-links` turns npm's `file:` *link* into a copy-and-install; see
    // {@link SetupOptions.installLinks} for why linking stays the default.
    if (normalizedSpecifier.startsWith('file:') && !options.installLinks) {
      const localPluginDir = normalizedSpecifier.slice('file:'.length);
      const localInstallResult = await ensureLocalWorkspacePluginInstalled(
        localPluginDir,
        workspaceDir,
        targetFolder,
        options,
      );
      if (localInstallResult.isErr()) {
        return err(localInstallResult.error);
      }
    }

    const installResult = await runEnvInstall(envDir, options);
    if (installResult.isErr()) {
      return err(installResult.error);
    }

    const marker: DependencyEnvReadyMarker = {
      hash,
      plugin: dependency.plugin,
      specifier: normalizedSpecifier,
      installLinks: options.installLinks === true,
      installedAt: new Date().toISOString(),
    };
    await fs.writeFile(readyMarkerPath, `${JSON.stringify(marker, null, 2)}\n`);

    return ok(envDir);
  } catch (e) {
    return err(`Failed to set up dependency env "${envDir}": ${getErrorMessage(e)}`);
  }
}

/**
 * The env's own `package.json`, which makes it an npm project root, so npm never
 * climbs up into the target folder or the monorepo above it.
 */
async function writeEnvManifest(
  envDir: string,
  hash: string,
  plugin: string,
  normalizedSpecifier: string,
): Promise<void> {
  await fs.writeFile(
    path.join(envDir, 'package.json'),
    `${JSON.stringify(
      {
        name: `rawbox-env-${hash}`,
        version: '1.0.0',
        type: 'module',
        private: true,
        dependencies: {
          [plugin]: normalizedSpecifier,
        },
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * Runs `npm install` in the env. Asynchronous so `setupWorkspace`'s bounded
 * concurrency really runs installs side by side. stderr is captured rather than
 * discarded: npm's own message is the only thing that explains *why* an install
 * failed, and swallowing it left the caller with a bare "Command failed: npm
 * install" naming no cause.
 */
async function runEnvInstall(envDir: string, options: SetupOptions): Promise<Result<void, string>> {
  const args = options.installLinks ? ['install', '--install-links'] : ['install'];
  const command = `npm ${args.join(' ')}`;

  try {
    await execFileAsync('npm', args, {
      cwd: envDir,
      encoding: 'utf-8',
      maxBuffer: NPM_INSTALL_MAX_BUFFER,
      shell: process.platform === 'win32',
    });
    return ok(undefined);
  } catch (e) {
    const npmOutput = npmStderrOf(e);
    return err(
      `Failed to install dependencies into "${envDir}" with \`${command}\`.` +
        (npmOutput ? `\n\nnpm reported:\n${npmOutput}` : '') +
        (options.installLinks ? `\n\n${INSTALL_LINKS_HINT}` : ''),
    );
  }
}

/** What {@link setupWorkspace} set up. */
export interface SetupWorkspaceResult {
  /** The absolute target folder the envs live under. */
  readonly targetFolder: string;
  /** Every env the workspace's workflows need, in first-declared order. */
  readonly envs: DependencyEnvGroup[];
  /** Absolute paths of unreferenced envs that were deleted. */
  readonly prunedEnvs: string[];
}

/**
 * Runs `task` over `items` with at most `limit` in flight, collecting every
 * result in input order. Never rejects for a task's sake: tasks report
 * failure through their own `Result`.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  // One iterator shared by every worker, so each item is handed out once.
  const pending = items.entries();

  const worker = async (): Promise<void> => {
    for (const [index, item] of pending) {
      results[index] = await task(item);
    }
  };

  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

async function pathExists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

/**
 * Deletes every `<targetFolder>/envs/<16-hex>/` directory whose hash is not in
 * `keepHashes` and whose setup lock this process can take. The lock is held
 * while deleting, so an install cannot start in between; an env locked by
 * someone else is skipped. Entries that do not look like an env are left
 * alone: the folder is rawbox's, but nothing proves a stray file in it is.
 */
async function pruneStaleDependencyEnvs(
  targetFolder: string,
  keepHashes: ReadonlySet<string>,
): Promise<string[]> {
  const envsDir = path.join(targetFolder, DEPENDENCY_ENVS_DIRNAME);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(envsDir, { withFileTypes: true });
  } catch (e) {
    if (getErrorCode(e) === 'ENOENT') return [];
    throw e;
  }

  const pruned: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !DEPENDENCY_ENV_HASH_PATTERN.test(entry.name)) continue;
    if (keepHashes.has(entry.name)) continue;

    const envDir = path.join(envsDir, entry.name);
    const lockPath = path.join(envDir, DEPENDENCY_ENV_SETUP_LOCK_FILENAME);
    const lock = await acquireFileLock(lockPath);
    if (lock.status === 'held') continue;
    try {
      await fs.rm(envDir, { recursive: true, force: true });
    } finally {
      await releaseFileLock(lockPath, lock.token);
    }
    pruned.push(envDir);
  }
  return pruned;
}

/**
 * Loads and validates a workspace, groups its workflows' step-level
 * `(plugin, specifier)` pairs via {@link groupDependencyEnvs}, and installs
 * each distinct pair into its own env under the workspace's target folder.
 *
 * Steps and workflows may declare different specifiers for the same package:
 * they hash to different envs and never share a `node_modules`. Identical
 * normalized `(plugin, specifier)` pairs share one env and one install.
 *
 * Every env is attempted even when one fails, and the failures are reported
 * together, each naming its env hash, plugin/specifier, and the workflows that
 * use it — the author is fixing declarations, and one pass should surface the
 * whole list. Pruning ({@link SetupOptions.pruneStaleEnvs}) runs only when
 * every install succeeded, so a half-set-up workspace never also loses its
 * old envs.
 *
 * `targetFolder` is optional. When it is omitted the folder comes from
 * `targetFolder:` in the workspace document, and failing that from
 * `<workspace directory>/.rawbox` — see {@link resolveTargetFolder}. That
 * default is what makes `workspace setup` and `workflow run` agree without any
 * further configuration: the runner resolves plugins from the same envs.
 */
async function runEnvInstalls(
  envs: readonly DependencyEnvGroup[],
  resolvedTargetFolder: string,
  workspaceDir: string,
  options: SetupOptions,
): Promise<string[]> {
  const withEnvLock = options.withEnvLock ?? withDirectoryLock;
  const outcomeList = await mapWithConcurrency(
    envs,
    options.concurrency ?? DEFAULT_SETUP_CONCURRENCY,
    async (group) => {
      let result: Result<string, string>;
      try {
        result = await withEnvLock(group.envDir, () =>
          setupDependencyEnv(
            resolvedTargetFolder,
            { plugin: group.plugin, specifier: group.specifier },
            workspaceDir,
            options,
          ),
        );
      } catch (e) {
        result = err(getErrorMessage(e));
      }
      return { group, result };
    },
  );

  const failureList: string[] = [];
  for (const { group, result } of outcomeList) {
    if (result.isOk()) continue;
    failureList.push(
      `Env ${group.hash} (${group.plugin}@${group.specifier}, used by ${group.workflowPathList.join(', ')}) failed to install:\n` +
        result.error,
    );
  }
  return failureList;
}

export async function setupWorkspace(
  workspacePath: string,
  targetFolder?: string | undefined,
  options: SetupOptions = {},
): Promise<Result<SetupWorkspaceResult, string>> {
  const workspaceResult = await loadAndValidateWorkspace(workspacePath);
  if (workspaceResult.isErr()) {
    return err(workspaceResult.error);
  }
  const workspace = workspaceResult.value;

  const workflowsResult = await loadAndValidateWorkflows(workspacePath, workspace);
  if (workflowsResult.isErr()) {
    return err(workflowsResult.error);
  }

  const workspaceDir = path.dirname(path.resolve(workspacePath));
  const resolvedTargetFolder = resolveTargetFolder(workspaceDir, workspace, targetFolder);

  const envs = groupDependencyEnvs(
    resolvedTargetFolder,
    workflowsResult.value.map((loaded) => ({
      path: loaded.path,
      dependencies: collectWorkflowDependencies(loaded.workflow),
    })),
    workspaceDir,
  );

  const failureList = await runEnvInstalls(envs, resolvedTargetFolder, workspaceDir, options);
  if (failureList.length > 0) {
    return err(failureList.join('\n\n'));
  }

  let prunedEnvs: string[] = [];
  if (options.pruneStaleEnvs !== false) {
    try {
      prunedEnvs = await pruneStaleDependencyEnvs(
        resolvedTargetFolder,
        new Set(envs.map((group) => group.hash)),
      );
    } catch (e) {
      return err(
        `Every env installed, but pruning unused envs under "${resolvedTargetFolder}" failed: ` +
          getErrorMessage(e),
      );
    }
  }

  return ok({ targetFolder: resolvedTargetFolder, envs, prunedEnvs });
}
