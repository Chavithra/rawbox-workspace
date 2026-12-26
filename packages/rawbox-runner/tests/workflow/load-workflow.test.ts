import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadWorkflowFile } from '../../src/workflow/load-workflow.js';
import { DOCUMENT_KIND, FORMAT_VERSION } from '../../src/workflow/workflow-types.js';

describe('loadWorkflowFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rawbox-load-workflow-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function write(name: string, content: string): Promise<string> {
    const file = path.join(dir, name);
    await fs.writeFile(file, content);
    return file;
  }

  it('returns the schema-valid workflow', async () => {
    const file = await write(
      'ok.workflow.yaml',
      `kind: ${DOCUMENT_KIND.WORKFLOW}\nformatVersion: '${FORMAT_VERSION}'\nname: loaded\nstorage:\n  defaultStrategy:\n    name: lmdb-kv\n    valueSizeMax: 64\nsteps: []\n`,
    );

    const result = await loadWorkflowFile(file, 'ok.workflow.yaml');

    expect(result._unsafeUnwrap().name).toBe('loaded');
  });

  it('reports content that does not parse', async () => {
    const file = await write('bad.workflow.yaml', 'name: [unclosed\n');

    const failure = (await loadWorkflowFile(file, 'bad.workflow.yaml'))._unsafeUnwrapErr();

    expect(failure.kind).toBe('unparsable');
    expect(failure.message).toContain('Failed to parse');
  });

  it('reports a schema failure with the parsed document', async () => {
    const file = await write('invalid.workflow.yaml', `kind: ${DOCUMENT_KIND.WORKFLOW}\nname: 3\n`);

    const failure = (await loadWorkflowFile(file, 'invalid.workflow.yaml'))._unsafeUnwrapErr();

    expect(failure.kind).toBe('invalid');
    expect(failure.kind === 'invalid' && failure.document).toEqual({
      kind: DOCUMENT_KIND.WORKFLOW,
      name: 3,
    });
  });
});
