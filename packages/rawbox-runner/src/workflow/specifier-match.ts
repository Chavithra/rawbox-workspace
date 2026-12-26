import fs from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';

/** Outcome of comparing a declared npm specifier against an installed version. */
export type SpecifierCheckResult =
  | { readonly kind: 'satisfied'; readonly installedVersion: string }
  | {
      readonly kind: 'mismatch';
      readonly declaredSpecifier: string;
      readonly installedVersion: string | undefined;
    }
  | {
      readonly kind: 'uncomparable';
      readonly declaredSpecifier: string;
      readonly installedVersion: string | undefined;
    };

/**
 * Checks whether `installedVersion` satisfies `declaredSpecifier`.
 *
 * Non-range specifiers (`file:`, `git+...`, `github:...`, tarball URLs,
 * dist-tags, `npm:`, `workspace:`, or blank) return `uncomparable` because
 * `semver` cannot verify them. Valid ranges require a valid semver
 * `installedVersion` that satisfies the range; anything else is `mismatch`.
 */
export function checkPluginSpecifier(
  declaredSpecifier: string,
  installedVersion: string | undefined,
): SpecifierCheckResult {
  const trimmed = declaredSpecifier.trim();
  if (trimmed.length === 0 || semver.validRange(trimmed) === null) {
    return { kind: 'uncomparable', declaredSpecifier: trimmed, installedVersion };
  }
  if (
    installedVersion !== undefined &&
    semver.valid(installedVersion) !== null &&
    semver.satisfies(installedVersion, trimmed)
  ) {
    return { kind: 'satisfied', installedVersion };
  }
  return { kind: 'mismatch', declaredSpecifier: trimmed, installedVersion };
}

/**
 * True when `resolvedPath` lies inside `<envDir>/node_modules/<packageName>`,
 * compared after resolving symlinks on both sides.
 *
 * Realpath containment handles both failure modes of simpler checks:
 * `createRequire(envDir)` walks upward into ancestor `node_modules` (so
 * checking which base resolved first would falsely trust hoisted copies),
 * while `npm install` links `file:` plugins inside `envDir` to their source
 * directory (so a naive prefix check against `envDir` would falsely flag a
 * properly installed `file:` env).
 */
export async function isResolvedInsideEnv(
  envDir: string | undefined,
  packageName: string,
  resolvedPath: string,
): Promise<boolean> {
  if (envDir === undefined) {
    return false;
  }
  const envPkgDir = path.join(path.resolve(envDir), 'node_modules', ...packageName.split('/'));
  try {
    const [envPkgRealPath, resolvedRealPath] = await Promise.all([
      fs.realpath(envPkgDir),
      fs.realpath(resolvedPath),
    ]);
    const rel = path.relative(envPkgRealPath, resolvedRealPath);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Short factual phrase explaining a `specifier-mismatch` failure. */
export function formatSpecifierMismatchDetail(
  declaredSpecifier: string,
  installedVersion: string | undefined,
): string {
  return installedVersion !== undefined
    ? `installed version ${installedVersion} does not satisfy declared specifier "${declaredSpecifier}"`
    : `installed package has no readable version to satisfy declared specifier "${declaredSpecifier}"`;
}

/** Warning sentence for an uncomparable specifier resolved outside its own env. */
export function formatUncomparableSpecifierWarning(input: {
  readonly packageName: string;
  readonly declaredSpecifier: string;
  readonly installedVersion: string | undefined;
  readonly registryPath: string;
}): string {
  const versionClause =
    input.installedVersion !== undefined ? ` (version ${input.installedVersion})` : '';
  return (
    `Plugin "${input.packageName}" resolved outside its dependency env to ` +
    `"${input.registryPath}"${versionClause}, which cannot be checked against ` +
    `specifier "${input.declaredSpecifier}". Run \`npx rawbox-cli workspace setup\` ` +
    `to install it into its own env.`
  );
}
