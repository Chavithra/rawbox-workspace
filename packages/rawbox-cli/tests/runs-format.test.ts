import { describe, it, expect } from 'vitest';

import { colourStatus, formatAge, formatBytes, renderTable, stepsCell } from '../src/runs/format.js';
import { DISPLAY_STATUS } from '@rawbox/runner/observe';

// eslint-disable-next-line no-control-regex
const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');

describe('formatAge', () => {
  it('is the duration between the instant and now', () => {
    expect(formatAge('2026-01-01T00:00:00.000Z', Date.parse('2026-01-01T00:02:30.000Z'))).toBe('2m');
  });

  it('never goes negative for an instant in the future', () => {
    expect(formatAge('2026-01-01T00:10:00.000Z', Date.parse('2026-01-01T00:00:00.000Z'))).toBe('0ms');
  });

  it('is "?" for an unparseable instant', () => {
    expect(formatAge('yesterday')).toBe('?');
  });
});

describe('formatBytes', () => {
  it.each([
    [0, '0B'],
    [1023, '1023B'],
    [1024, '1.0KB'],
    [1536, '1.5KB'],
    [1024 * 1024 - 1, '1024.0KB'],
    [1024 * 1024, '1.0MB'],
    [5 * 1024 * 1024 * 1024, '5120.0MB'],
  ])('%d -> %s', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});

describe('colourStatus', () => {
  it('keeps the status text whatever the colour', () => {
    for (const status of Object.values(DISPLAY_STATUS)) {
      expect(stripAnsi(colourStatus(status))).toBe(status);
    }
  });
});

describe('renderTable', () => {
  it('is empty for no rows', () => {
    expect(renderTable([])).toBe('');
  });

  it('pads every column to its widest cell, separates with two spaces and trims line ends', () => {
    expect(
      renderTable([
        ['RUN', 'STATUS'],
        ['a-long-run-id', 'ok'],
        ['b', 'error'],
      ]),
    ).toBe(['RUN            STATUS', 'a-long-run-id  ok', 'b              error'].join('\n'));
  });

  it('measures width without ANSI escapes so coloured cells still line up', () => {
    const lineList = renderTable([
      ['ID', 'STATUS'],
      ['x', '\x1b[32mok\x1b[39m'],
      ['yyyy', 'error'],
    ]).split('\n');
    expect(lineList.map(stripAnsi)).toEqual(['ID    STATUS', 'x     ok', 'yyyy  error']);
  });

  it('tolerates a row shorter than the header', () => {
    expect(renderTable([['A', 'B'], ['only']])).toBe('A     B\nonly');
  });
});

describe('stepsCell', () => {
  it('formats ok/total when both counts are present and "-" when either is absent', () => {
    expect(stepsCell(3, 4)).toBe('3/4');
    expect(stepsCell(0, 0)).toBe('0/0');
    expect(stepsCell(undefined, 4)).toBe('-');
    expect(stepsCell(3, undefined)).toBe('-');
    expect(stepsCell(undefined, undefined)).toBe('-');
  });
});
