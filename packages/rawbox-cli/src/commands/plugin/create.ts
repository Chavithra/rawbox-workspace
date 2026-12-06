import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { copyTemplateFile } from '../../utils/template.js';
import { getErrorMessage } from '../../utils/error.js';
import { resolvePluginSdkFloorVersion } from '../../utils/plugin-sdk-version.js';
import { findWorkspaceDocumentIn } from '@rawbox/runner';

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
export function renderPluginsWorkspacePackageJson(): string {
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

export async function createPlugin(options: { name?: string | undefined; install?: boolean | undefined } = {}) {
  p.intro(pc.cyan('Create a new Rawbox Plugin'));

  // Fail fast on a bad --name rather than scaffolding an undiscoverable plugin.
  if (options.name !== undefined) {
    const invalid = validatePluginName(options.name);
    if (invalid) {
      p.cancel(invalid);
      process.exit(1);
    }
  }

  const answers = await p.group(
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
      onCancel: () => {
        p.cancel('Operation cancelled.');
        process.exit(0);
      },
    }
  );

  const { pluginName, installDeps } = answers;

  const cwd = process.cwd();
  const workspaceContext = await resolveWorkspacePluginsContext(cwd);
  const inWorkspace = workspaceContext !== undefined;
  const targetDir = workspaceContext
    ? path.join(workspaceContext.pluginsDir, pluginName)
    : path.resolve(cwd, pluginName);

  const s = p.spinner();
  s.start(`Generating plugin files in ${pc.green(targetDir)}...`);

  try {
    const pluginSdkVersion = await resolvePluginSdkFloorVersion();
    await copyTemplateFile('plugin/package.json.ejs', path.join(targetDir, 'package.json'), { pluginName, pluginSdkVersion });
    await copyTemplateFile('plugin/tsconfig.json.ejs', path.join(targetDir, 'tsconfig.json'));
    
    await copyTemplateFile('plugin/src/contract-registry.ts.ejs', path.join(targetDir, 'src', 'contract-registry.ts'));
    await copyTemplateFile('plugin/src/operations/hello-world.definition.ts.ejs', path.join(targetDir, 'src', 'operations', 'hello-world.definition.ts'));
    
    await copyTemplateFile('plugin/tests/hello-world.test.ts.ejs', path.join(targetDir, 'tests', 'hello-world.test.ts'));

    // In workspace mode, `plugins/` is an npm workspace root (`plugins/package.json`).
    // Lazily initialize `plugins/package.json` on the first plugin (preserving any
    // existing edits) and keep `plugins/.npmrc` synced from `<workspace>/.npmrc` so
    // `npm install` at `plugins/` honours `--registry`.
    if (workspaceContext) {
      await fs.mkdir(workspaceContext.pluginsDir, { recursive: true });
      try {
        await fs.writeFile(
          path.join(workspaceContext.pluginsDir, 'package.json'),
          renderPluginsWorkspacePackageJson(),
          { encoding: 'utf-8', flag: 'wx' },
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw e;
        }
      }

      try {
        await fs.copyFile(
          path.join(workspaceContext.workspaceDir, '.npmrc'),
          path.join(workspaceContext.pluginsDir, '.npmrc'),
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw e;
        }
      }
    }

    s.stop('Plugin files generated successfully.');

    if (installDeps) {
      p.note('Installing dependencies...', 'Install dependencies');
      let installCwd = workspaceContext ? workspaceContext.pluginsDir : targetDir;
      if (!inWorkspace) {
        let isMonorepo = false;
        try {
          const pkg = JSON.parse(await fs.readFile(path.resolve(cwd, 'package.json'), 'utf-8'));
          if (pkg.workspaces && Array.isArray(pkg.workspaces)) {
            isMonorepo = true;
          }
        } catch {
          // No readable package.json here — treat as a standalone (non-monorepo) target.
        }
        if (isMonorepo) {
          installCwd = cwd;
        }
      }
      
      const installResult = spawnSync('npm', ['install'], {
        cwd: installCwd,
        stdio: 'inherit',
      });

      if (installResult.status !== 0) {
        p.log.error(pc.red('Failed to install dependencies.'));
      }
    }

    p.outro(pc.green('✅ Plugin generation complete!'));
    if (inWorkspace) {
      const relPluginPath = path.posix.join('plugins', ...pluginName.split('/'));
      p.log.info(
        `Build the plugin before verifying or running workflows:\n` +
          `  npm --prefix plugins run build   # or: cd plugins && npm run build\n\n` +
          `Reference it in a workflow step:\n` +
          `  plugin: ${pluginName}\n` +
          `  specifier: "file:./${relPluginPath}"`,
      );
    }
  } catch (error) {
    s.error('Generation failed.');
    p.log.error(pc.red(`Error generating plugin: ${getErrorMessage(error)}`));
    process.exit(1);
  }
}
