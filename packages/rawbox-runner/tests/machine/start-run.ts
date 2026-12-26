import type { BoxStore } from '@rawbox/store';
import type { ContractRegistryCache } from '@rawbox/plugin/core';

import { WorkflowRun } from '../../src/machine/workflow-run.js';
import type {
  MachineContext,
  MachineExecution,
  MachineParams,
} from '../../src/machine/machine-types.js';

export interface StartedRun {
  /** Every phase entered so far, in order. */
  phaseList: string[];
  done: Promise<MachineContext>;
  stop: () => void;
}

/** Starts a run directly, without the CLI-facing tool around it, recording the phases it goes through. */
export function startRun(options: {
  boxStore: BoxStore;
  contractRegistryCache: ContractRegistryCache;
  workflow: MachineParams['workflow'];
  workspace?: string;
  execution?: MachineExecution;
  /** Called on each phase, after it was recorded. */
  onPhase?: (phase: string) => void;
}): StartedRun {
  const { boxStore, contractRegistryCache, workflow } = options;
  const phaseList: string[] = [];
  const run = new WorkflowRun(
    boxStore,
    contractRegistryCache,
    {
      checkpoint: { strategy: { name: 'lmdb-kv', valueSizeMax: 1024 }, workflowHash: 'hash' },
      onTransition: ({ phase }) => {
        phaseList.push(phase);
        options.onPhase?.(phase);
      },
    },
    {
      params: { runId: 'run-1', workflow, workspace: options.workspace ?? 'ws' },
      execution: options.execution ?? { todoStep: null, doneStep: null },
    },
  );
  return { phaseList, done: run.start(), stop: () => run.stop() };
}
