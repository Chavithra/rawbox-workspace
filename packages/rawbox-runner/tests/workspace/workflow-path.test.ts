import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveWorkspaceWorkflowPath } from '../../src/workspace/workflow-path.js';

describe('resolveWorkspaceWorkflowPath', () => {
  it('resolves an entry against the workspace directory', () => {
    expect(resolveWorkspaceWorkflowPath('/ws', './workflows/a.yaml')).toBe('/ws/workflows/a.yaml');
  });

  it('names one path for every spelling of the same entry', () => {
    const spellings = ['./workflows/a.yaml', 'workflows/a.yaml', 'workflows/./a.yaml', 'workflows//a.yaml', 'x/../workflows/a.yaml'];

    expect(new Set(spellings.map((entry) => resolveWorkspaceWorkflowPath('/ws', entry)))).toEqual(
      new Set(['/ws/workflows/a.yaml']),
    );
  });

  it('collapses `..` segments lexically, leaving the workspace directory', () => {
    expect(resolveWorkspaceWorkflowPath('/ws/inner', '../shared/b.yaml')).toBe('/ws/shared/b.yaml');
  });

  it('keeps an absolute entry as it is, whatever the workspace directory', () => {
    expect(resolveWorkspaceWorkflowPath('/ws', '/elsewhere/c.yaml')).toBe('/elsewhere/c.yaml');
  });

  it('resolves a relative workspace directory against the cwd, not the entry', () => {
    expect(resolveWorkspaceWorkflowPath('rel', 'a.yaml')).toBe(path.join(process.cwd(), 'rel', 'a.yaml'));
  });

  it('touches no file: a path that does not exist still resolves', () => {
    expect(resolveWorkspaceWorkflowPath('/definitely/not/here', 'missing.yaml')).toBe(
      '/definitely/not/here/missing.yaml',
    );
  });
});
