import { describe, it, expect } from 'vitest';

import {
  SourceCollector,
  chooseSource,
  possibleCandidates,
  type Candidate,
  type Gap,
  type SourceQuery,
  type Span,
  type StepWrite,
} from '../../src/observe/explain-rules.js';

// The corners of the rule that logs laid down by hand reach only by accident.
// `explain.test.ts` checks the rule as a whole.

const write = (value: unknown, span: Partial<Span>): StepWrite => ({
  kind: 'step',
  runId: 'run-a',
  earliestMs: 0,
  latestMs: 0,
  isProven: true,
  execution: { step: { index: 0, iteration: 0 } },
  binding: 'output',
  field: 'out',
  logged: { value },
  ...span,
});
const gap = (span: Partial<Span>): Gap => ({
  kind: 'gap',
  reason: 'log-trimmed',
  runId: 'run-a',
  earliestMs: 0,
  latestMs: 0,
  ...span,
});

/** The choice does not depend on the order the candidates were found in. */
function chosen(value: unknown, candidateList: readonly Candidate[]): unknown {
  const [choice, reversed] = [candidateList, [...candidateList].reverse()].map((list) =>
    chooseSource(list, { value }),
  );
  expect(reversed).toEqual(choice);
  return choice;
}

describe('choosing among possible writes', () => {
  it('takes the newest by its place in the log, even when the clock stepped back', () => {
    const older = write(1, { position: 1, earliestMs: 20, latestMs: 30 });
    const newer = write(1, { position: 2, earliestMs: 5, latestMs: 6 });
    expect(chosen(1, [older, newer])).toMatchObject({ write: newer, isAmbiguous: true });
  });

  it('takes the one that began last of two runs that overlap', () => {
    const older = write(1, { runId: 'run-a', earliestMs: 5, latestMs: 30 });
    const newer = write(1, { runId: 'run-b', earliestMs: 9, latestMs: 20 });
    expect(chosen(1, [older, newer])).toMatchObject({ write: newer, isAmbiguous: true });
  });

  it('lets a gap hide only what may have come after the write', () => {
    const match = write(1, { position: 5 });
    // It may still hold the write that was read.
    expect(chosen(1, [gap({ position: 4 }), match])).toMatchObject({ write: match, isAmbiguous: true });
    const later = gap({ position: 6 });
    expect(chosen(1, [match, later])).toBe(later);
  });
});

describe('collecting the writes of one run', () => {
  const query: SourceQuery = {
    runId: 'run-a',
    workflow: 'w',
    planStepList: [{ index: 0, input: {}, output: { out: 'w:k' }, error: { message: 'w:k' } }],
    keyList: ['w:k'],
    read: { runId: 'run-reader', position: 0, earliestMs: 11, latestMs: 12 },
  };
  const step = { index: 0, iteration: 0 };

  /** Adds events until the collector has seen enough, as a reader of the log does. */
  function collected(
    endMs: number,
    ...lineList: (readonly [atMs: number, event?: object])[]
  ): readonly Candidate[] {
    const collector = new SourceCollector(query);
    for (const [index, [atMs, event]] of lineList.entries()) {
      const position = index + 1;
      const isEnough = collector.add(
        event === undefined ? { position } : { position, atMs, event: { ...event } },
      );
      if (isEnough) {
        break;
      }
    }
    return collector.finish(endMs).get('w:k')!;
  }
  const started = { event: 'step.start', step };
  const ended = { event: 'step.end', step, outcome: 'ok', output: { out: 1 } };
  const failed = { event: 'step.end', step, outcome: 'error', error: { message: 'no' } };
  const log = { event: 'log' };

  it('waits, past the read, for what settles a step that ended before it', () => {
    const lineList = [[9, started], [10, failed], [13, log]] as const;
    expect(
      collected(20, ...lineList, [
        14,
        { event: 'run.end', outcome: 'error', error: { message: 'no' } },
      ]),
    ).toEqual([]);
    expect(
      collected(20, ...lineList, [14, { event: 'step.start', step: { index: 1 } }]),
    ).toMatchObject([{ isProven: true, earliestMs: 10, latestMs: 14 }]);
  });

  it('does not read on for a step that ended after the read', () => {
    const lineList = [[9, started], [13, ended], [14, started]] as const;
    const collector = new SourceCollector(query);
    expect(
      lineList.map(([atMs, event], index) => collector.add({ position: index, atMs, event })),
    ).toEqual([false, true, true]);
  });

  it('keeps the last step of an interrupted run in doubt', () => {
    expect(
      collected(20, [5, started], [6, ended], [7, { event: 'run.end', outcome: 'interrupted' }]),
    ).toMatchObject([{ isProven: false, earliestMs: 6, latestMs: 20 }]);
  });

  it('lets an unproven write last until the log ends, or its own time if that is later', () => {
    expect(collected(20, [5, started], [6, ended])).toMatchObject([{ latestMs: 20 }]);
    expect(collected(4, [5, started], [6, ended])).toMatchObject([{ latestMs: 6 }]);
  });

  it('dates a damaged line by the events around it', () => {
    expect(collected(20, [5, log], [0], [9, log])).toMatchObject([
      { reason: 'log-damaged', earliestMs: 5, latestMs: 9 },
    ]);
  });

  it('ignores a step event that names no step', () => {
    expect(
      collected(20, [5, started], [6, { event: 'step.end' }], [7, { event: 'step.start', step: 3 }]),
    ).toEqual([]);
  });

  it('finds the write that a segment opening on another step proves', () => {
    const other = { index: 1, iteration: 0 };
    expect(
      possibleCandidates(
        collected(20, [5, ended], [6, { ...ended, step: other }], [7, log]),
        query.read,
      ),
    ).toMatchObject([{ isProven: true, earliestMs: 5, latestMs: 6 }]);
  });
});

describe('steps missing from a log', () => {
  const planStepList = [
    { index: 0, label: 'gate', input: {}, output: {}, error: {} },
    { index: 1, label: 'work', input: {}, output: {}, error: {} },
    { index: 2, label: 'rest', input: {}, output: {}, error: {} },
    { index: 3, label: 'loop', input: {}, output: {}, error: {} },
    // Nothing below runs it but on purpose: a write proven after a gap clears it.
    { index: 4, label: 'write', input: {}, output: { out: 'w:k' }, error: { message: 'w:k' } },
  ];
  const query: SourceQuery = {
    runId: 'run-a',
    workflow: 'w',
    planStepList,
    keyList: ['w:k', 'w:seeded'],
    read: { runId: 'run-reader', position: 0, earliestMs: 1000, latestMs: 1000 },
  };

  const start = (index: number, iteration = 0) => ({ event: 'step.start', step: { index, iteration } });
  const end = (index: number, iteration = 0, output?: object) => ({
    event: 'step.end',
    step: { index, iteration },
    outcome: 'ok',
    ...(output === undefined ? {} : { output }),
  });
  /** One whole step. */
  const ran = (index: number, iteration = 0, output?: object) => [
    start(index, iteration),
    end(index, iteration, output),
  ];
  const failed = (index: number) => [
    start(index),
    { event: 'step.end', step: { index, iteration: 0 }, outcome: 'error', error: { message: 'no' } },
  ];
  const runStart = { event: 'run.start' };
  const seed = { event: 'storage.seed', keys: ['seeded'] };
  const runEnd = (outcome: string, steps_total: number) => ({ event: 'run.end', outcome, steps_total });

  /** Where steps are missing, as the number of events before the gap, for a key a step writes. */
  function missingAfter(...eventList: (object | 'damaged')[]): number[] {
    return gapsOf('w:k', eventList).map(({ position }) => position! - 0.5);
  }

  function gapsOf(key: string, eventList: readonly (object | 'damaged')[]): Gap[] {
    const collector = new SourceCollector(query);
    for (const [index, event] of eventList.entries()) {
      const position = index + 1;
      collector.add(
        event === 'damaged' ? { position } : { position, atMs: position, event: { ...(event as object) } },
      );
    }
    return collector
      .finish(eventList.length)
      .get(key)!
      .filter((candidate) => candidate.kind === 'gap')
      .filter(({ reason }) => reason === 'log-incomplete');
  }

  it.each([
    ['steps in order', [runStart, ...ran(0, 0, {}), ...ran(1, 0, {}), ...ran(2, 0, {})]],
    ['a jump to a label', [runStart, ...ran(0, 0, { label: 'rest' }), ...ran(2, 0, {})]],
    ['a jump to the start', [runStart, ...ran(0, 0, { label: '__START__' }), ...ran(0, 1, {})]],
    ['a jump to the end', [runStart, ...ran(0, 0, { label: '__END__' }), start(4)]],
    ['a jump whose label is not logged', [runStart, ...ran(0), ...ran(2), ...ran(0, 1)]],
    ['a jump after a step whose end is missing', [runStart, start(0), ...ran(2)]],
    ['an output that only looks like a label', [runStart, ...ran(0, 0, { label: 'rest' }), ...ran(1)]],
    ['a step that failed and is followed by the next', [runStart, ...failed(0), ...ran(1)]],
    ['a run that ended as often as it says', [runStart, ...ran(0), ...ran(1), runEnd('ok', 2)]],
    ['a run stopped in a step', [runStart, ...ran(0), start(1), runEnd('interrupted', 1)]],
    ['a run that ended after a step whose end is missing', [runStart, ...ran(0), start(2), runEnd('ok', 2)]],
    ['a run that ended as often as it says, one end missing', [runStart, start(0), ...ran(1), runEnd('ok', 2)]],
    ['a step the plan does not know, its end missing', [runStart, ...ran(0, 0, {}), ...ran(1), start(9), ...ran(2)]],
    ['a run.end without a count', [runStart, ...ran(0), { event: 'run.end', outcome: 'ok' }]],
    ['a resume at the step in flight', [runStart, ...ran(0), start(1), runStart, ...ran(1)]],
    ['a resume at the step whose outputs were lost', [runStart, ...ran(0), runStart, ...ran(0), ...ran(1)]],
    ['a resume at the next step', [runStart, ...ran(0), runStart, ...ran(1), runEnd('ok', 1)]],
    ['a resume at the next step, the end of the last missing', [runStart, start(0), runStart, ...ran(1)]],
    ['a resume across a logged jump', [runStart, ...ran(0, 0, { label: 'rest' }), runStart, ...ran(2)]],
    ['a resume stopped before any step', [runStart, start(0), runStart, runEnd('interrupted', 0), runStart, start(0)]],
    ['a log that lost its first segment', [{ event: 'log.rotate' }, ...ran(2, 7), ...ran(3, 7)]],
    ['a process that logs no steps', [runStart, ...ran(0), runStart, runEnd('error', 5), runStart, ...ran(3, 1), ...ran(0, 2)]],
    ['a damaged line, which is its own gap', [runStart, ...ran(0), 'damaged' as const, ...ran(3), ...ran(0, 4)]],
  ])('none after %s', (_name, eventList) => {
    expect(missingAfter(...eventList)).toEqual([]);
  });

  it.each([
    ['the first step is not the first of the run', [runStart, seed, ...ran(1)], [2]],
    ['the first step is not its first execution', [runStart, ...ran(0, 2)], [1]],
    ['a step was passed over without a jump', [runStart, ...ran(0, 0, {}), ...ran(2)], [3]],
    ['a step that failed is not followed by the next', [runStart, ...failed(0), ...ran(2)], [3]],
    ['the label names another step', [runStart, ...ran(0, 0, { label: 'loop' }), ...ran(2)], [3]],
    ['an execution of the same step is missing', [runStart, ...ran(0), ...ran(0, 2)], [3]],
    ['the step has run before', [runStart, ...ran(0), ...ran(1), ...ran(0, 3)], [5]],
    ['only the end of such a step is there', [runStart, ...ran(0), end(0, 2)], [3]],
    ['the run ended more steps', [runStart, ...ran(0), runEnd('ok', 2)], [3]],
    ['the run was stopped after the step in flight ended', [runStart, start(0), runEnd('interrupted', 1)], [2]],
    ['a resume passes over a step', [runStart, ...ran(0, 0, {}), runStart, ...ran(2)], [4]],
    ['a resume may have jumped, or not', [runStart, ...ran(0), runStart, ...ran(2)], [4]],
    ['a resume goes on elsewhere than the label says', [runStart, ...ran(0, 0, { label: 'rest' }), runStart, ...ran(1)], [4]],
    ['a resume passes over more than the step in flight', [runStart, start(0), runStart, ...ran(2)], [3]],
  ] as const)('when %s', (_name, eventList, expected) => {
    // Once told, it is not told again for steps that follow.
    const last = eventList.at(-1)!;
    const next = 'step' in last ? ran((last as ReturnType<typeof start>).step.index + 1, 9) : [];
    expect(missingAfter(...eventList, ...next)).toEqual(expected);
  });

  it('are told once when the run is resumed after it', () => {
    expect(
      missingAfter(runStart, ...ran(0), runEnd('interrupted', 4), runStart, ...ran(3, 1), runEnd('ok', 1)),
    ).toEqual([3]);
  });

  it('hide a seed only when they are missing from the start, without one', () => {
    expect(gapsOf('w:seeded', [runStart, ...ran(2)])).toMatchObject([{ earliestMs: -Infinity, latestMs: 2 }]);
    expect(gapsOf('w:seeded', [runStart, seed, ...ran(2)])).toEqual([]);
    expect(gapsOf('w:k', [runStart, seed, ...ran(2)])).toMatchObject([{ earliestMs: 2, latestMs: 3 }]);
    expect(gapsOf('w:seeded', [runStart, ...ran(0, 0, {}), ...ran(2)])).toEqual([]);
  });

  it('may have written from the start of a step whose end is missing', () => {
    expect(gapsOf('w:k', [runStart, ...ran(0), start(4), { event: 'log' }, ...ran(2)])).toMatchObject([
      { position: 5.5, earliestMs: 4, latestMs: 6 },
    ]);
    expect(gapsOf('w:k', [runStart, ...ran(0), start(4), runEnd('ok', 2)])).toMatchObject([
      { position: 5.5, earliestMs: 4, latestMs: 5 },
    ]);
  });
});
