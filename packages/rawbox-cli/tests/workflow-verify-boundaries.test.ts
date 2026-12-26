import { it, expect, vi } from 'vitest';
import { err } from 'neverthrow';

import { validateStorageBoundaries } from '@rawbox/runner';

import { checkResolution } from '../src/commands/workflow/verify-plan.js';
import { loadedFakePlugin } from './fake-plugin.js';
import { textOf, workflowFrom, workflowYaml } from './plan-fixtures.js';

vi.mock('@rawbox/runner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@rawbox/runner')>()),
  validateStorageBoundaries: vi.fn(),
}));

// ---------------------------------------------------------------------------
// A schema-valid document cannot produce a boundary-violating resolved model:
// the binding schemas refuse the authored mistake first, and the resolver builds
// every location itself. So what is under test is which model the check is
// given. The authored document has `steps` and no `stepList`, and passing it
// would match nothing and succeed vacuously. Substituting the validator is the
// only way to see that, and that its rejection is honoured.
// ---------------------------------------------------------------------------

it('checks storage boundaries on the resolved workflow, and honours a rejection', () => {
  const validate = vi.mocked(validateStorageBoundaries);
  validate.mockReturnValue(err(new Error('injected')));

  const report = checkResolution(workflowFrom(workflowYaml()), 'main-workspace', loadedFakePlugin());

  expect(validate).toHaveBeenCalledTimes(1);
  const [resolved, workspaceName] = validate.mock.calls[0]!;
  expect(workspaceName).toBe('main-workspace');
  expect(resolved).not.toHaveProperty('steps');
  expect(resolved.stepList).toHaveLength(1);
  // `plugin:`/`operation:` have become a location.
  expect(resolved.stepList[0]).toHaveProperty('definitionLocation');
  expect(resolved.stepList[0]).toHaveProperty('storageLocation');

  expect(report.passed).toBe(false);
  expect(textOf(report.lineList)).toEqual([
    'error: Storage boundary validation failed:\n  injected',
  ]);
});
