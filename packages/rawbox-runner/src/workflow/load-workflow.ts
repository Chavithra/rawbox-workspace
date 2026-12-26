import fs from 'node:fs/promises';

import { err, type Result } from 'neverthrow';

import { parseConfig } from '../utils/config.js';
import { validateWorkflowType } from './validation.js';
import type { Workflow } from './workflow-types.js';

export type WorkflowLoadFailure =
  | { readonly kind: 'unparsable'; readonly message: string }
  | { readonly kind: 'invalid'; readonly message: string; readonly document: unknown };

/**
 * Reads, parses and schema-checks a workflow document.
 *
 * A read error throws: every caller already reports I/O failures in its own
 * words. An `invalid` failure carries the parsed document so a caller can
 * explain the schema error in terms of what was written.
 */
export async function loadWorkflowFile(
  absolutePath: string,
  source: string,
): Promise<Result<Workflow, WorkflowLoadFailure>> {
  const content = await fs.readFile(absolutePath, 'utf-8');
  const parsed = parseConfig(content, absolutePath);
  if (parsed.isErr()) {
    return err({ kind: 'unparsable', message: parsed.error });
  }

  const document = parsed.value;
  return validateWorkflowType(document, source).mapErr((error) => ({
    kind: 'invalid' as const,
    message: error.message,
    document,
  }));
}
