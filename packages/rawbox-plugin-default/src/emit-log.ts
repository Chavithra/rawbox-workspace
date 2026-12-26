import type { HandlerContext } from '@rawbox/plugin/core';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** JSON-encodable, or the marker that replaces it when it is not. */
const UNSERIALIZABLE = '[unserializable]';

/**
 * Replaces `data` with {@link UNSERIALIZABLE} when it cannot be JSON-encoded.
 *
 * Done before the value goes anywhere rather than at each destination: circular
 * values must degrade without failing the step, identically whether routed to
 * a host or printed to `console`.
 */
export function toSerializable(data: unknown): unknown {
  try {
    JSON.stringify(data);
    return data;
  } catch {
    return UNSERIALIZABLE;
  }
}

/** The host's `log` run event. `level` is the severity every consumer reads. */
interface LogLine {
  level: LogLevel;
  message: string;
  data?: unknown;
}

/**
 * Sends one `log` line to the host's run-event stream, or prints
 * `fallbackLine` as JSON when no host is attached — a unit test, or a runtime
 * embedding the definition directly — so the line is never silently dropped.
 *
 * The event names its *kind* only; the host owns that kind and never asks
 * which plugin an event came from.
 */
export function emitLogOrConsole(
  context: HandlerContext,
  line: LogLine,
  fallbackLine: Record<string, unknown>,
  fallbackLevel: LogLevel = 'info',
): void {
  if (!context.emitRunEvent({ event: 'log', ...line })) {
    console[fallbackLevel](JSON.stringify(fallbackLine));
  }
}
