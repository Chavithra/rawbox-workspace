import { ok, err, Result } from 'neverthrow';

import { type BoxLocation } from '../box.js';
import { errorMessage } from '../error-message.js';
import { descriptorFor, seedCapacityOf } from '../strategy/descriptor.js';
import { type BoxObserverAsync } from './box-observer.js';
import {
  isInternalBoxKey,
  type BoxInspection,
  type BoxQueueDepth,
} from './box-peek.js';
import {
  decodePgValue,
  type PgPool,
  type PgPoolCache,
  wrongPgStrategyMessage,
} from './box-store-pg.js';
import {
  checkObservedWorkspace,
  closedObserverMessage,
  isPgStrategy,
  type PgBoxTarget,
} from './store-guards.js';

function unsupportedStrategyError(strategyName: string): string {
  return (
    `Unsupported strategy: '${strategyName}' — BoxObserverPg observes 'pg-kv' and ` +
    `'pg-fifo' only. Open an observer for that backend instead, or declare a PostgreSQL ` +
    `strategy for this key.`
  );
}

interface WorkflowRow extends Record<string, unknown> {
  readonly workflow: string;
}

interface BoxSummaryRow extends Record<string, unknown> {
  readonly key: string;
  readonly strategy: string;
  readonly kv_payload: Uint8Array | null;
  readonly fifo_depth: number | string;
}

interface FifoStatsRow extends Record<string, unknown> {
  readonly key: string;
  readonly entry_count: number | string;
  readonly total_bytes: number | string;
  readonly max_bytes: number | string;
}

interface BoxStrategyAndKvRow extends Record<string, unknown> {
  readonly strategy: string;
  readonly kv_payload: Uint8Array | null;
}

interface BoxStrategyAndDepthRow extends Record<string, unknown> {
  readonly strategy: string;
  readonly fifo_depth: number | string;
}

interface FifoPayloadRow extends Record<string, unknown> {
  readonly payload: Uint8Array;
}

function inspectCell({ key, kv_payload }: BoxSummaryRow): BoxInspection {
  const valueSizeBytes = kv_payload?.byteLength ?? 0;
  return {
    key,
    strategy: 'pg-kv',
    entryCount: kv_payload === null ? 0 : 1,
    valueSizeBytes,
    valueSizeMaxBytes: valueSizeBytes,
  };
}

/** `stats` covers the queue's items; a queue without any has none. */
function inspectQueue(row: BoxSummaryRow, stats: FifoStatsRow | undefined): BoxInspection {
  const entryCount = Number(stats?.entry_count ?? row.fifo_depth);
  return {
    key: row.key,
    strategy: 'pg-fifo',
    entryCount,
    valueSizeBytes: Number(stats?.total_bytes ?? 0),
    valueSizeMaxBytes: Number(stats?.max_bytes ?? 0),
    queueDepth: entryCount,
  };
}

/**
 * PostgreSQL implementation of {@link BoxObserverAsync} for observing
 * `pg-kv` and `pg-fifo` boxes across multihost runs without mutating state.
 */
export class BoxObserverPg implements BoxObserverAsync {
  private closed = false;

  private constructor(
    public readonly workspace: string,
    private readonly pool: PgPool,
  ) {}

  public static async create(
    workspace: string,
    connection: string,
    poolCache: PgPoolCache,
  ): Promise<Result<BoxObserverPg, string>> {
    const poolResult = await poolCache.getOrCreatePool(connection);
    if (poolResult.isErr()) {
      return err(poolResult.error);
    }
    return ok(new BoxObserverPg(workspace, poolResult.value));
  }

  public async listWorkflows(): Promise<Result<string[], string>> {
    return this.observe('listWorkflows failed', async () => {
      const result = await this.pool.query<WorkflowRow>(
        `SELECT DISTINCT workflow
         FROM rawbox_boxes
         WHERE workspace = $1
         ORDER BY workflow ASC`,
        [this.workspace],
      );
      return ok(result.rows.map((row) => row.workflow));
    });
  }

  public async listKeys(workflow: string): Promise<Result<BoxInspection[], string>> {
    return this.observe('listKeys failed', async () => {
      const boxRes = await this.pool.query<BoxSummaryRow>(
        `SELECT key, strategy, kv_payload, fifo_depth
         FROM rawbox_boxes
         WHERE workspace = $1 AND workflow = $2
         ORDER BY key ASC`,
        [this.workspace, workflow],
      );
      const hasFifo = boxRes.rows.some((row) => row.strategy === 'pg-fifo');
      const statsByKey = hasFifo
        ? await this.readFifoStats(workflow)
        : new Map<string, FifoStatsRow>();

      const inspectionList: BoxInspection[] = [];
      for (const row of boxRes.rows) {
        if (isInternalBoxKey(row.key)) {
          continue;
        }
        if (row.strategy === 'pg-kv') {
          inspectionList.push(inspectCell(row));
        } else if (row.strategy === 'pg-fifo') {
          inspectionList.push(inspectQueue(row, statsByKey.get(row.key)));
        }
      }
      return ok(inspectionList);
    });
  }

  public async peek(boxLocation: BoxLocation): Promise<Result<unknown, string>> {
    return this.observeBox('peek', boxLocation, (target) =>
      target.strategy.name === 'pg-kv' ? this.peekCell(target) : this.peekHead(target),
    );
  }

  public async peekAll(boxLocation: BoxLocation): Promise<Result<unknown[], string>> {
    return this.observeBox('peekAll', boxLocation, async (target) => {
      if (target.strategy.name === 'pg-kv') {
        return (await this.peekCell(target)).map((content) => [content]);
      }

      const depthResult = await this.readFifoDepth(target);
      if (depthResult.isErr()) {
        return err(depthResult.error);
      }

      const payloadList = await this.readFifoPayloads(target, '');
      return payloadList.length > 0
        ? Result.combine(payloadList.map(decodePgValue))
        : err(descriptorFor(target.strategy).emptyReadMessage);
    });
  }

  public async depth(boxLocation: BoxLocation): Promise<Result<BoxQueueDepth, string>> {
    return this.observeBox('depth', boxLocation, async (target) => {
      const { key, strategy } = target;
      if (strategy.name !== 'pg-fifo') {
        return err(
          `Depth is not a property of strategy '${strategy.name}'; key '${key}' has no depth to report`,
        );
      }

      const depthResult = await this.readFifoDepth(target);
      const capacity = seedCapacityOf(strategy) ?? strategy.queueSizeMax;
      return depthResult.map((used) => ({ used, capacity }));
    });
  }

  public async close(): Promise<void> {
    this.closed = true;
  }

  /** Runs `read` unless the observer is closed; a throw is reported under `failureLabel`. */
  private async observe<TValue>(
    failureLabel: string,
    read: () => Promise<Result<TValue, string>>,
  ): Promise<Result<TValue, string>> {
    if (this.closed) {
      return err(closedObserverMessage(this.workspace));
    }
    try {
      return await read();
    } catch (e: unknown) {
      return err(`PostgreSQL ${failureLabel}: ${errorMessage(e)}`);
    }
  }

  /** {@link observe} for one box, once its location is one this observer reads. */
  private async observeBox<TValue>(
    operation: string,
    boxLocation: BoxLocation,
    read: (target: PgBoxTarget) => Promise<Result<TValue, string>>,
  ): Promise<Result<TValue, string>> {
    const { workflow, key, strategy } = boxLocation;
    return this.observe(`${operation} failed for key '${key}'`, async () => {
      const checkResult = checkObservedWorkspace(boxLocation, this.workspace);
      if (checkResult.isErr()) {
        return err(checkResult.error);
      }
      return isPgStrategy(strategy)
        ? read({ workflow, key, strategy })
        : err(unsupportedStrategyError(strategy.name));
    });
  }

  private async peekCell({ workflow, key, strategy }: PgBoxTarget): Promise<Result<unknown, string>> {
    const result = await this.pool.query<BoxStrategyAndKvRow>(
      `SELECT strategy, kv_payload
       FROM rawbox_boxes
       WHERE workspace = $1 AND workflow = $2 AND key = $3`,
      [this.workspace, workflow, key],
    );
    const row = result.rows[0];
    if (row !== undefined && row.strategy !== 'pg-kv') {
      return err(wrongPgStrategyMessage(key, 'pg-kv', row.strategy));
    }
    const payload = row?.kv_payload ?? undefined;
    return payload === undefined
      ? err(descriptorFor(strategy).emptyReadMessage)
      : decodePgValue(payload);
  }

  private async peekHead(target: PgBoxTarget): Promise<Result<unknown, string>> {
    const depthResult = await this.readFifoDepth(target);
    if (depthResult.isErr()) {
      return err(depthResult.error);
    }

    const [head] = depthResult.value > 0 ? await this.readFifoPayloads(target, 'LIMIT 1') : [];
    return head === undefined
      ? err(descriptorFor(target.strategy).emptyReadMessage)
      : decodePgValue(head);
  }

  /**
   * A queue's recorded depth, 0 when nothing was ever put in it.
   * An `Err` when the key holds another strategy's data.
   */
  private async readFifoDepth({ workflow, key }: PgBoxTarget): Promise<Result<number, string>> {
    const result = await this.pool.query<BoxStrategyAndDepthRow>(
      `SELECT strategy, fifo_depth
       FROM rawbox_boxes
       WHERE workspace = $1 AND workflow = $2 AND key = $3`,
      [this.workspace, workflow, key],
    );
    const row = result.rows[0];
    return row === undefined || row.strategy === 'pg-fifo'
      ? ok(Number(row?.fifo_depth ?? 0))
      : err(wrongPgStrategyMessage(key, 'pg-fifo', row.strategy));
  }

  /** The encoded entries of a queue, oldest first. */
  private async readFifoPayloads(
    { workflow, key }: PgBoxTarget,
    limitClause: '' | 'LIMIT 1',
  ): Promise<Uint8Array[]> {
    const result = await this.pool.query<FifoPayloadRow>(
      `SELECT payload
       FROM rawbox_fifo_items
       WHERE workspace = $1 AND workflow = $2 AND key = $3
       ORDER BY id ASC
       ${limitClause}`,
      [this.workspace, workflow, key],
    );
    return result.rows.map((row) => row.payload);
  }

  private async readFifoStats(workflow: string): Promise<Map<string, FifoStatsRow>> {
    const result = await this.pool.query<FifoStatsRow>(
      `SELECT
         key,
         COUNT(*) AS entry_count,
         COALESCE(SUM(OCTET_LENGTH(payload)), 0) AS total_bytes,
         COALESCE(MAX(OCTET_LENGTH(payload)), 0) AS max_bytes
       FROM rawbox_fifo_items
       WHERE workspace = $1 AND workflow = $2
       GROUP BY key`,
      [this.workspace, workflow],
    );
    return new Map(result.rows.map((row) => [row.key, row]));
  }
}
