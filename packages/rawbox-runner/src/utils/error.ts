/**
 * Extracts a human-readable message from an unknown thrown value.
 */
export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Node system error code (`ENOENT`, `EEXIST`, ...) of a thrown value, or
 * `undefined` when it carries none.
 */
export function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

/** True when `error` says the path is not there, as opposed to there but unreadable. */
export function isNotFound(error: unknown): boolean {
  const code = error instanceof Error ? getErrorCode(error) : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
