import { err, ok } from '@rawbox/plugin/neverthrow';
import { createOperationDefinition } from '../contract-registry.js';

const ORDER_OPERATORS = {
  gt: (a: number | string, b: number | string) => a > b,
  gte: (a: number | string, b: number | string) => a >= b,
  lt: (a: number | string, b: number | string) => a < b,
  lte: (a: number | string, b: number | string) => a <= b,
} as const;

const compareDefinition = createOperationDefinition(
  './value-ops/compare.definition.js',
  async (input) => {
    const { a, b, operator } = input;

    if (operator === 'eq') {
      return ok({ result: a === b });
    }

    if (operator === 'ne') {
      return ok({ result: a !== b });
    }

    const sameOrderableType =
      typeof a === typeof b &&
      (typeof a === 'number' || typeof a === 'string');

    if (!sameOrderableType) {
      return err({
        message: `Cannot order ${typeof a} against ${typeof b}`,
      });
    }

    return ok({ result: ORDER_OPERATORS[operator](a, b) });
  },
);

export default compareDefinition;
