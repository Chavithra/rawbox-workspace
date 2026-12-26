/** Continuation indent for the extra lines of one diagnostic. */
export const DETAIL = '\n    ';

/**
 * The whole character set a storage key may draw on: ASCII letters, digits,
 * underscore, dot and hyphen — at least one of them, so
 * the empty key is excluded by the same expression.
 */
export const RAWBOX_KEY_CHARACTER_SET = /^[A-Za-z0-9_.-]+$/;

export function describeStep(label: string | undefined, index: number): string {
  return label ? `"${label}"` : `#${index}`;
}

/** How a rejected value is named in a diagnostic. */
export function describeValueKind(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  switch (typeof value) {
    case 'string':
      return 'a string';
    case 'number':
      return 'a number';
    case 'boolean':
      return 'a boolean';
    case 'object':
      return 'a map';
    case 'undefined':
      return 'undefined';
    default:
      return `a ${typeof value}`;
  }
}
