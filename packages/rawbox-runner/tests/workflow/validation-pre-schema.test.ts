import { describe, expect, it } from 'vitest';

import { STRATEGY_NAME_LIST } from '@rawbox/store';

import {
  collectLiteralBindingProblems,
  collectRetrySpellingProblems,
  collectStrategyFieldProblems,
  collectTimeoutSpellingProblems,
} from '../../src/workflow/validation-pre-schema.js';

const doc = (steps: unknown) => ({ steps });

describe('collectRetrySpellingProblems', () => {
  it('accepts a complete, in-range retry and steps without one', () => {
    expect(
      collectRetrySpellingProblems(
        doc([{ retry: { maxAttempts: 1, backoffMs: 0 } }, {}, 'not a step']),
      ),
    ).toEqual([]);
  });

  it('returns nothing when the document has no steps array', () => {
    expect(collectRetrySpellingProblems(null)).toEqual([]);
    expect(collectRetrySpellingProblems({ steps: 'x' })).toEqual([]);
  });

  it('says what shape retry takes when it is not an object', () => {
    expect(collectRetrySpellingProblems(doc([{ retry: 3 }]))).toEqual([
      'steps[0].retry must be an object with { maxAttempts: <integer >= 1>, backoffMs: <integer 0..2147483647> }.',
    ]);
    expect(collectRetrySpellingProblems(doc([{ retry: [] }]))).toHaveLength(1);
    expect(collectRetrySpellingProblems(doc([{ retry: null }]))).toHaveLength(1);
  });

  it('names the step by label and reports each missing field', () => {
    expect(collectRetrySpellingProblems(doc([{ label: 'fetch', retry: {} }]))).toEqual([
      expect.stringMatching(/^steps\[0\]\.retry \(step .*fetch.*\)\.maxAttempts is required \(integer >= 1\)\.$/),
      expect.stringMatching(/^steps\[0\]\.retry \(step .*fetch.*\)\.backoffMs is required \(integer from 0 to 2147483647\)\.$/),
    ]);
  });

  it('reports unknown properties before the field checks, in key order', () => {
    expect(
      collectRetrySpellingProblems(
        doc([{ retry: { zeta: 1, maxAttempts: 1, alpha: 2, backoffMs: 0 } }]),
      ),
    ).toEqual([
      'steps[0].retry.zeta is not recognised. Allowed properties are "maxAttempts" and "backoffMs".',
      'steps[0].retry.alpha is not recognised. Allowed properties are "maxAttempts" and "backoffMs".',
    ]);
  });

  it.each([
    [0, '0'],
    [1.5, '1.5'],
    ['3', '"3"'],
    [null, 'null'],
  ])('rejects maxAttempts %j', (maxAttempts, rendered) => {
    expect(
      collectRetrySpellingProblems(doc([{ retry: { maxAttempts, backoffMs: 0 } }])),
    ).toEqual([
      `steps[0].retry.maxAttempts must be an integer >= 1 (received ${rendered}).`,
    ]);
  });

  it.each([
    [-1, '-1'],
    [2147483648, '2147483648'],
    [0.5, '0.5'],
    ['x', '"x"'],
  ])('rejects backoffMs %j', (backoffMs, rendered) => {
    expect(
      collectRetrySpellingProblems(doc([{ retry: { maxAttempts: 1, backoffMs } }])),
    ).toEqual([
      `steps[0].retry.backoffMs must be an integer from 0 to 2147483647 (received ${rendered}).`,
    ]);
  });

  it('accepts the boundary values 1 attempt and the largest backoff', () => {
    expect(
      collectRetrySpellingProblems(doc([{ retry: { maxAttempts: 1, backoffMs: 2147483647 } }])),
    ).toEqual([]);
  });

  it('reports every offending step, not only the first', () => {
    const problems = collectRetrySpellingProblems(
      doc([{ retry: 1 }, { retry: { maxAttempts: 1, backoffMs: 0 } }, { retry: 'x' }]),
    );
    expect(problems.map((p) => p.slice(0, 14))).toEqual(['steps[0].retry', 'steps[2].retry']);
  });
});

describe('collectTimeoutSpellingProblems', () => {
  it('accepts unbounded, a whole in-range number, and an absent key', () => {
    expect(
      collectTimeoutSpellingProblems(
        doc([{ timeoutMs: 'unbounded' }, { timeoutMs: 5 }, { timeoutMs: 2147483647 }, {}]),
      ),
    ).toEqual([]);
  });

  it.each([
    [null, 'is null.'],
    [true, 'is the boolean true.'],
    ['Unbounded', 'is "Unbounded". The literal is exactly unbounded'],
    ['never', 'is "never". The only word this field accepts is unbounded'],
    ['30', 'is the string "30", not a number.'],
    ['abc', 'is "abc", which is neither a duration nor a recognised word.'],
    [NaN, 'is NaN, which is not a duration.'],
    [Infinity, 'is Infinity, which is not a duration.'],
    [1.5, 'is 1.5, which is not a whole number of milliseconds.'],
    [0, 'is 0, which is not "no bound"'],
    [-3, 'is -3. A duration cannot be negative'],
    [2147483648, 'is 2147483648, which exceeds the maximum of 2147483647'],
  ])('rejects %j', (timeoutMs, start) => {
    const problems = collectTimeoutSpellingProblems(doc([{ timeoutMs }]));
    expect(problems).toHaveLength(1);
    expect(problems[0]!.startsWith(`steps[0].timeoutMs ${start}`)).toBe(true);
    expect(problems[0]).toContain('timeoutMs: unbounded');
  });

  it('describes non-scalar values by kind', () => {
    const [problem] = collectTimeoutSpellingProblems(doc([{ timeoutMs: [] }]));
    expect(problem).toMatch(/^steps\[0\]\.timeoutMs is .*A bound is a single duration in milliseconds\./s);
  });

  it('names a labelled step', () => {
    const [problem] = collectTimeoutSpellingProblems(doc([{ label: 'slow', timeoutMs: 0 }]));
    expect(problem!.startsWith('steps[0].timeoutMs (step ')).toBe(true);
    expect(problem).toContain('slow');
  });
});

describe('collectLiteralBindingProblems', () => {
  it('names the step, field and the seed block that replaces the literal', () => {
    const [problem] = collectLiteralBindingProblems(
      doc([{ label: 'go', inputs: { thenLabel: { value: 42 }, other: 'key' } }]),
    );
    expect(problem).toContain('steps[0].inputs.thenLabel (step ');
    expect(problem).toContain('          then_label:\n            seed: 42\n');
    expect(problem).toContain('            thenLabel: then_label\n');
  });

  it('ignores string and long-form bindings, non-object inputs and non-steps', () => {
    expect(
      collectLiteralBindingProblems(
        doc([{ inputs: { a: 'k', b: { key: 'k' } } }, { inputs: 4 }, 'x', {}]),
      ),
    ).toEqual([]);
  });

  it('falls back to a placeholder for a literal too long to inline', () => {
    const [problem] = collectLiteralBindingProblems(
      doc([{ inputs: { a: { value: 'x'.repeat(100) } } }]),
    );
    expect(problem).toContain('seed: <the value you wrote>');
  });
});

describe('collectStrategyFieldProblems', () => {
  it('rejects stray fields for every strategy in STRATEGY_NAME_LIST', () => {
    for (const name of STRATEGY_NAME_LIST) {
      const problems = collectStrategyFieldProblems({
        storage: {
          defaultStrategy: { name, __strayField__: 1 },
        },
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('storage.defaultStrategy');
      expect(problems[0]).toContain('"__strayField__"');
      expect(problems[0]).toContain(name);
    }
  });
});
