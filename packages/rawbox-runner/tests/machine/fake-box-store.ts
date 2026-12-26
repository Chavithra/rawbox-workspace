import { ok, type Result } from 'neverthrow';
import type { Box, BoxLocation, BoxStore, BoxTransactionBatch } from '@rawbox/store';

/** Records every `transact` batch, and answers each with `answer`. */
export class FakeBoxStore implements BoxStore {
  readonly batchList: BoxTransactionBatch[] = [];
  readonly postPutList: Box<unknown>[] = [];

  constructor(
    private readonly answer: (
      batch: BoxTransactionBatch,
      callIndex: number,
    ) => Promise<Result<Record<string, unknown>, string>> = async () => ok({}),
  ) {}

  async transact(batch: BoxTransactionBatch): Promise<Result<Record<string, unknown>, string>> {
    this.batchList.push(batch);
    const res = await this.answer(batch, this.batchList.length - 1);
    if (res.isOk() && batch.afterGets) {
      this.postPutList.push(...batch.afterGets(res.value));
    }
    return res;
  }

  async get(location: BoxLocation): Promise<Result<unknown, string>> {
    throw new Error(`unexpected get of "${location.key}"`);
  }

  async put(box: Box<unknown>): Promise<Result<void, string>> {
    throw new Error(`unexpected put of "${box.location.key}"`);
  }
}
