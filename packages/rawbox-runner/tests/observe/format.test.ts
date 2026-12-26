import { describe, it, expect } from 'vitest';

import { formatDurationMs } from '../../src/observe/format.js';

describe('formatDurationMs', () => {
  it.each([
    [0, '0ms'],
    [999, '999ms'],
    [1000, '1s'],
    [59_999, '59s'],
    [60_000, '1m'],
    [3_599_999, '59m'],
    [3_600_000, '1h'],
    [86_399_999, '23h'],
    [86_400_000, '1d'],
    [10 * 86_400_000, '10d'],
  ])('%d ms -> %s', (ms, expected) => {
    expect(formatDurationMs(ms)).toBe(expected);
  });
});
