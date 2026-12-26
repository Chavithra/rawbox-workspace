import fs from 'node:fs/promises';
import path from 'node:path';

import { getErrorCode } from './error.js';
import { isPlainObject } from './guards.js';

/**
 * Walks up from `startPath` to the nearest `package.json` naming `packageName`
 * and returns its `version`, or `undefined` when none is found.
 *
 * `require.resolve('<pkg>/package.json')` cannot be used: Node's exports
 * encapsulation blocks any deep import a package's `exports` map does not
 * list, and `./package.json` is almost never listed. Walking up from a file
 * Node *did* resolve inside the package sidesteps the encapsulation.
 */
/**
 * Parses a `package.json` payload and reports whether it matches `packageName`
 * (`{ version }`), does not match (`'mismatch'`), or is unreadable JSON (`'invalid'`).
 */
function parsePackageVersionIfNamed(
  raw: string,
  packageName: string,
): 'invalid' | 'mismatch' | { version: string | undefined } {
  let pjson: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    pjson = isPlainObject(parsed) ? parsed : {};
  } catch {
    return 'invalid';
  }
  if (pjson.name !== packageName) {
    return 'mismatch';
  }
  return {
    version:
      typeof pjson.version === 'string' && pjson.version.length > 0
        ? pjson.version
        : undefined,
  };
}

export async function readPackageVersionByWalkUp(
  startPath: string,
  packageName: string,
): Promise<string | undefined> {
  let dir = path.dirname(startPath);

  for (;;) {
    let raw: string | undefined;
    try {
      raw = await fs.readFile(path.join(dir, 'package.json'), 'utf-8');
    } catch (error) {
      // Only "no package.json here" means keep walking; an unreadable one may
      // be the package's own, and an outer one must not answer for it.
      if (getErrorCode(error) !== 'ENOENT') return undefined;
    }
    if (raw !== undefined) {
      const parsed = parsePackageVersionIfNamed(raw, packageName);
      if (parsed === 'invalid') return undefined;
      if (parsed !== 'mismatch') return parsed.version;
    }

    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
