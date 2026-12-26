import { describe, it, expect } from 'vitest';

import { clockOf, errorMessageOf, stepLabelOf, summarizeEvent } from '../src/workspace/event-summary.js';

describe('clockOf', () => {
  it('slices the clock out of a full ISO instant', () => {
    expect(clockOf('2026-01-02T03:04:05.678Z')).toBe('03:04:05.678');
  });

  it('normalises a short instant through Date', () => {
    expect(clockOf('2026-01-02T03:04:05Z')).toBe('03:04:05.000');
  });

  it('prints placeholders for an unparseable instant', () => {
    expect(clockOf('garbage')).toBe('??:??:??.???');
  });
});

describe('stepLabelOf', () => {
  it.each([
    [{ label: 'build', index: 2 }, 'build'],
    [{ index: 2 }, 'step-2'],
    [{ index: '2' }, '?'],
    [{}, '?'],
    [null, '?'],
    ['build', '?'],
    [undefined, '?'],
  ])('%j -> %s', (step, expected) => {
    expect(stepLabelOf(step)).toBe(expected);
  });
});

describe('errorMessageOf', () => {
  it('reads a string message from an error object', () => {
    expect(errorMessageOf({ message: 'boom' })).toBe('boom');
  });

  it.each([{ message: 3 }, {}, null, 'boom', undefined])('is undefined for %j', (value) => {
    expect(errorMessageOf(value)).toBeUndefined();
  });
});

describe('summarizeEvent', () => {
  it.each([
    [{ event: 'run.start' }, 'run.start'],
    [{ event: 'run.end' }, 'run.end outcome=?'],
    [{ event: 'run.end', outcome: 'ok', steps_total: 4 }, 'run.end outcome=ok steps=4/4'],
    [
      { event: 'run.end', outcome: 'failed', steps_total: 4, steps_failed: 1, duration_ms: 12, error: { message: 'bad' } },
      'run.end outcome=failed steps=3/4 12ms error="bad"',
    ],
    [{ event: 'run.end', outcome: 'failed', steps_failed: 1 }, 'run.end outcome=failed'],
    [{ event: 'step.start', step: { label: 'a' } }, 'step.start a'],
    [{ event: 'step.start' }, 'step.start ?'],
    [{ event: 'step.end' }, 'step.end ? outcome=?'],
    [
      { event: 'step.end', step: { index: 1 }, outcome: 'failed', duration_ms: 5, error: { message: 'x' } },
      'step.end step-1 outcome=failed 5ms error="x"',
    ],
    [{ event: 'step.end', step: { label: 'a' }, outcome: 'ok', error: 'not an object' }, 'step.end a outcome=ok'],
    [{ event: 'run.plan', steps: [{}, {}] }, 'run.plan steps=2'],
    [{ event: 'run.plan' }, 'run.plan steps=?'],
    [{ event: 'storage.seed', key_count: 3, seed_count: 2 }, 'storage.seed keys=3 writes=2'],
    [{ event: 'storage.seed' }, 'storage.seed keys=? writes=?'],
    [{ event: 'bootstrap.error', stage: 'load', message: 'first\nsecond' }, 'bootstrap.error stage=load first'],
    [{ event: 'bootstrap.error' }, 'bootstrap.error stage=? '],
    [{ event: 'log', level: 'info', message: 'hi' }, 'log[info] hi'],
    [{ event: 'log' }, 'log[?] '],
    [{ event: 'run.heartbeat' }, 'run.heartbeat'],
    [{ event: 'constructor' }, 'constructor'],
    [{}, 'unknown'],
    [{ event: 7 }, 'unknown'],
  ])('%j -> %s', (event, expected) => {
    expect(summarizeEvent(event)).toBe(expected);
  });
});

describe('summarizeEvent — values', () => {
  const step = { label: 'a' };

  it.each([
    [{ x: [1, 'two'] }, '{"x":[1,"two"]}'],
    [0, '0'],
    [false, 'false'],
    [null, 'null'],
    ['', '""'],
  ])('appends log data %j as compact JSON', (data, shown) => {
    expect(summarizeEvent({ event: 'log', level: 'info', message: 'hi', data })).toBe(`log[info] hi ${shown}`);
  });

  it('shows the step, message and data of step.progress, each only when present', () => {
    expect(summarizeEvent({ event: 'step.progress', step, message: 'half', data: 0 })).toBe('step.progress a half 0');
    expect(summarizeEvent({ event: 'step.progress', data: { n: 1 } })).toBe('step.progress {"n":1}');
    expect(summarizeEvent({ event: 'step.progress' })).toBe('step.progress');
  });

  it('cuts long data at 200 characters and says so', () => {
    const shown = summarizeEvent({ event: 'log', level: 'info', message: 'hi', data: 'x'.repeat(500) });
    expect(shown).toBe(`log[info] hi "${'x'.repeat(199)}…`);
  });

  it('leaves data of exactly 200 characters whole', () => {
    const shown = summarizeEvent({ event: 'step.progress', data: 'x'.repeat(198) });
    expect(shown).toBe(`step.progress "${'x'.repeat(198)}"`);
  });

  it('never cuts a surrogate pair in half', () => {
    // The opening quote puts the emoji's two halves either side of the limit.
    const shown = summarizeEvent({ event: 'step.progress', data: `${'x'.repeat(198)}😀tail` });
    expect(shown).toBe(`step.progress "${'x'.repeat(198)}…`);

    const emojiEarlier = summarizeEvent({ event: 'step.progress', data: `😀${'x'.repeat(300)}` });
    expect(emojiEarlier).toBe(`step.progress "😀${'x'.repeat(197)}…`);
  });

  it('keeps one line whatever the message and data hold', () => {
    const shown = summarizeEvent({
      event: 'log',
      level: 'info',
      message: 'first\r\nsecond',
      data: 'a\nb\u2028c\u0085d',
    });
    expect(shown).toBe('log[info] first second "a\\nb\\u2028c\\u0085d"');
  });

  const start = { event: 'step.start', step, input: { n: 1 } };
  const end = {
    event: 'step.end',
    step,
    outcome: 'error',
    duration_ms: 5,
    output: { total: 0 },
    error: { message: 'boom', code: 7 },
  };

  it('leaves step.start and step.end as they were without verbose', () => {
    expect(summarizeEvent(start)).toBe('step.start a');
    expect(summarizeEvent(end)).toBe('step.end a outcome=error 5ms error="boom"');
  });

  it('shows input, output and the error record with verbose', () => {
    expect(summarizeEvent(start, true)).toBe('step.start a input={"n":1}');
    expect(summarizeEvent(end, true)).toBe(
      'step.end a outcome=error 5ms error="boom" output={"total":0} error={"message":"boom","code":7}',
    );
    expect(summarizeEvent({ event: 'step.end', step, outcome: 'ok' }, true)).toBe('step.end a outcome=ok');
  });

  it('shortens verbose records too', () => {
    const shown = summarizeEvent({ event: 'step.start', step, input: { s: 'x'.repeat(500) } }, true);
    expect(shown).toBe(`step.start a input={"s":"${'x'.repeat(194)}…`);
  });
});
