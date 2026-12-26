import { BoxStrategy } from '@rawbox/store';

import { keyPath } from './key-table.js';
import { TIMEOUT_MS_MAX, UNBOUNDED_TIMEOUT } from './step-types.js';
import {
  DETAIL,
  RAWBOX_KEY_CHARACTER_SET,
  describeStep,
  describeValueKind,
} from './validation-text.js';
import { isPlainObject } from '../utils/guards.js';

// Checks that run on the raw document, before the workflow schema, so an author
// gets the one targeted sentence instead of a union-mismatch dump.

// ---------------------------------------------------------------------------
// The removed `{ value: … }` binding
//
// An input once accepted an inline literal, which the resolver desugared into a
// storage key it synthesised. The format has no such form: an input reads from
// storage and from nowhere else, and a constant is declared as a key and seeded
// exactly like every other input.
//
// The schema alone would reject `{ value: … }` — `InputRef` is
// `string | { key, workflow? }` with `additionalProperties: false` — but it
// would reject it as a union failure listing every branch that did not match,
// which tells an author holding a working example from a month ago nothing
// about what to write instead. Examples outlive formats, so this runs *before*
// the schema and the message is the migration path itself.
// ---------------------------------------------------------------------------

/** Longest rendered literal worth inlining into the suggested `seed:` block. */
const SEED_VALUE_RENDER_MAX = 60;

/**
 * A value as it would be written in the document, or `placeholder` when it will
 * not fit on one line.
 *
 * `JSON.stringify` is exactly right here despite the target being YAML: JSON is
 * a subset of YAML 1.2, so whatever this renders can be pasted as-is. A value
 * too long to sit on one line, or one that does not render at all, falls back to
 * the placeholder rather than to a diagnostic the author has to scroll.
 */
function renderInlineValue(
  value: unknown,
  limit: number,
  placeholder: string,
): string {
  let rendered: string | undefined;
  try {
    rendered = JSON.stringify(value);
  } catch {
    rendered = undefined;
  }

  return rendered === undefined || rendered.length > limit ? placeholder : rendered;
}

/** The literal, as it would be written under `storage.keys.<key>.seed`. */
function renderSeedValue(value: unknown): string {
  return renderInlineValue(value, SEED_VALUE_RENDER_MAX, '<the value you wrote>');
}

/**
 * A storage key to suggest for a literal on input `field`, in the snake_case
 * every key in the format's own examples uses. `thenLabel` → `then_label`.
 *
 * It is a suggestion and nothing depends on it: the author may name the key
 * whatever they like, and the point of printing one is that the replacement can
 * be copied rather than composed.
 */
function suggestSeedKey(field: string): string {
  const snake = field
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase()
    .replace(/^_+|_+$/g, '');

  return snake.length === 0 ? 'seeded_value' : snake;
}

/** One step of a raw document, with the suffix that names it in a diagnostic. */
export interface RawStep {
  readonly stepIndex: number;
  readonly step: Record<string, unknown>;
  /** The step's `label:` when it is a non-empty string. */
  readonly label: string | undefined;
  /** ` (step "label" ...)` when the step has a non-empty label, else empty. */
  readonly stepName: string;
}

/**
 * Every step of a raw document that is a plain object, in order. A document
 * with no `steps:` array, and steps that are not objects, yield nothing: the
 * schema's own error is the one the author needs there.
 *
 * Takes `unknown` because the pre-schema checks run on whatever `parseConfig`
 * returned.
 */
export function collectRawStepList(document: unknown): RawStep[] {
  const steps = isPlainObject(document) ? document.steps : undefined;
  if (!Array.isArray(steps)) {
    return [];
  }

  return steps.flatMap((step, stepIndex): RawStep[] => {
    if (!isPlainObject(step)) return [];

    const label =
      typeof step.label === 'string' && step.label.length > 0 ? step.label : undefined;

    return [
      {
        stepIndex,
        step,
        label,
        stepName: label === undefined ? '' : ` (step ${describeStep(label, stepIndex)})`,
      },
    ];
  });
}

/**
 * Every `{ value: … }` input binding in a document, as a diagnostic naming the
 * step, the field and the seed-plus-key that replaces it.
 *
 * Only `inputs` is swept. `{ value: … }` was never legal on an output or an
 * error — those write, and there is nothing to migrate — so the schema's own
 * error is the right one there.
 *
 * Takes `unknown` because it runs before the schema, on whatever `parseConfig`
 * returned.
 */
export function collectLiteralBindingProblems(document: unknown): string[] {
  const problems: string[] = [];

  for (const { stepIndex, step, stepName } of collectRawStepList(document)) {
    const inputs = step.inputs;
    if (!isPlainObject(inputs)) continue;

    for (const [field, ref] of Object.entries(inputs)) {
      if (!isPlainObject(ref) || !('value' in ref)) continue;

      const seedKey = suggestSeedKey(field);

      problems.push(
        `${keyPath(`steps[${stepIndex}].inputs`, field)}${stepName} is a ` +
          `{ value: … } inline literal. That binding form has been removed from ` +
          `the workflow format: an input reads from storage, so a constant is ` +
          `declared as a storage key and seeded like any other input.\n` +
          `    Seed the value and bind the key:\n` +
          `      storage:\n` +
          `        keys:\n` +
          `          ${seedKey}:\n` +
          `            seed: ${renderSeedValue(ref.value)}\n` +
          `      steps:\n` +
          `        - inputs:\n` +
          `            ${field}: ${seedKey}\n` +
          `    The seeded value is checked against the contract's inputSchema ` +
          `exactly as the literal was. A seeded key is writable by a later ` +
          `step's outputs, which a literal was not.`,
      );
    }
  }

  return problems;
}

// ---------------------------------------------------------------------------
// The removed `storage.strategies` and `storage.seed` blocks
//
// `storage:` once stated a key's strategy and a key's seed in two top-level
// maps keyed by key name, beside the `keys:` entry that states them today.
// Both are gone: one key is one entry (`StorageKeyEntry`, `workflow-types.ts`),
// which is what lets every per-key rule read one table instead of merging two
// idioms, and what stops a document from saying two different things about one
// key in two places a reader has to hold at once.
//
// `Storage` is a `StrictObject`, so the schema *does* reject either block —
// but it rejects it as "must not have additional properties", which tells an
// author holding a working example from a month ago that a field is not
// recognised and nothing whatever about the field having existed, having been
// removed, or having a replacement. Examples outlive formats, and this format
// did not bump `formatVersion` for the removal, so the only thing standing
// between an older document and a mystery is this message. It therefore runs
// **before the schema** — the same reason `collectStrategyFieldProblems` and
// the `{ value: … }` sweep above do — and it prints the author's own keys,
// with the author's own values, as the `keys:` block that replaces theirs. The
// fix is meant to be copied, not composed.
//
// One diagnostic per block rather than per key: the block is what was removed,
// the move is identical for every key in it, and an author part-way through a
// migration wants one snippet holding all of them rather than one line each.
// ---------------------------------------------------------------------------

/** Longest rendered strategy block worth inlining into the suggested entry. */
const STRATEGY_BLOCK_RENDER_MAX = 120;

/** A key as it is written in a YAML mapping — quoted only when it must be. */
function renderYamlKey(key: string): string {
  return RAWBOX_KEY_CHARACTER_SET.test(key) ? key : JSON.stringify(key);
}

/**
 * The two removed blocks, in the order they were written in `storage:`, each
 * with the field a `keys:` entry states instead and how to render its value.
 *
 * A table rather than two near-identical functions, because the two messages
 * differ in exactly these four strings: everything else about them — that the
 * block is removed, that the replacement is one entry per key, the snippet
 * shape, the note about a key that was named in both — is the same sentence and
 * must stay the same sentence.
 */
const REMOVED_STORAGE_BLOCK_LIST = [
  {
    block: 'strategies',
    /** The `keys:` entry field that now states the same fact. */
    field: 'strategy',
    /** How the fact reads as the subject of "… is declared on the key itself". */
    noun: "A key's strategy",
    render: (value: unknown): string =>
      renderInlineValue(
        value,
        STRATEGY_BLOCK_RENDER_MAX,
        '<the strategy block you wrote>',
      ),
  },
  {
    block: 'seed',
    field: 'seed',
    noun: "A key's initial value",
    render: renderSeedValue,
  },
] as const;

/**
 * Each removed `storage:` block the document still writes, as a diagnostic
 * naming the block, saying it was removed, and printing the `keys:` entries
 * that replace it — built from the document's own keys and values.
 *
 * Takes `unknown` because it runs before the schema, on whatever `parseConfig`
 * returned. A block that is not a plain object is still reported — it is still
 * a field the format does not have — but with no entries to render, so the
 * message stops at the removal and the replacement's shape.
 */
export function collectRemovedStorageBlockProblems(document: unknown): string[] {
  const storage = isPlainObject(document) ? document.storage : undefined;

  if (!isPlainObject(storage)) {
    return [];
  }

  return REMOVED_STORAGE_BLOCK_LIST.filter(({ block }) => block in storage).map(
    (removed) => describeRemovedStorageBlock(removed, storage),
  );
}

/** The diagnostic for one removed `storage:` block the document still writes. */
function describeRemovedStorageBlock(
  { block, field, noun, render }: (typeof REMOVED_STORAGE_BLOCK_LIST)[number],
  storage: Record<string, unknown>,
): string {
  const written = storage[block];
  const entryList = isPlainObject(written) ? Object.entries(written) : [];

  // A key the *other* removed block also names becomes one entry with both
  // fields, not two entries. Said only when it is true, and said in both
  // messages, because an author reading either one in isolation would
  // otherwise paste two mappings under the same key.
  const otherBlock = block === 'seed' ? 'strategies' : 'seed';
  const other = storage[otherBlock];
  const sharedKeyList = isPlainObject(other)
    ? entryList.filter(([key]) => key in other).map(([key]) => key)
    : [];

  return (
    `storage.${block} has been removed from the workflow format. ${noun} is ` +
    `declared on the key itself, in a storage.keys entry, so that ` +
    `everything one key says is in one place.` +
    (entryList.length === 0
      ? `${DETAIL}Move each key into storage.keys as a ${field}: field.`
      : `${DETAIL}Write ` +
        (entryList.length === 1
          ? `it as a storage.keys entry:`
          : `them as storage.keys entries:`) +
        `\n      storage:\n        keys:\n` +
        entryList
          .map(
            ([key, value]) =>
              `          ${renderYamlKey(key)}:\n` +
              `            ${field}: ${render(value)}`,
          )
          .join('\n')) +
    (sharedKeyList.length === 0
      ? ''
      : `${DETAIL}${sharedKeyList.map((key) => JSON.stringify(key)).join(', ')} ` +
        `${sharedKeyList.length === 1 ? 'is' : 'are'} also named in ` +
        `storage.${otherBlock}: one key is one storage.keys entry, so put ` +
        `both fields in the one entry rather than writing it twice.`) +
    `${DETAIL}storage.defaultStrategy is unaffected: it is the strategy a ` +
    `key with no strategy: of its own resolves to, not a shorthand for a ` +
    `keys: entry.`
  );
}

// ---------------------------------------------------------------------------
// How a bounded step is spelled
//
// `timeoutMs:` on a step is `<positive whole milliseconds> | unbounded`, and
// every other spelling an author reaches for is rejected here rather than by
// the schema. `StepTimeout` is a union, so a schema rejection is a branch dump
// — "must be integer", "must be equal to constant", "must match a schema in
// anyOf" — which tells an author who wrote `timeoutMs: 0` nothing at all. This
// is the fifth instance of that reasoning in this file, after `{ value: … }`,
// the two removed `storage:` blocks, the strategy-field check and the key
// character set.
//
// The two spellings worth rejecting *hardest* are the two that would otherwise
// pass for "no bound":
//
//   - `null`, which is what YAML makes of a bare `timeoutMs:` with nothing
//     after it. An interrupted edit must not silently mean the opposite of a
//     bound.
//   - `0`, which reads as "no limit" in the C tradition and as "fire
//     immediately" to `setTimeout`, and which is also what a computed bound
//     (`attempts * interval`) lands on when the arithmetic goes wrong.
//
// Neither is a valid spelling of "unbounded", and the point of every message
// below is to print the one that is.
// ---------------------------------------------------------------------------

/** Word an author might reach for meaning "no bound". The answer to each is the same. */
const TIMEOUT_WORD_GUESS_LIST = [
  'never',
  'none',
  'off',
  'infinity',
  'inf',
  'unlimited',
  'forever',
  'no',
  'disabled',
  'null',
  'false',
];

/** The one remedy sentence every `timeoutMs` diagnostic ends on. */
const TIMEOUT_REMEDY =
  `Write timeoutMs: <whole milliseconds, 1 to ${TIMEOUT_MS_MAX}> to bound the ` +
  `step, or timeoutMs: ${UNBOUNDED_TIMEOUT} to declare it deliberately ` +
  `unbounded.${DETAIL}` +
  `Omitting the key is different from both: it inherits whatever the ` +
  `operation's contract declares, which may itself be a bound.`;

/**
 * Why one `timeoutMs:` value is not a spelling this format accepts, or
 * `undefined` when it is one.
 *
 * Every branch names what was written and what to write instead, because the
 * mistakes here are not typos — each of them is a *reasonable* guess at how the
 * field works, and correcting the guess is the whole job.
 */
function describeTimeoutSpelling(value: unknown): string | undefined {
  if (value === UNBOUNDED_TIMEOUT) return undefined;

  if (value === null) {
    return (
      `is null. In YAML a bare "timeoutMs:" with nothing after it parses as ` +
      `null, so this is usually an edit that was never finished.${DETAIL}` +
      `null is rejected precisely so that an unfinished edit cannot silently ` +
      `mean "no bound".${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  if (typeof value === 'boolean') {
    return (
      `is the boolean ${value}. A bound is a duration or the word ` +
      `${UNBOUNDED_TIMEOUT}, never on/off: there is no state in which a step ` +
      `is "bounded by true".${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  if (typeof value === 'string') return describeStringTimeoutSpelling(value);

  if (typeof value !== 'number') {
    return (
      `is ${describeValueKind(value)}. A bound is a single duration in ` +
      `milliseconds.${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  return describeNumberTimeoutSpelling(value);
}

/** {@link describeTimeoutSpelling} for a string: always a problem, never a bound. */
function describeStringTimeoutSpelling(value: string): string {
  if (value.trim().toLowerCase() === UNBOUNDED_TIMEOUT) {
    return (
      `is ${JSON.stringify(value)}. The literal is exactly ` +
      `${UNBOUNDED_TIMEOUT}, lower-case and unpadded.${DETAIL}` +
      `${TIMEOUT_REMEDY}`
    );
  }

  if (TIMEOUT_WORD_GUESS_LIST.includes(value.trim().toLowerCase())) {
    return (
      `is ${JSON.stringify(value)}. The only word this field accepts is ` +
      `${UNBOUNDED_TIMEOUT} — one spelling, so that a document can be ` +
      `searched for the steps that have deliberately opted out.${DETAIL}` +
      `${TIMEOUT_REMEDY}`
    );
  }

  if (/^-?\d+(\.\d+)?$/.test(value.trim())) {
    return (
      `is the string ${JSON.stringify(value)}, not a number. Quoting a ` +
      `duration makes it text, and a bound is compared numerically.${DETAIL}` +
      `Remove the quotes: timeoutMs: ${value.trim()}.${DETAIL}` +
      `${TIMEOUT_REMEDY}`
    );
  }

  return `is ${JSON.stringify(value)}, which is neither a duration nor a recognised word.${DETAIL}${TIMEOUT_REMEDY}`;
}

/** {@link describeTimeoutSpelling} for a number: `undefined` when it is a valid bound. */
function describeNumberTimeoutSpelling(value: number): string | undefined {
  if (!Number.isFinite(value)) {
    return (
      `is ${Number.isNaN(value) ? 'NaN' : String(value)}, which is not a ` +
      `duration.${DETAIL}` +
      `An infinite bound is spelled with the word: timeoutMs: ` +
      `${UNBOUNDED_TIMEOUT}.${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  if (!Number.isInteger(value)) {
    return (
      `is ${value}, which is not a whole number of milliseconds. A timer ` +
      `resolves to whole milliseconds, so the fraction decides nothing.${DETAIL}` +
      `${TIMEOUT_REMEDY}`
    );
  }

  if (value === 0) {
    return (
      `is 0, which is not "no bound": setTimeout(…, 0) fires on the next tick, ` +
      `so this bound would abandon the step almost immediately.${DETAIL}` +
      `0 is rejected rather than read either way, because a computed bound ` +
      `(attempts × interval) lands on it exactly when the arithmetic went ` +
      `wrong — and reading it as "unbounded" would discard a safety bound the ` +
      `author believed they had declared.${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  if (value < 0) {
    return (
      `is ${value}. A duration cannot be negative, and a negative bound is not ` +
      `a way to disable one.${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  if (value > TIMEOUT_MS_MAX) {
    return (
      `is ${value}, which exceeds the maximum of ${TIMEOUT_MS_MAX} ` +
      `(about 24.8 days).${DETAIL}` +
      `Past that, Node clamps a setTimeout delay to 1ms with a ` +
      `TimeoutOverflowWarning — so a larger number does not widen the bound, ` +
      `it inverts it, firing at once on the step meant to be given the most ` +
      `time.${DETAIL}` +
      `A wait with no sensible ceiling is a deliberate one: write timeoutMs: ` +
      `${UNBOUNDED_TIMEOUT}.${DETAIL}${TIMEOUT_REMEDY}`
    );
  }

  return undefined;
}

/**
 * Every step whose `retry:` is not `{ maxAttempts, backoffMs }` with in-range
 * integers, as an author-facing diagnostic naming the step and the field.
 *
 * Takes `unknown` because it runs before the schema, on whatever `parseConfig`
 * returned, and reports every offending field rather than the first.
 */
export function collectRetrySpellingProblems(document: unknown): string[] {
  return collectRawStepList(document)
    .filter(({ step }) => 'retry' in step)
    .flatMap(({ stepIndex, step, stepName }) =>
      describeRetryProblems(`steps[${stepIndex}].retry${stepName}`, step.retry),
    );
}

/** Every problem with one step's `retry:` value; `prefix` names it in each. */
function describeRetryProblems(prefix: string, retry: unknown): string[] {
  if (!isPlainObject(retry)) {
    return [
      `${prefix} must be an object with { maxAttempts: <integer >= 1>, backoffMs: <integer 0..${TIMEOUT_MS_MAX}> }.`,
    ];
  }

  const problems = Object.keys(retry)
    .filter((key) => key !== 'maxAttempts' && key !== 'backoffMs')
    .map(
      (key) =>
        `${prefix}.${key} is not recognised. Allowed properties are "maxAttempts" and "backoffMs".`,
    );

  if (!('maxAttempts' in retry)) {
    problems.push(`${prefix}.maxAttempts is required (integer >= 1).`);
  } else if (!isIntegerInRange(retry.maxAttempts, 1, Number.POSITIVE_INFINITY)) {
    problems.push(
      `${prefix}.maxAttempts must be an integer >= 1 (received ${JSON.stringify(retry.maxAttempts)}).`,
    );
  }

  if (!('backoffMs' in retry)) {
    problems.push(
      `${prefix}.backoffMs is required (integer from 0 to ${TIMEOUT_MS_MAX}).`,
    );
  } else if (!isIntegerInRange(retry.backoffMs, 0, TIMEOUT_MS_MAX)) {
    problems.push(
      `${prefix}.backoffMs must be an integer from 0 to ${TIMEOUT_MS_MAX} (received ${JSON.stringify(retry.backoffMs)}).`,
    );
  }

  return problems;
}

function isIntegerInRange(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/**
 * Every step whose `timeoutMs:` is not a spelling this format accepts, as an
 * author-facing diagnostic naming the step and the correction.
 *
 * Takes `unknown` because it runs before the schema, on whatever `parseConfig`
 * returned, and reports every offending step rather than the first: these
 * documents are authored against `workflow verify` in a loop, and an author who
 * wrote `timeoutMs: 0` once has usually written it on every step they touched.
 *
 * It deliberately says nothing about *whether* a bound is a good idea on a
 * given step — that judgement needs the contract, so it lives in
 * {@link collectTimeoutWarnings}, on the resolved model.
 */
export function collectTimeoutSpellingProblems(document: unknown): string[] {
  const problems: string[] = [];

  for (const { stepIndex, step, stepName } of collectRawStepList(document)) {
    // An absent key is the common case and is not a spelling at all: it means
    // "inherit the contract's declaration". `in` rather than `!== undefined`,
    // so that a key written with an explicitly undefined-ish value still
    // reaches the branches above.
    if (!('timeoutMs' in step)) continue;

    const problem = describeTimeoutSpelling(step.timeoutMs);
    if (problem === undefined) continue;

    problems.push(`steps[${stepIndex}].timeoutMs${stepName} ${problem}`);
  }

  return problems;
}

// ---------------------------------------------------------------------------
// A field belonging to the other strategy
//
// `LmdbKV` and `LmdbFIFO` are closed schemas, so a stray field on a strategy is
// rejected. But `BoxStrategy` is a *union*, and a union rejects by failing
// every branch: `queueSizeMax` under `name: lmdb-kv` comes back as "must not
// have additional properties" against one variant, "must be equal to constant"
// against the other, and "must match a schema in anyOf" over the pair — three
// errors, none of which names the field the author actually got wrong. It is
// the third time this codebase has hit that: the key character-set rule is kept
// out of the schema for the same reason, and the removed `{ value: … }` check
// runs before the schema — against the `InputRef` union — for the same reason
// again.
//
// So this runs first and answers the question the author is really asking. The
// case that matters is a field belonging to the *other* strategy:
//
//     strategies:
//       queue_items:
//         name: lmdb-kv        # the author meant lmdb-fifo
//         valueSizeMax: 1900
//         queueSizeMax: 4      # silently ignored without this check
//
// which validated, and handed the author a key-value cell with no queue and no
// diagnostic. `name` is the one field that decides how every other field in the
// block is read, so naming which strategy the stray field belongs to is what
// turns "unknown property" into a question the author can answer.
// ---------------------------------------------------------------------------

/** One variant of the `BoxStrategy` union: its `name`, and the fields it takes. */
interface StrategyShape {
  readonly name: string;
  readonly fieldList: readonly string[];
}

/**
 * The strategy variants, read off `BoxStrategy` itself rather than written out
 * here.
 *
 * A hand-kept list would be a second statement of what a strategy is, free to
 * drift from the schema that decides it — and this diagnostic is only worth
 * having if it agrees with what actually gets rejected. Derived, a third
 * strategy is described here the day it joins the union, with no edit.
 */
const STRATEGY_SHAPE_LIST: readonly StrategyShape[] = (
  (BoxStrategy as unknown as { anyOf?: readonly unknown[] }).anyOf ?? []
).flatMap((variant): StrategyShape[] => {
  const properties = (
    variant as { properties?: Record<string, { const?: unknown }> }
  ).properties;
  const name = properties?.name?.const;

  return properties !== undefined && typeof name === 'string'
    ? [{ name, fieldList: Object.keys(properties) }]
    : [];
});

/** The strategy a `name:` value selects, or `undefined` if it selects none. */
function findStrategyShape(name: unknown): StrategyShape | undefined {
  return STRATEGY_SHAPE_LIST.find((shape) => shape.name === name);
}

/**
 * The one closing sentence both strategy-field diagnostics end on.
 *
 * **`The`, not `An`.** The name is interpolated from `STRATEGY_SHAPE_LIST`,
 * which is derived from the schema union — so the article cannot be chosen for
 * the word that follows it. An indefinite article would read "An lmdb-kv" by
 * luck only while shipping names begin with `l`, and break as soon as a
 * strategy starts with a consonant. A definite article is right for every name
 * a strategy can have, which is what a derived list requires.
 */
function describeStrategyFields(shape: StrategyShape): string {
  return `The ${shape.name} strategy takes exactly: ${shape.fieldList.join(', ')}.`;
}

/**
 * One field a strategy block declares that its own strategy does not take.
 *
 * Two shapes, because they are two different author mistakes: a field another
 * strategy *does* take is almost always the wrong `name:`, and is worth asking
 * about by name; anything else is a typo or a leftover.
 */
function describeStrategyField(parameters: {
  path: string;
  declared: StrategyShape;
  field: string;
}): string {
  const { path, declared, field } = parameters;

  const owner = STRATEGY_SHAPE_LIST.find(
    (shape) => shape.name !== declared.name && shape.fieldList.includes(field),
  );

  if (owner === undefined) {
    return (
      `${path} sets "${field}", which is not a field of ${declared.name}, the ` +
      `strategy it declares.${DETAIL}` +
      `${describeStrategyFields(declared)}${DETAIL}` +
      `Remove the field, or correct its spelling: an unrecognised field is an ` +
      `error in this format, never silently ignored.`
    );
  }

  return (
    `${path} sets "${field}", but declares name: ${declared.name} — "${field}" ` +
    `is a field of ${owner.name}, which is a different strategy.${DETAIL}` +
    `Did you mean name: ${owner.name}? The name is what chooses the strategy, ` +
    `and every other field of this block is read according to it.${DETAIL}` +
    `If ${declared.name} is what you meant, remove "${field}": ${declared.name} ` +
    `has no such field, so it decides nothing. Earlier revisions accepted it and ` +
    `dropped it silently, so this key may have been running as ${declared.name} ` +
    `all along.${DETAIL}` +
    `${describeStrategyFields(declared)}`
  );
}

/**
 * Every strategy block in a document, as `(document path, block)` pairs:
 * `storage.defaultStrategy` and each `strategy:` under a `storage.keys` entry —
 * the two places the format spells a strategy out.
 *
 * The second is swept for the reason this whole check exists rather than for
 * completeness: `BoxStrategy` is a union, so a strategy block the sweep misses
 * gets the branch dump that FORMAT.md, "Validation" forbids. A `keys:` entry
 * carrying `queueSizeMax` under `name: lmdb-kv` is the same author mistake in a
 * different block, and it must get the same sentence.
 */
function collectStrategyBlockList(
  document: unknown,
): { path: string; block: Record<string, unknown> }[] {
  const storage = isPlainObject(document) ? document.storage : undefined;

  if (!isPlainObject(storage)) {
    return [];
  }

  const blockList: { path: string; block: Record<string, unknown> }[] = [];

  if (isPlainObject(storage.defaultStrategy)) {
    blockList.push({
      path: 'storage.defaultStrategy',
      block: storage.defaultStrategy,
    });
  }

  if (isPlainObject(storage.keys)) {
    for (const [key, entry] of Object.entries(storage.keys)) {
      if (!isPlainObject(entry)) continue;
      if (!isPlainObject(entry.strategy)) continue;

      blockList.push({
        path: `${keyPath('storage.keys', key)}.strategy`,
        block: entry.strategy,
      });
    }
  }

  return blockList;
}

/**
 * Every field a strategy block declares that its declared strategy does not
 * take, as author-facing diagnostics.
 *
 * A block whose `name:` is missing or unrecognised is skipped: without a
 * strategy there is nothing to measure the fields against, and the schema's own
 * error for `name` is the one the author needs.
 *
 * Takes `unknown` because it runs before the schema, on whatever `parseConfig`
 * returned. Every problem is collected rather than the first: an author fixing
 * a `storage:` block should get the whole list in one pass.
 */
export function collectStrategyFieldProblems(document: unknown): string[] {
  const problems: string[] = [];

  for (const { path, block } of collectStrategyBlockList(document)) {
    const declared = findStrategyShape(block.name);

    if (declared === undefined) {
      continue;
    }

    for (const field of Object.keys(block)) {
      if (declared.fieldList.includes(field)) {
        continue;
      }

      problems.push(describeStrategyField({ path, declared, field }));
    }
  }

  return problems;
}

