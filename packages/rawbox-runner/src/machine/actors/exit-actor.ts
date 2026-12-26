import { ok, err, type Result } from 'neverthrow';

import {
  buildBoxRecord,
  type Box,
  type BoxStore,
} from '@rawbox/store';

import type { MachineExecution } from '../machine-types.js';
import type { ResolvedStep } from '../../workflow/step-types.js';
import type { ResolvedWorkflow } from '../../workflow/workflow-types.js';
import { buildCheckpointBox, type CheckpointTarget } from '../checkpoint.js';

export const getOutputBoxRecord = (
  doneStep: MachineExecution['doneStep'],
  stepList: ResolvedStep[],
  workflow: string,
  workspace: string,
): Result<Record<string, Box<unknown>>, string> => {
  if (!doneStep) {
    return ok({});
  }

  const stepIndex = doneStep.index;
  const step = stepList[stepIndex];

  if (!step) {
    return err(`Can't find the step with index ${stepIndex}`);
  }

  return doneStep.kind === 'ok'
    ? buildBoxRecord(
        step.storageLocation.output,
        doneStep.outputRecord,
        workflow,
        workspace,
      )
    : buildBoxRecord(
        step.storageLocation.error,
        doneStep.errorRecord,
        workflow,
        workspace,
      );
};

export const exitFunc = async ({
  input: {
    boxStore,
    workflow,
    workspace,
    execution,
    runId,
    checkpoint,
    hasError,
  },
}: {
  input: {
    boxStore: BoxStore;
    workflow: ResolvedWorkflow;
    workspace: string;
    execution: MachineExecution;
    runId: string;
    checkpoint: CheckpointTarget;
    hasError?: boolean | undefined;
  };
}): Promise<Result<void, Error>> => {
  if (hasError) {
    return ok(undefined);
  }

  const doneStep = execution.doneStep;
  const outputBoxes: Box<unknown>[] = [];

  if (doneStep) {
    const stepList = workflow.stepList;
    const outputBoxRecordResult = getOutputBoxRecord(
      doneStep,
      stepList,
      workflow.name,
      workspace,
    );
    if (outputBoxRecordResult.isErr()) {
      return err(new Error(outputBoxRecordResult.error));
    }
    outputBoxes.push(...Object.values(outputBoxRecordResult.value));
  }

  outputBoxes.push(
    buildCheckpointBox({
      runId,
      workflow: workflow.name,
      workspace,
      target: checkpoint,
      position: { status: 'completed' },
      iterationByStepIndex: execution.iterationByStepIndex ?? {},
    }),
  );

  const writeResult = await boxStore.transact({ puts: outputBoxes });

  if (writeResult.isErr()) {
    return err(new Error(writeResult.error));
  }

  return ok(undefined);
};
