import { ok } from '@rawbox/plugin/neverthrow';
import { createOperationDefinition } from '../contract-registry.js';
import { abortableSleep } from './abortable-sleep.js';

const workflowThrottleDefinition = createOperationDefinition(
  './time/workflow-throttle.definition.js',
  async (input, context) => {
    const { ms, lastTimestamp } = input;
    let sleepMs = Math.max(0, ms);

    if (typeof lastTimestamp === 'number') {
      const elapsed = Date.now() - lastTimestamp;
      sleepMs = Math.min(ms, Math.max(0, ms - elapsed));
    }

    if (context.signal.aborted || sleepMs > 0) {
      await abortableSleep(sleepMs, context.signal);
    }

    return ok({
      throttledMs: sleepMs,
      timestamp: Date.now(),
    });
  }
);

export default workflowThrottleDefinition;
