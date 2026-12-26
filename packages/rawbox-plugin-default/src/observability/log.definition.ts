import { ok } from '@rawbox/plugin/neverthrow';
import { createOperationDefinition } from '../contract-registry.js';
import { emitLogOrConsole, toSerializable } from '../emit-log.js';

/**
 * `observability/log` — one structured line, authored by the workflow.
 *
 * The line goes to the **host's run-event stream** when there is a host
 * (`context.emitRunEvent`, {@link HandlerContext} from `@rawbox/plugin`), so
 * that under `@rawbox/runner` a workflow-authored log lands in the same NDJSON
 * file, the same terminal renderer and the same OTel exporter as the runner's
 * own `step.*` events, sharing their envelope (OBSERVABILITY.md, "The run-event
 * stream").
 *
 * `console` is the **fallback**, not the primary path (`../emit-log.js`).
 */
const logDefinition = createOperationDefinition(
  './observability/log.definition.js',
  async (input, context) => {
    const { level, message, data } = input;
    const timestamp = Date.now();

    const line = {
      level,
      message,
      ...(data !== undefined ? { data: toSerializable(data) } : {}),
    };
    emitLogOrConsole(context, line, { timestamp, ...line }, level);

    return ok({ timestamp });
  },
);

export default logDefinition;
