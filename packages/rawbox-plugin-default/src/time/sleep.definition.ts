import { ok } from '@rawbox/plugin/neverthrow';
import { createOperationDefinition } from '../contract-registry.js';
import { abortableSleep } from './abortable-sleep.js';

const sleepDefinition = createOperationDefinition(
  './time/sleep.definition.js',
  async (input, context) => {
    const { ms } = input;

    if (context.signal.aborted || ms > 0) {
      await abortableSleep(ms, context.signal);
    }

    return ok({
      timestamp: Date.now(),
    });
  }
);

export default sleepDefinition;
