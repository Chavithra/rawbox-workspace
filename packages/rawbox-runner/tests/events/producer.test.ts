import { describe, expect, it } from 'vitest';

import { buildRunPlan, RunEventProducer } from '../../src/events/producer.js';
import { MemoryRunEventSink } from '../../src/events/sink.js';
import type { MachineContext } from '../../src/machine/machine-types.js';

/** A started producer, with step 0 in flight when asked for. */
function startedProducer(options: { stepInFlight: boolean }): {
  producer: RunEventProducer;
  sink: MemoryRunEventSink;
} {
  const sink = new MemoryRunEventSink();
  const producer = new RunEventProducer({ runId: 'run-1', sinkList: [sink], heartbeatMs: 0 });
  producer.start('ws', 'wf');
  if (options.stepInFlight) {
    const context: MachineContext = {
      params: {
        runId: 'run-1',
        workspace: 'ws',
        workflow: { name: 'wf', pluginPathList: [], stepList: [] },
      },
      execution: { todoStep: { index: 0 }, doneStep: null },
    };
    producer.observe({ phase: 'running', context });
  }
  return { producer, sink };
}

describe('buildRunPlan', () => {
  it('names the workflow that owns each key, and omits a missing label', () => {
    const strategy = { name: 'lmdb-kv', valueSizeMax: 100 } as const;

    expect(
      buildRunPlan({
        name: 'wf',
        pluginPathList: [],
        stepList: [
          {
            definitionLocation: {
              contractRegistryHash: 'h',
              contractRegistryPath: '/x',
              definitionPath: './x.js',
            },
            storageLocation: {
              input: {
                enabled: { key: 'buys_enabled', workflow: 'risk-guard', strategy },
                size: { key: 'size', strategy },
              },
              output: { id: { key: 'order_id', strategy } },
              error: { message: { key: 'order_error', strategy } },
            },
          },
        ],
      }),
    ).toEqual([
      {
        index: 0,
        input: { enabled: 'risk-guard:buys_enabled', size: 'wf:size' },
        output: { id: 'wf:order_id' },
        error: { message: 'wf:order_error' },
      },
    ]);
  });
});

describe('RunEventProducer.end', () => {
  it('emits nothing for a run that never started', () => {
    const sink = new MemoryRunEventSink();
    const producer = new RunEventProducer({ runId: 'run-1', sinkList: [sink] });

    producer.end('error', { message: 'too early' });

    expect(sink.eventList).toEqual([]);
  });

  it('emits run.end once, however often it is called', () => {
    const { producer, sink } = startedProducer({ stepInFlight: false });

    producer.end('ok');
    producer.end('error', { message: 'afterthought' });

    expect(sink.ofKind('run.end')).toMatchObject([{ outcome: 'ok' }]);
  });

  it('puts the failure on run.end in a fixed key order, with the bound beside it', () => {
    const { producer, sink } = startedProducer({ stepInFlight: false });

    producer.end('error', { message: 'too slow', stack: 'at x' }, 40);

    const [runEnd] = sink.ofKind('run.end');
    expect(runEnd).toMatchObject({
      outcome: 'error',
      timed_out: true,
      timeout_ms: 40,
      error: { message: 'too slow', stack: 'at x' },
      severity: 'error',
    });
    expect(Object.keys(runEnd ?? {})).toEqual([
      'ts',
      'run_id',
      'workspace',
      'workflow',
      'event',
      'outcome',
      'duration_ms',
      'steps_total',
      'steps_failed',
      'timed_out',
      'timeout_ms',
      'error',
      'severity',
    ]);
  });

  it.each(['ok', 'interrupted'] as const)(
    'claims no failure on an outcome of %s, even when handed one',
    (outcome) => {
      const { producer, sink } = startedProducer({ stepInFlight: false });

      producer.end(outcome, { message: 'ignored' }, 40);

      const [runEnd] = sink.ofKind('run.end');
      expect(runEnd).toMatchObject({ outcome });
      for (const field of ['timed_out', 'timeout_ms', 'error', 'severity']) {
        expect(runEnd).not.toHaveProperty(field);
      }
    },
  );

  it("closes a step still in flight with the run's own error, and counts it", () => {
    const { producer, sink } = startedProducer({ stepInFlight: true });

    producer.end('error', { message: 'machine died', stack: 'at y' });

    expect(sink.eventList.map((event) => event.event)).toEqual([
      'run.start',
      'step.start',
      'step.end',
      'run.end',
    ]);
    expect(sink.ofKind('step.end')).toMatchObject([
      { outcome: 'error', error: { message: 'machine died', stack: 'at y' } },
    ]);
    expect(sink.ofKind('run.end')).toMatchObject([{ steps_total: 1, steps_failed: 1 }]);
  });

  it('says a step reported nothing when the run has no error to lend it', () => {
    const { producer, sink } = startedProducer({ stepInFlight: true });

    producer.end('ok');

    expect(sink.ofKind('step.end')).toMatchObject([
      { outcome: 'error', error: { message: 'The step did not report a result.' } },
    ]);
  });

  it('abandons a step in flight, uncounted, when the run was interrupted', () => {
    const { producer, sink } = startedProducer({ stepInFlight: true });

    producer.end('interrupted');

    expect(sink.ofKind('step.end')).toEqual([]);
    expect(sink.ofKind('run.end')).toMatchObject([{ steps_total: 0, steps_failed: 0 }]);
  });
});
