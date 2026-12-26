import * as p from '@clack/prompts';
import { err, ok, type Result } from 'neverthrow';
import pc from 'picocolors';

import {
  collectWorkflowDependencies,
  resolveDependencyEnvDir,
  setupDependencyEnv,
  type PluginDependency,
  type Workflow,
} from '@rawbox/runner';

import { findUnresolvedInEnv, performAutoSetup } from './auto-setup.js';
import type { RunWorkspace } from './run-workspace.js';
import { withSetupLock } from './setup-lock.js';

/** Makes sure one dependency is installed into its own env; `err` is the failure to report. */
async function setUpDependency(
  dependency: PluginDependency,
  { directory, targetFolder }: RunWorkspace,
  forceSetup: boolean,
): Promise<Result<void, string>> {
  const { plugin, specifier } = dependency;
  const envDir = resolveDependencyEnvDir(targetFolder, dependency, directory);

  const outcome = await performAutoSetup(envDir, forceSetup, {
    findUnresolved: () => findUnresolvedInEnv(envDir, [plugin]),
    install: async () => {
      p.log.info(
        forceSetup
          ? `--setup passed: reinstalling ${plugin}@${specifier} into ${pc.cyan(envDir)}...`
          : `Auto-setup: plugin ${plugin} (${specifier}) not yet installed — installing into ${pc.cyan(envDir)}...`,
      );
      const installed = await setupDependencyEnv(targetFolder, dependency, directory, {
        withPluginsLock: withSetupLock,
      });
      return installed.isOk()
        ? { ok: true, envDir: installed.value }
        : { ok: false, error: installed.error };
    },
    logger: {
      info: (message) => p.log.info(message),
      warn: (message) => p.log.warn(pc.yellow(message)),
    },
  });

  switch (outcome.kind) {
    case 'installed':
      p.log.info(
        `Auto-setup complete — ${plugin}@${specifier} installed into ${pc.cyan(outcome.envDir)}.`,
      );
      return ok();
    case 'joined-existing-install':
      p.log.info(
        `Auto-setup: another concurrent run already installed ${plugin}@${specifier} into ` +
          `${pc.cyan(envDir)} — proceeding without installing again.`,
      );
      return ok();
    case 'not-needed':
      return ok();
    case 'failed':
      return err(`Auto-setup failed: ${outcome.message}`);
  }
}

/**
 * Auto-setup on run (rawbox-cli README, "Execute Workflow (`run` / `workflow
 * run`)"): each distinct `(plugin, specifier)` pair the steps reference is
 * checked against its own env, `<target folder>/envs/<hash>/`, and installed
 * when missing.
 *
 * `setup` is the flag's tri-state: `false` (`--no-setup`) leaves a missing
 * plugin for the run to fail on, `true` (`--setup`) reinstalls regardless.
 *
 * Only this workflow's dependencies are installed, so a sibling workflow's
 * broken declaration never blocks this run. `performAutoSetup` makes each env
 * mutually exclusive between concurrent runs.
 */
export async function setUpDependencies(
  workflow: Workflow,
  runWorkspace: RunWorkspace,
  setup: boolean | undefined,
): Promise<Result<void, string>> {
  if (setup === false) {
    return ok();
  }

  for (const dependency of collectWorkflowDependencies(workflow)) {
    const result = await setUpDependency(dependency, runWorkspace, setup === true);
    if (result.isErr()) {
      return result;
    }
  }
  return ok();
}
