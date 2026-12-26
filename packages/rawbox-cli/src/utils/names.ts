/**
 * Scaffolded names become directory and file names, so they are held to
 * kebab-case: no separators, no dots, nothing that can leave the target folder.
 */
const KEBAB_CASE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A prompt-style validation message, or `undefined` when `value` is acceptable. */
export function validateKebabCaseName(
  kind: string,
  value: string | undefined,
): string | undefined {
  const name = value?.trim();
  if (!name) {
    return `${kind} name is required`;
  }
  if (!KEBAB_CASE_PATTERN.test(name)) {
    return `${kind} name must be kebab-case (lowercase letters, digits and single dashes, e.g. my-${kind.toLowerCase()}); got '${name}'`;
  }
  return undefined;
}
