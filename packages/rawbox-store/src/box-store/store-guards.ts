import type { Database } from 'lmdb';
import { ok, err, type Result } from 'neverthrow';

import { measureValueSize } from '../box-size.js';
import type { BoxLocation, BoxStrategy } from '../box.js';

/**
 * Write-side guard: measures `content` as it will be encoded and compares it
 * against the declared `valueSizeMax`. Names the *key*, because a workflow
 * declares many and the limit alone would not say which value was rejected.
 *
 * `db` is the LMDB database the value is headed for, so its live encoder does
 * the measuring; without one `measureValueSize` uses a standalone `Packr`.
 *
 * Not applied on the read path: a value written under a larger
 * `valueSizeMax` must stay readable after the declaration shrinks.
 *
 * This bounds **one value**, not the store. It is the only size constraint the
 * write path enforces; the workspace budget is a figure to provision with (see
 * the module comment in `box-store-lmdb.ts`).
 */
export function checkValueSize(
  content: unknown,
  valueSizeMax: number,
  key: string,
  db?: Database<unknown, string>,
): Result<void, string> {
  return measureValueSize(content, db).andThen((size) =>
    size > valueSizeMax
      ? err(
          `Value for key '${key}' exceeds valueSizeMax: ${size} bytes encoded, limit ${valueSizeMax}`,
        )
      : ok(),
  );
}

export function closedObserverMessage(workspace: string): string {
  return `Observer for workspace '${workspace}' is closed`;
}

/**
 * An observer is scoped to the workspace it opened: answering for another one
 * would be a wrong answer rather than an error.
 */
export function checkObservedWorkspace(
  boxLocation: BoxLocation,
  workspace: string,
): Result<void, string> {
  return boxLocation.workspace === workspace
    ? ok()
    : err(
        `Location addresses workspace '${boxLocation.workspace}' but this observer is open on '${workspace}'`,
      );
}

/** The strategies whose boxes live in PostgreSQL. */
export type PgStrategy = Extract<BoxStrategy, { name: 'pg-kv' | 'pg-fifo' }>;

export function isPgStrategy(strategy: BoxStrategy): strategy is PgStrategy {
  return strategy.name === 'pg-kv' || strategy.name === 'pg-fifo';
}

/** Where a box is, under a strategy PostgreSQL holds. */
export interface PgBoxTarget {
  readonly workflow: string;
  readonly key: string;
  readonly strategy: PgStrategy;
}
