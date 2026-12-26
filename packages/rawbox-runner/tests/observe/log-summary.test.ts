import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { RunLogFollower, summarizeRunLog } from '../../src/observe/log-summary.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-log-summary-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

async function writeLog(name: string, lineList: readonly string[]): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, lineList.map((line) => `${line}\n`).join(''), 'utf-8');
  return filePath;
}

const j = (value: unknown): string => JSON.stringify(value);

describe('summarizeRunLog — main log', () => {
  it('counts events per kind, keeps the last event and reports the log readable', async () => {
    const logPath = await writeLog('run.ndjson', [
      j({ event: 'run.start' }),
      j({ event: 'step.end', outcome: 'ok' }),
      j({ event: 'step.end', outcome: 'ok' }),
      j({ event: 'log', message: 'last' }),
    ]);

    const summary = await summarizeRunLog(logPath);

    expect(summary).toEqual({
      eventCounts: { 'run.start': 1, 'step.end': 2, log: 1 },
      totalEvents: 4,
      lastEvent: { event: 'log', message: 'last' },
      readable: true,
      stepsOk: 2,
      stepsFailed: 0,
    });
  });

  it('skips blank, truncated and non-JSON lines, and files an event with no string kind under "unknown"', async () => {
    const logPath = await writeLog('run.ndjson', [
      j({ event: 'run.start' }),
      '',
      '{"event":"step.e',
      'not json',
      j({ event: 7 }),
      j({ no: 'kind' }),
    ]);

    const summary = await summarizeRunLog(logPath);

    expect(summary.eventCounts).toEqual({ 'run.start': 1, unknown: 2 });
    expect(summary.totalEvents).toBe(3);
    expect(summary.lastEvent).toEqual({ no: 'kind' });
  });

  it('is unreadable, and empty, when the log does not exist or holds no parseable line', async () => {
    const empty = { eventCounts: {}, totalEvents: 0, readable: false, stepsOk: 0, stepsFailed: 0 };
    expect(await summarizeRunLog(path.join(dir, 'missing.ndjson'))).toEqual(empty);
    expect(await summarizeRunLog(await writeLog('garbage.ndjson', ['nope', '{']))).toEqual(empty);
  });

  it('counts step outcomes itself when there is no run.end, ignoring step.end lines with another outcome', async () => {
    const logPath = await writeLog('run.ndjson', [
      j({ event: 'step.end', outcome: 'ok' }),
      j({ event: 'step.end', outcome: 'error' }),
      j({ event: 'step.end', outcome: 'error' }),
      j({ event: 'step.end', outcome: 'weird' }),
    ]);

    const summary = await summarizeRunLog(logPath);

    expect(summary.stepsOk).toBe(1);
    expect(summary.stepsFailed).toBe(2);
  });

  it('prefers run.end totals over its own count, and the last run.end when there are several', async () => {
    const logPath = await writeLog('run.ndjson', [
      j({ event: 'step.end', outcome: 'ok' }),
      j({ event: 'run.end', steps_total: 9, steps_failed: 9 }),
      j({ event: 'run.end', steps_total: 5, steps_failed: 2 }),
    ]);

    const summary = await summarizeRunLog(logPath);

    expect(summary.stepsOk).toBe(3);
    expect(summary.stepsFailed).toBe(2);
  });

  it('falls back to counting when run.end carries non-numeric totals', async () => {
    const logPath = await writeLog('run.ndjson', [
      j({ event: 'step.end', outcome: 'ok' }),
      j({ event: 'run.end', steps_total: '5', steps_failed: 2 }),
    ]);

    const summary = await summarizeRunLog(logPath);

    expect(summary.stepsOk).toBe(1);
    expect(summary.stepsFailed).toBe(0);
  });
});

describe('summarizeRunLog — last error', () => {
  async function lastErrorOf(lineList: readonly string[]): Promise<unknown> {
    const logPath = await writeLog('run.ndjson', [j({ event: 'run.start' })]);
    const errorLogPath = await writeLog('run.error.ndjson', lineList);
    return (await summarizeRunLog(logPath, errorLogPath)).lastError;
  }

  it('is absent without an error log path, or when the error log is missing', async () => {
    const logPath = await writeLog('run.ndjson', [j({ event: 'run.start' })]);
    expect((await summarizeRunLog(logPath)).lastError).toBeUndefined();
    expect((await summarizeRunLog(logPath, path.join(dir, 'none.ndjson'))).lastError).toBeUndefined();
  });

  it('takes ts, event and message from the last line', async () => {
    expect(
      await lastErrorOf([
        j({ event: 'log', message: 'older' }),
        j({ ts: '2026-01-01T00:00:00.000Z', event: 'bootstrap.error', message: 'newest' }),
      ]),
    ).toEqual({ ts: '2026-01-01T00:00:00.000Z', event: 'bootstrap.error', message: 'newest' });
  });

  it('reads the message from error.message when the line has none of its own', async () => {
    expect(await lastErrorOf([j({ event: 'step.end', error: { message: 'inner' } })])).toEqual({
      event: 'step.end',
      message: 'inner',
    });
  });

  it('falls back to the whole line, as JSON, when no message can be found', async () => {
    expect(await lastErrorOf([j({ error: 'plain string', n: 1 })])).toEqual({
      message: '{"error":"plain string","n":1}',
    });
  });

  it('skips a corrupt trailing line and uses the one before it', async () => {
    expect(await lastErrorOf([j({ message: 'good' }), '{"message":"cut off'])).toEqual({ message: 'good' });
  });

  it('drops a non-string ts or event rather than passing it through', async () => {
    expect(await lastErrorOf([j({ ts: 5, event: false, message: 'm' })])).toEqual({ message: 'm' });
  });
});

describe('summarizeRunLog — lines that are valid JSON but not event records', () => {
  it('skips null, numbers and arrays instead of abandoning the rest of the segment', async () => {
    const logPath = await writeLog('run.ndjson', [j({ event: 'run.start' }), 'null', '5', '[1]', j({ event: 'run.end', steps_total: 1, steps_failed: 0 })]);

    const summary = await summarizeRunLog(logPath);

    expect(summary.eventCounts).toEqual({ 'run.start': 1, 'run.end': 1 });
    expect(summary.stepsOk).toBe(1);
  });
});

describe('RunLogFollower — refreshing a log that grows', () => {
  const stepEnd = (outcome: string, note = ''): string => `${j({ event: 'step.end', outcome, note })}\n`;

  /** Every refresh must agree with reading the whole log from scratch. */
  async function expectSameAsFullRead(follower: RunLogFollower, logPath: string, errorPath?: string): Promise<void> {
    expect(await follower.refresh()).toEqual(await summarizeRunLog(logPath, errorPath));
  }

  it('agrees with a full read after every append, including one cut mid-line and mid-character', async () => {
    const logPath = path.join(dir, 'run.ndjson');
    const errorPath = path.join(dir, 'run.error.ndjson');
    const follower = new RunLogFollower(logPath, errorPath);
    await expectSameAsFullRead(follower, logPath, errorPath);

    const line = Buffer.from(stepEnd('error', '🚀 liftoff'));
    const insideTheRocket = line.indexOf(Buffer.from('🚀')) + 2;
    const chunkList = [
      Buffer.from(stepEnd('ok') + stepEnd('ok')),
      line.subarray(0, insideTheRocket),
      line.subarray(insideTheRocket, -1),
      line.subarray(-1),
      Buffer.from('not json\n\n'),
      Buffer.from(`${j({ event: 'run.end', steps_total: 3, steps_failed: 1 })}\n`),
    ];
    for (const chunk of chunkList) {
      await fs.appendFile(logPath, chunk);
      await fs.appendFile(errorPath, chunk);
      await expectSameAsFullRead(follower, logPath, errorPath);
    }

    const summary = await follower.refresh();
    expect(summary.eventCounts).toEqual({ 'step.end': 3, 'run.end': 1 });
    expect(summary.lastError).toMatchObject({ event: 'run.end' });
  });

  it('counts a last line that is complete but for its newline, and counts it once', async () => {
    const logPath = path.join(dir, 'run.ndjson');
    const follower = new RunLogFollower(logPath);
    await fs.writeFile(logPath, stepEnd('ok').trimEnd());
    expect((await follower.refresh()).stepsOk).toBe(1);

    await fs.appendFile(logPath, `\n${stepEnd('ok')}`);

    expect((await follower.refresh()).stepsOk).toBe(2);
  });

  it('follows the log across rolls, finishing the sealed segment first', async () => {
    const logPath = path.join(dir, 'run.ndjson');
    const follower = new RunLogFollower(logPath);
    await fs.writeFile(logPath, stepEnd('ok'));
    await expectSameAsFullRead(follower, logPath);

    await fs.appendFile(logPath, stepEnd('error'));
    await fs.writeFile(path.join(dir, 'run.1.ndjson'), stepEnd('ok'));
    await fs.writeFile(path.join(dir, 'run.2.ndjson'), stepEnd('ok', 'newest'));

    await expectSameAsFullRead(follower, logPath);
    const summary = await follower.refresh();
    expect(summary).toMatchObject({ stepsOk: 3, stepsFailed: 1, lastEvent: { note: 'newest' } });
  });

  it('keeps what it counted when rotation deletes the segment it was on', async () => {
    const logPath = path.join(dir, 'run.ndjson');
    const follower = new RunLogFollower(logPath);
    await fs.writeFile(logPath, stepEnd('ok') + stepEnd('ok'));
    await follower.refresh();

    await fs.rm(logPath);
    await fs.writeFile(path.join(dir, 'run.1.ndjson'), stepEnd('ok'));
    await fs.writeFile(path.join(dir, 'run.2.ndjson'), stepEnd('error'));

    expect(await follower.refresh()).toMatchObject({ stepsOk: 3, stepsFailed: 1 });
    expect(await follower.refresh()).toMatchObject({ stepsOk: 3, stepsFailed: 1 });
  });

  it('reads only what was appended', async () => {
    const logPath = await writeLog('run.ndjson', Array.from({ length: 5000 }, () => stepEnd('ok').trimEnd()));
    const follower = new RunLogFollower(logPath);
    await follower.refresh();
    const opened = vi.spyOn(fsSync, 'createReadStream');

    await fs.appendFile(logPath, stepEnd('error'));
    const summary = await follower.refresh();

    expect(summary).toMatchObject({ stepsOk: 5000, stepsFailed: 1 });
    const streamList = opened.mock.results.map((result) => result.value as fsSync.ReadStream);
    expect(streamList.map((stream) => stream.bytesRead)).toEqual([Buffer.byteLength(stepEnd('error'))]);
  });

  it('hands out summaries a later refresh does not change', async () => {
    const logPath = await writeLog('run.ndjson', [stepEnd('ok').trimEnd()]);
    const follower = new RunLogFollower(logPath);
    const before = await follower.refresh();

    await fs.appendFile(logPath, stepEnd('ok'));
    await follower.refresh();

    expect(before.eventCounts).toEqual({ 'step.end': 1 });
  });
});
