import type { Result } from '@rawbox/plugin/neverthrow';

export interface InputIssue {
  keyword: string;
  instancePath: string;
  params: Record<string, unknown>;
}

const INPUT_PREFIX = 'Input validation error: ';

/**
 * The schema violations a `validatedHandler` reported for its input, read from
 * the outer error. Fails the calling test when the result is not an input
 * rejection, so a handler that ran, or one that failed for another reason,
 * cannot satisfy an assertion on the issues.
 */
export function inputIssues(result: Result<unknown, Error>): InputIssue[] {
  const { message } = result._unsafeUnwrapErr();
  if (!message.startsWith(INPUT_PREFIX)) {
    throw new Error(`Not an input rejection: ${message}`);
  }
  const issueList = JSON.parse(message.slice(INPUT_PREFIX.length)) as InputIssue[];
  return issueList.map(({ keyword, instancePath, params }) => ({
    keyword,
    instancePath,
    params,
  }));
}

/** Expected issue: the field is absent. */
export const missing = (field: string): InputIssue => ({
  keyword: 'required',
  instancePath: '',
  params: { requiredProperties: [field] },
});

/** Expected issue: the value at `instancePath` is not of JSON type `type`. */
export const wrongType = (instancePath: string, type: string): InputIssue => ({
  keyword: 'type',
  instancePath,
  params: { type },
});

/** Expected issue: no member of the union at `instancePath` accepted the value. */
export const notAnyOf = (instancePath: string): InputIssue => ({
  keyword: 'anyOf',
  instancePath,
  params: {},
});
