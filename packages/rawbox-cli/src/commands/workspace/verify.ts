import fs from 'node:fs/promises';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import {
  parseConfig,
  resolveWorkspaceWorkflowPath,
  validateWorkflowType,
  type Workspace,
} from '@rawbox/runner';
import { getErrorMessage } from '../../utils/error.js';
import type { ExitCode } from '../../utils/exit.js';
import { printReportLines, reportLine, type ReportLine } from '../../utils/report.js';
import {
  checkBackends,
  checkDeclaredPlugins,
  checkWorkflows,
  checkWorkspaceFields,
  collectDeclaredPlugins,
  describeBudgetTotal,
  readWorkspace,
  type DeclaredPlugin,
  type ListedWorkflow,
  type WorkspaceLocation,
} from './verify-plan.js';

async function loadListedWorkflow(
  workflowPath: string,
  workspaceDirectory: string,
): Promise<ListedWorkflow> {
  const fullPath = resolveWorkspaceWorkflowPath(workspaceDirectory, workflowPath);

  let content: string;
  try {
    content = await fs.readFile(fullPath, 'utf-8');
  } catch {
    return { path: workflowPath, kind: 'not-found' };
  }

  const parsed = parseConfig(content, fullPath);
  if (parsed.isErr()) {
    return { path: workflowPath, kind: 'unparsable', message: parsed.error };
  }
  return validateWorkflowType(parsed.value, workflowPath).match<ListedWorkflow>(
    (workflow) => ({ path: workflowPath, kind: 'valid', workflow }),
    ({ message }) => ({ path: workflowPath, kind: 'invalid', message }),
  );
}

async function isPackageDirectory(directory: string): Promise<boolean> {
  try {
    await fs.stat(path.join(directory, 'package.json'));
    return true;
  } catch {
    return false;
  }
}

/** The `file:` targets among `declaredPluginList` that are a package's directory. */
async function findPackageDirectories(
  declaredPluginList: readonly DeclaredPlugin[],
): Promise<Set<string>> {
  const packageDirectorySet = new Set<string>();
  for (const { targetPath } of declaredPluginList) {
    if (targetPath !== undefined && (await isPackageDirectory(targetPath))) {
      packageDirectorySet.add(targetPath);
    }
  }
  return packageDirectorySet;
}

/** Everything past the document itself: prints as it goes, and answers whether any of it was an error. */
async function reportWorkspace(
  workspace: Workspace,
  { source, directory }: WorkspaceLocation,
): Promise<boolean> {
  let hasError = false;
  const report = (lineList: readonly ReportLine[]): void => {
    printReportLines(lineList);
    hasError ||= lineList.some(({ level }) => level === 'error');
  };

  report(checkBackends(workspace, source, process.env));

  report([reportLine('info', pc.cyan('Verifying workflows...'))]);
  const listedWorkflowList = await Promise.all(
    workspace.workflowPathList.map((workflowPath) => loadListedWorkflow(workflowPath, directory)),
  );
  report(checkWorkspaceFields(workspace, { source, directory }));
  report(checkWorkflows(workspace, source, listedWorkflowList));
  report(describeBudgetTotal(workspace.name, listedWorkflowList));

  report([reportLine('info', pc.cyan('Verifying plugins...'))]);
  const declaredPluginList = collectDeclaredPlugins(listedWorkflowList, directory);
  report(
    checkDeclaredPlugins(
      declaredPluginList,
      await findPackageDirectories(declaredPluginList),
      directory,
    ),
  );

  return hasError;
}

/**
 * Verifies a workspace document and every workflow it lists.
 *
 * 1. the document carries `kind: Workspace`, which is required, and matches
 *    the `Workspace` schema;
 * 2. every path in `workflowPathList` exists and is a valid workflow document —
 *    a file that is not one is rejected here with the same diagnostic
 *    `workflow verify` gives, rather than being silently skipped;
 * 3. every `file:` specifier points at a directory that exists.
 *
 * Plugin *installation* is not required to pass: `workspace setup` is what
 * installs, and a workspace must be verifiable before it has been set up.
 *
 * What each check decides and says is `verify-plan.ts`.
 */
export async function verifyWorkspace(workspacePath: string): Promise<ExitCode> {
  const absolutePath = path.resolve(process.cwd(), workspacePath);
  const s = p.spinner();
  s.start(`Loading workspace config from ${pc.green(workspacePath)}...`);

  try {
    const parsed = parseConfig(await fs.readFile(absolutePath, 'utf-8'), absolutePath);
    const loaded = parsed.andThen((document) => readWorkspace(document, workspacePath));
    if (loaded.isErr()) {
      s.error('Validation failed.');
      p.log.error(pc.red(loaded.error));
      return 1;
    }
    const workspace = loaded.value;
    s.stop(`Workspace config for "${pc.cyan(workspace.name)}" loaded successfully.`);

    const hasError = await reportWorkspace(workspace, {
      source: workspacePath,
      directory: path.dirname(absolutePath),
    });
    if (hasError) {
      p.outro(pc.red('❌ Workspace verification failed with errors.'));
      return 1;
    }
    p.outro(pc.green('✅ Workspace structure is valid and verified!'));
    return 0;
  } catch (error) {
    s.error('Failed.');
    p.log.error(pc.red(`Error verifying workspace: ${getErrorMessage(error)}`));
    return 1;
  }
}
