import { ok } from '@rawbox/plugin/neverthrow';
import { createControlFlowDefinition } from '../contract-registry.js';

const switchDefinition = createControlFlowDefinition(
  './control-flow/switch.definition.js',
  async (input) => {
    const { value, caseMap, defaultLabel } = input;

    // Own keys only: `value` may be "constructor" or "__proto__".
    const mappedLabel = Object.hasOwn(caseMap, value) ? caseMap[value] : undefined;

    return ok({ label: mappedLabel ?? defaultLabel });
  },
);

export default switchDefinition;
