import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { getErrorCode, getErrorMessage } from '../../src/utils/error.js';

describe('getErrorMessage', () => {
  it('returns an Error message and stringifies anything else', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
    expect(getErrorMessage('plain')).toBe('plain');
    expect(getErrorMessage(42)).toBe('42');
    expect(getErrorMessage(undefined)).toBe('undefined');
  });
});

describe('getErrorCode', () => {
  it('reads the code of a real system error', async () => {
    const error = await fs.readFile('/nonexistent/rawbox/file').catch((e: unknown) => e);

    expect(getErrorCode(error)).toBe('ENOENT');
  });

  it('reads a string code off any object', () => {
    expect(getErrorCode({ code: 'EEXIST' })).toBe('EEXIST');
  });

  it.each([
    ['an error with no code', new Error('x')],
    ['a numeric code', { code: 2 }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'ENOENT'],
  ])('returns undefined for %s', (_name, value) => {
    expect(getErrorCode(value)).toBeUndefined();
  });
});
