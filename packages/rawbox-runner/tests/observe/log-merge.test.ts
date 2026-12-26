import { describe, it, expect } from 'vitest';

import { parseSince, sortMerged, type MergedEvent } from '../../src/observe/log-merge.js';

describe('workspace logs — merge ordering', () => {
  it('sortMerged is a pure stable sort on (tsMs, runId) — unit-level guard for the tiebreak', () => {
    const eventList: MergedEvent[] = [
      { ts: 't', tsMs: 100, runId: 'z', workflow: 'w', event: {} },
      { ts: 't', tsMs: 50, runId: 'a', workflow: 'w', event: {} },
      { ts: 't', tsMs: 100, runId: 'a', workflow: 'w', event: {} },
    ];
    const sorted = sortMerged(eventList);
    expect(sorted.map((e) => `${e.tsMs}:${e.runId}`)).toEqual(['50:a', '100:a', '100:z']);
  });
});

describe('workspace logs — --since window filtering', () => {
  it('parses relative shorthand and ISO instants', () => {
    const now = Date.parse('2026-01-01T00:10:00.000Z');
    expect(parseSince('15m', now)).toBe(now - 15 * 60_000);
    expect(parseSince('2h', now)).toBe(now - 2 * 3_600_000);
    expect(parseSince('2026-01-01T00:00:00.000Z')).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
    expect(parseSince('not-a-time')).toBeUndefined();
  });
});
