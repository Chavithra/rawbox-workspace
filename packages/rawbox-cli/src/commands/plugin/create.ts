import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { copyTemplateFile } from '../../utils/template.js';
import { getErrorMessage, hasErrorCode } from '../../utils/error.js';
import { resolvePluginSdkFloorVersion } from '../../utils/plugin-sdk-version.js';
import { findWorkspaceDocumentIn } from '@rawbox/runner';
import { isNpmMonorepo } from '../../utils/npm-monorepo.js';
import { onPromptCancel, unlessCancelled, type ExitCode } from '../../utils/exit.js';

/**
 * Rawbox plugins are discovered by name, so the convention is enforced up front:
 * a plugin scaffolded under any other name would never be found by the runner.
 * Matches `rawbox-plugin-*`, optionally inside any scope.
 */
function validatePluginName(value: string | undefined): string | undefined {
  if (!value?.trim()) return 'Plugin name is required';

  const name = value.trim();
  const matchesConvention =
    name.startsWith('rawbox-plugin-') || /^@[^/]+\/rawbox-plugin-/.test(name);

  if (!matchesConvention) {
    return `Plugin name must start with 'rawbox-plugin-' (e.g. rawbox-plugin-custom) or '@scope/rawbox-plugin-' (e.g. @acme/rawbox-plugin-custom); got '${name}'`;
  }
  return undefined;
}

/**
 * Renders the npm workspace root `package.json` placed at `<workspace>/plugins/package.json`.
 *
 * Uses strict plugin globs (`rawbox-plugin-*`, `@*\/rawbox-plugin-*`) so only
 * self-contained Rawbox plugins participate by default, preventing accidental
 * unpublished sibling libraries that break `--install-links` or alphabetical
 * workspace builds.
 */
function renderPluginsWorkspacePackageJson(): string {
  return `${JSON.stringify(
    {
      name: 'rawbox-workspace-plugins',
      version: '1.0.0',
      private: true,
      workspaces: ['rawbox-plugin-*', '@*/rawbox-plugin-*'],
      scripts: {
        build: 'npm run build --workspaces --if-present',
        test: 'npm run test --workspaces --if-present',
        'type-check': 'npm run type-check --workspaces --if-present',
        lint: 'npm run lint --workspaces --if-present',
      },
    },
    null,
    2,
  )}\n`;
}

/**
 * Resolves whether `cwd` is a Rawbox workspace root (`<workspace>/`) or its
 * `plugins/` folder (`<workspace>/plugins/`).
 */
async function resolveWorkspacePluginsContext(
  cwd: string,
): Promise<{ workspaceDir: string; pluginsDir: string } | undefined> {
  if ((await findWorkspaceDocumentIn(cwd)) !== undefined) {
    return {
      workspaceDir: cwd,
      pluginsDir: path.join(cwd, 'plugins'),
    };
  }
  if (path.basename(cwd) === 'plugins') {
    const parentDir = path.dirname(cwd);
    if ((await findWorkspaceDocumentIn(parentDir)) !== undefined) {
      return {
        workspaceDir: parentDir,
        pluginsDir: cwd,
      };
    }
  }
  return undefined;
}

/** Writes the plugin's own files: package.json, tsconfig, the registry, one example operation and its test. */
async function scaffoldPluginFiles(targetDir: string, pluginName: string): Promise<void> {
  const pluginSdkVersion = await resolvePluginSdkFloorVersion();
  await copyTemplateFile('plugin/package.json.ejs', path.join(targetDir, 'package.json'), { pluginName, pluginSdkVersion });
  await copyTemplateFile('plugin/tsconfig.json.ejs', path.join(targetDir, 'tsconfig.json'));

  await copyTemplateFile('plugin/src/contract-registry.ts.ejs', path.join(targetDir, 'src', 'contract-registry.ts'));
  await copyTemplateFile('plugin/src/operations/hello-world.definition.ts.ejs', path.join(targetDir, 'src', 'operations', 'hello-world.definition.ts'));

  await copyTemplateFile('plugin/tests/hello-world.test.ts.ejs', path.join(targetDir, 'tests', 'hello-world.test.ts'));
}

/**
 * In workspace mode, `plugins/` is an npm workspace root (`plugins/package.json`).
 * Lazily initializes `plugins/package.json` on the first plugin (preserving any
 * existing edits) and keeps `plugins/.npmrc` synced from `<workspace>/.npmrc` so
 * `npm install` at `plugins/` honours `--registry`.
 */
async function prepareWorkspacePluginsRoot(context: { workspaceDir: string; pluginsDir: string }): Promise<void> {
  await fs.mkdir(context.pluginsDir, { recursive: true });
  try {
    await fs.writeFile(
      path.join(context.pluginsDir, 'package.json'),
      renderPluginsWorkspacePackageJson(),
      { encoding: 'utf-8', flag: 'wx' },
    );
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) {
      throw error;
    }
  }

  try {
    await fs.copyFile(
      path.join(context.workspaceDir, '.npmrc'),
      path.join(context.pluginsDir, '.npmrc'),
    );
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) {
      throw error;
    }
  }
}

/** Where `npm install` runs: the workspace's `plugins/`, else the enclosing npm monorepo root, else the plugin itself. */
async function installDirectoryFor(
  workspaceContext: { pluginsDir: string } | undefined,
  targetDir: string,
  cwd: string,
): Promise<string> {
  if (workspaceContext) {
    return workspaceContext.pluginsDir;
  }
  return (await isNpmMonorepo(cwd)) ? cwd : targetDir;
}

/** Runs `npm install` in `installCwd`; reports and returns `false` when it fails. */
function runNpmInstall(installCwd: string): boolean {
  const installResult = spawnSync('npm', ['install'], {
    cwd: installCwd,
    stdio: 'inherit',
  });

  if (installResult.status !== 0) {
    p.log.error(
      pc.red(
        `Plugin files were generated, but \`npm install\` failed in ${installCwd}. ` +
          `Fix the error above and run \`npm install\` there again.`,
      ),
    );
    return false;
  }
  return true;
}

function printWorkspaceBuildHint(pluginName: string): void {
  const relPluginPath = path.posix.join('plugins', ...pluginName.split('/'));
  p.log.info(
    `Build the plugin before verifying or running workflows:\n` +
      `  npm --prefix plugins run build   # or: cd plugins && npm run build\n\n` +
      `Reference it in a workflow step:\n` +
      `  plugin: ${pluginName}\n` +
      `  specifier: "file:./${relPluginPath}"`,
  );
}

async function promptPluginOptions(options: {
  name?: string | undefined;
  install?: boolean | undefined;
}): Promise<{ pluginName: string; installDeps: boolean } | undefined> {
  return unlessCancelled(p.group(
    {
      pluginName: async () =>
        options.name !== undefined
          ? options.name
          : p.text({
              message: 'What is the name of your plugin?',
              placeholder: 'rawbox-plugin-custom',
              validate: validatePluginName,
            }),
      installDeps: async () =>
        options.install !== undefined
          ? options.install
          : p.confirm({
              message: 'Would you like to automatically run dependency installation?',
              initialValue: true,
            }),
    },
    {
      onCancel: onPromptCancel,
    },
  ));
}

async function resolvePluginTarget(
  pluginName: string,
  cwd: string,
): Promise<{ workspaceContext: { workspaceDir: string; pluginsDir: string } | undefined; targetDir: string }> {
  const workspaceContext = await resolveWorkspacePluginsContext(cwd);
  const targetDir = workspaceContext
    ? path.join(workspaceContext.pluginsDir, pluginName)
    : path.resolve(cwd, pluginName);
  return { workspaceContext, targetDir };
}

async function resolvePluginInput(options: {
  name?: string | undefined;
  install?: boolean | undefined;
}): Promise<{ pluginName: string; installDeps: boolean } | ExitCode> {
  // Fail fast on a bad --name rather than scaffolding an undiscoverable plugin.
  if (options.name !== undefined) {
    const invalid = validatePluginName(options.name);
    if (invalid) {
      p.cancel(invalid);
      return 1;
    }
  }

  const answers = await promptPluginOptions(options);
  return answers ?? 0;
}

export async function createPlugin(
  options: { name?: string | undefined; install?: boolean | undefined } = {},
): Promise<ExitCode> {
  p.intro(pc.cyan('Create a new Rawbox Plugin'));

  const input = await resolvePluginInput(options);
  if (typeof input === 'number') {
    return input;
  }

  const { pluginName, installDeps } = input;
  const cwd = process.cwd();
  const { workspaceContext, targetDir } = await resolvePluginTarget(pluginName, cwd);

  const s = p.spinner();
  s.start(`Generating plugin files in ${pc.green(targetDir)}...`);

  try {
    await scaffoldPluginFiles(targetDir, pluginName);
    if (workspaceContext) {
      await prepareWorkspacePluginsRoot(workspaceContext);
    }

    s.stop('Plugin files generated successfully.');

    if (installDeps) {
      p.note('Installing dependencies...', 'Install dependencies');
      if (!runNpmInstall(await installDirectoryFor(workspaceContext, targetDir, cwd))) {
        return 1;
      }
    }

    p.outro(pc.green('✅ Plugin generation complete!'));
    if (workspaceContext) {
      printWorkspaceBuildHint(pluginName);
    }
  } catch (error) {
    s.error('Generation failed.');
    p.log.error(pc.red(`Error generating plugin: ${getErrorMessage(error)}`));
    return 1;
  }
  return 0;
}
