import { describe, it, expect, afterEach, vi } from 'vitest';
import { trace } from '@opentelemetry/api';

import { startOtelSdk } from '../src/telemetry/otel.js';

describe('startOtelSdk', () => {
  const savedName = process.env.OTEL_SERVICE_NAME;
  afterEach(() => {
    if (savedName === undefined) {
      delete process.env.OTEL_SERVICE_NAME;
    } else {
      process.env.OTEL_SERVICE_NAME = savedName;
    }
  });

  it('registers a real tracer provider and shuts down without warning when nothing was exported', async () => {
    const warn = vi.fn();
    // Point at a closed port: nothing is exported, so the shutdown must not need it.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';

    const session = await startOtelSdk(warn);
    try {
      const span = trace.getTracer('rawbox-test').startSpan('probe');
      // A no-op provider hands out spans with an all-zero trace id; a started SDK does not.
      expect(span.spanContext().traceId).not.toBe('00000000000000000000000000000000');
    } finally {
      await session.shutdown();
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    }

    expect(warn).not.toHaveBeenCalled();
  }, 30_000);

  it('uses OTEL_SERVICE_NAME when set and falls back to rawbox-cli when unset', async () => {
    const warn = vi.fn();
    const { ATTR_SERVICE_NAME } = await import('@opentelemetry/semantic-conventions');
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://127.0.0.1:9';
    const serviceNameOf = async (): Promise<unknown> => {
      trace.disable();
      const session = await startOtelSdk(warn);
      try {
        const span = trace.getTracer('rawbox-test').startSpan('probe') as unknown as {
          resource?: { attributes: Record<string, unknown> };
        };
        return span.resource?.attributes[ATTR_SERVICE_NAME];
      } finally {
        await session.shutdown();
        trace.disable();
      }
    };

    try {
      delete process.env.OTEL_SERVICE_NAME;
      expect(await serviceNameOf()).toBe('rawbox-cli');

      process.env.OTEL_SERVICE_NAME = 'custom-service';
      expect(await serviceNameOf()).toBe('custom-service');
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    }
  });

  it('swallows a late rejection from sdk.shutdown() after timeout without triggering unhandledRejection', async () => {
    const warn = vi.fn();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const { NodeSDK } = await import('@opentelemetry/sdk-node');
    let rejectShutdown!: (reason?: unknown) => void;
    const lateShutdown = new Promise<void>((_resolve, reject) => {
      rejectShutdown = reject;
    });
    const shutdownSpy = vi.spyOn(NodeSDK.prototype, 'shutdown').mockReturnValue(lateShutdown);

    try {
      const session = await startOtelSdk(warn);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const shutdownPromise = session.shutdown();
      await vi.advanceTimersByTimeAsync(15_000);
      await shutdownPromise;
      vi.useRealTimers();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('timed out after 15000ms'));

      rejectShutdown(new Error('late shutdown failure'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      shutdownSpy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
