interface NumericOptionRule {
  readonly integer: boolean;
  readonly min: number;
}

/**
 * The first problem among `optionList`, as a message naming the flag, or
 * `undefined` when every given value is a finite number within its rule.
 * Absent values are not checked.
 */
export function numericOptionProblem(
  optionList: readonly (readonly [flag: string, value: number | undefined, rule: NumericOptionRule])[],
): string | undefined {
  for (const [flag, value, { integer, min }] of optionList) {
    if (value === undefined) {
      continue;
    }
    if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min) {
      return `${flag} expects ${integer ? 'an integer' : 'a number'} >= ${min}; got ${String(value)}`;
    }
  }
  return undefined;
}
