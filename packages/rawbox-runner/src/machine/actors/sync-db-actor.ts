import { ok, err, type Result } from 'neverthrow';

import {
  type Box,
  type BoxLocation,
  type BoxStore,
  type BoxStrategy,
  type BoxTransactionBatch,
  type ReadBoxLocation,
} from '@rawbox/store';

import type { MachineExecution } from '../machine-types.js';
import type { ResolvedStep } from '../../workflow/step-types.js';
import type { ResolvedWorkflow } from '../../workflow/workflow-types.js';
import { buildCheckpointBox, type CheckpointTarget } from '../checkpoint.js';
import { getOutputBoxRecord } from './exit-actor.js';

export const getInputBoxLocationRecord = (
  stepList: ResolvedStep[],
  todoStep: MachineExecution['todoStep'],
): Result<Record<string, ReadBoxLocation>, string> => {
  if (!todoStep) {
    return err(`Invalid state: there should be a todoStep`);
  }

  const stepIndex = todoStep.index;
  const step = stepList[stepIndex];

  if (!step) {
    return err(`Can't find the step with index ${stepIndex}`);
  }

  return ok(step.storageLocation.input);
};

function isFifoStrategy(strategy: BoxStrategy): boolean {
  return strategy.name === 'lmdb-fifo' || strategy.name === 'pg-fifo';
}

function partitionStepInputs(
  inputBoxLocationRecord: Record<string, ReadBoxLocation>,
  savedFifoInputs: Readonly<Record<string, unknown>> | undefined,
): {
  getsToRead: Record<string, ReadBoxLocation>;
  reusedFifoInputs: Record<string, unknown>;
  fifoFields: string[];
  freshFifoFields: string[];
  allFifoSaved: boolean;
} {
  const getsToRead: Record<string, ReadBoxLocation> = {};
  const reusedFifoInputs: Record<string, unknown> = {};
  const fifoFields: string[] = [];
  const freshFifoFields: string[] = [];

  for (const [field, loc] of Object.entries(inputBoxLocationRecord)) {
    if (isFifoStrategy(loc.strategy)) {
      fifoFields.push(field);
      if (savedFifoInputs !== undefined && Object.hasOwn(savedFifoInputs, field)) {
        reusedFifoInputs[field] = savedFifoInputs[field];
        continue;
      }
      freshFifoFields.push(field);
    }
    getsToRead[field] = loc;
  }

  return {
    getsToRead,
    reusedFifoInputs,
    fifoFields,
    freshFifoFields,
    allFifoSaved:
      fifoFields.length > 0 && freshFifoFields.length === 0 && savedFifoInputs !== undefined,
  };
}

/**
 * Writes the finished step's outputs and reads the next step's inputs in ONE
 * atomic batch via `BoxStore.transact`. Both halves in one commit is the point:
 * a crash between them would leave a step's outputs visible while the successor
 * never observed them.
 */
export const syncData = async (
  boxStore: BoxStore,
  inputBoxLocationRecord: Record<string, ReadBoxLocation>,
  outputBoxRecord: Record<string, Box<unknown>>,
  workflowName: string,
  workspaceName: string,
  checkpointBox: Box<unknown>,
  afterGets?: BoxTransactionBatch['afterGets'],
): Promise<Result<Record<string, unknown>, string>> => {
  const resolvedGets: Record<string, BoxLocation> = {};
  for (const [key, location] of Object.entries(inputBoxLocationRecord)) {
    resolvedGets[key] = {
      key: location.key,
      workflow: location.workflow ?? workflowName,
      workspace: workspaceName,
      strategy: location.strategy,
    };
  }

  return boxStore.transact({
    puts: [...Object.values(outputBoxRecord), checkpointBox],
    gets: resolvedGets,
    ...(afterGets !== undefined ? { afterGets } : {}),
  });
};

export const syncDbFunc = async ({
  input: {
    boxStore,
    workflow,
    workspace,
    execution,
    runId,
    checkpoint,
  },
}: {
  input: {
    boxStore: BoxStore;
    workflow: ResolvedWorkflow;
    workspace: string;
    execution: MachineExecution;
    runId: string;
    checkpoint: CheckpointTarget;
  };
}): Promise<Result<{
  doneStep: MachineExecution['doneStep'];
  todoStep: MachineExecution['todoStep'];
}, Error>> => {
  const doneStep = execution.doneStep;
  const todoStep = execution.todoStep;
  if (!todoStep) {
    return err(new Error('Parameter `todoStep` should be defined at this stage.'));
  }

  const stepList = workflow.stepList;
  const outputBoxRecordResult = getOutputBoxRecord(doneStep, stepList, workflow.name, workspace);
  if (outputBoxRecordResult.isErr()) {
    return err(new Error(outputBoxRecordResult.error));
  }
  const outputBoxRecord = outputBoxRecordResult.value;

  const inputBoxLocationRecordResult = getInputBoxLocationRecord(stepList, todoStep);
  if (inputBoxLocationRecordResult.isErr()) {
    return err(new Error(inputBoxLocationRecordResult.error));
  }
  const savedFifoInputs = todoStep.pendingFifoInputs;
  const { getsToRead, reusedFifoInputs, fifoFields, freshFifoFields, allFifoSaved } =
    partitionStepInputs(inputBoxLocationRecordResult.value, savedFifoInputs);

  const iterationByStepIndex = execution.iterationByStepIndex ?? {};
  const checkpointPosition = allFifoSaved
    ? {
        status: 'pending' as const,
        nextStepIndex: todoStep.index,
        pendingFifoInputs: reusedFifoInputs,
      }
    : { status: 'pending' as const, nextStepIndex: todoStep.index };

  const checkpointBox = buildCheckpointBox({
    runId,
    workflow: workflow.name,
    workspace,
    target: checkpoint,
    position: checkpointPosition,
    iterationByStepIndex,
  });

  const afterGets: BoxTransactionBatch['afterGets'] =
    freshFifoFields.length > 0
      ? (got) => {
          const mergedFifoInputs: Record<string, unknown> = {};
          for (const field of fifoFields) {
            mergedFifoInputs[field] = Object.hasOwn(reusedFifoInputs, field)
              ? reusedFifoInputs[field]
              : got[field];
          }
          return [
            buildCheckpointBox({
              runId,
              workflow: workflow.name,
              workspace,
              target: checkpoint,
              position: {
                status: 'pending',
                nextStepIndex: todoStep.index,
                pendingFifoInputs: mergedFifoInputs,
              },
              iterationByStepIndex,
            }),
          ];
        }
      : undefined;

  const inputRecordResult = await syncData(
    boxStore,
    getsToRead,
    outputBoxRecord,
    workflow.name,
    workspace,
    checkpointBox,
    afterGets,
  );
  if (inputRecordResult.isErr()) {
    return err(new Error(inputRecordResult.error));
  }
  const inputRecord = { ...reusedFifoInputs, ...inputRecordResult.value };

  return ok({
    doneStep: null,
    todoStep: {
      index: todoStep.index,
      inputRecord: inputRecord,
    },
  });
};
