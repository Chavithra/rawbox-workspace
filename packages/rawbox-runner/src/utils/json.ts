import { err, ok, type Result } from 'neverthrow';

import { getErrorMessage } from './error.js';

/**
 * `JSON.stringify` for plugin-supplied data, which can be unencodable: a
 * circular structure or a `BigInt` throws, and a bare `undefined` or function
 * encodes to nothing at all.
 */
export function encodeJson(value: unknown): Result<string, string> {
  try {
    const encoded: string | undefined = JSON.stringify(value);
    return encoded === undefined ? err(`a ${typeof value} has no JSON form`) : ok(encoded);
  } catch (error) {
    return err(getErrorMessage(error));
  }
}
