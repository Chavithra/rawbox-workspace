/**
 * Finding workspaces' state from nothing but a starting directory — what lets
 * `runs show <run-id>` and `store list <name>` work with no document path
 * (OBSERVABILITY.md, "CLI surfaces").
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** Directory names never descended into. */
const SKIP_NAME_SET = new Set(['node_modules', '.git']);

/** Safety valve: total directory entries inspected before the walk gives up. */
const MAX_ENTRIES_VISITED = 20_000;

/** The conventional name of a workspace's target folder. */
const TARGET_FOLDER_MARKER = '.rawbox';

export interface TargetSubdirHit {
  /** The `.rawbox` directory found. */
  readonly targetFolder: string;
  /** The requested subdirectory of it. */
  readonly subdir: string;
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every `.rawbox/<name>` directory under `rootDir`, bounded by
 * {@link MAX_ENTRIES_VISITED}. Folders that cannot be read are skipped, and a
 * `.rawbox` is never searched for another one: its contents are large and
 * cannot hold a workspace.
 */
export async function findTargetSubdirs(
  rootDir: string,
  name: 'data' | 'runs',
): Promise<TargetSubdirHit[]> {
  const hitList: TargetSubdirHit[] = [];
  let visited = 0;

  async function walk(directory: string): Promise<void> {
    if (visited >= MAX_ENTRIES_VISITED) {
      return;
    }

    let entryList: import('node:fs').Dirent[];
    try {
      entryList = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    visited += entryList.length;

    if (path.basename(directory) === TARGET_FOLDER_MARKER) {
      const subdir = path.join(directory, name);
      if (await isDirectory(subdir)) {
        hitList.push({ targetFolder: directory, subdir });
      }
      return;
    }

    for (const entry of entryList) {
      if (visited >= MAX_ENTRIES_VISITED) {
        return;
      }
      if (!entry.isDirectory() || SKIP_NAME_SET.has(entry.name)) {
        continue;
      }
      await walk(path.join(directory, entry.name));
    }
  }

  await walk(path.resolve(rootDir));
  return hitList;
}
