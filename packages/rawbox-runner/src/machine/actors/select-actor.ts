
import { err, ok, type Result } from 'neverthrow';
import {
  CONTRACT_TYPE,
  type Contract,
  type ContractRegistryCache,
  type DefinitionLocation,
} from '@rawbox/plugin/core';
import { ReservedLabel } from '@rawbox/plugin/control-flow';

import type { DoneStep, MachineExecution, TodoStep } from '../machine-types.js';
import type { ResolvedStep } from '../../workflow/step-types.js';
import type { ResolvedWorkflow } from '../../workflow/workflow-types.js';
import { quotedLabel } from '../quoted-label.js';
import { summarizeLogicalError } from './run-actor.js';

/** The contract at `definitionLocation`; its `type` is one the runner executes. */
export async function loadContract(
  definitionLocation: DefinitionLocation,
  contractRegistryCache: ContractRegistryCache,
): Promise<Result<Contract, string>> {
  const registry = contractRegistryCache.getContractRegistry(
    definitionLocation.contractRegistryHash,
  );
  if (!registry) {
    return err(
      `Registry with hash "${definitionLocation.contractRegistryHash}" is not loaded in the cache.`,
    );
  }

  const contract = registry.contractRecord[definitionLocation.definitionPath];
  if (!contract) {
    return err(`Contract not found in registry: ${definitionLocation.definitionPath}`);
  }

  if (contract.type === CONTRACT_TYPE.OPERATION || contract.type === CONTRACT_TYPE.CONTROL_FLOW) {
    return ok(contract);
  }

  return err(`Unknown contract type: ${contract.type}`);
}

/**
 * The message a `__FAIL__` step gets when it named no reason.
 *
 * Shaped like `run-actor.ts`'s timeout sentence — index, plus the authored
 * label when there is one — because it lands in exactly the same places
 * (`run.end.error.message`, the terminal's failure line) and an operator
 * reading either one needs to know *which* step ended the run before anything
 * else. Naming the label as well is what makes the message actionable when the
 * reason is missing.
 */
function describeFailWithoutReason(
  stepIndex: number,
  label: string | undefined,
): string {
  return (
    `Step ${stepIndex}${quotedLabel(label)} ended the run as a failure ` +
    `(${ReservedLabel.FAIL} with no reason given).`
  );
}

/** Where the machine goes next: a step, or `null` to exit the run. */
type Selection = Result<Pick<TodoStep, 'index' | 'pendingFifoInputs'> | null, string>;

/** The run's first step: the one it was told to start at, else step 0. */
function selectFirstStep(execution: MachineExecution, stepList: readonly ResolvedStep[]): Selection {
  if (stepList.length === 0) {
    return err(`Array stepList shouldn't be empty.`);
  }
  const index = execution.todoStep?.index ?? 0;
  if (!stepList[index]) {
    return err(`Step at index ${index} not found in stepList`);
  }
  const pendingFifoInputs = execution.todoStep?.pendingFifoInputs;
  return ok({
    index,
    ...(pendingFifoInputs !== undefined ? { pendingFifoInputs } : {}),
  });
}

/** Follows the label a control-flow step returned. */
function selectByLabel(doneStep: DoneStep, stepList: readonly ResolvedStep[]): Selection {
  const stepLabel = stepList[doneStep.index]?.label;
  if (doneStep.kind === 'error') {
    return err(
      `Step ${doneStep.index}${quotedLabel(stepLabel)} (control-flow) returned an error, ` +
        `so there is no label to follow: ${summarizeLogicalError(doneStep.errorRecord)}`,
    );
  }

  const { label, reason } = doneStep.outputRecord;
  switch (label) {
    case ReservedLabel.START:
      return ok({ index: 0 });
    case ReservedLabel.END:
      return ok({ index: stepList.length - 1 });
    case ReservedLabel.EXIT:
      return ok(null);
    case ReservedLabel.FAIL:
      // The one place a *document* can end the run as a failure. Returning
      // `err` here is not an error in selection: it is the deliberate reuse
      // of the path a failed step actor already takes — `failureOf`
      // puts this message on `context.error`, `run-workflow.ts` turns that
      // into an error `run.end` and an `err` result, and the CLI exits 1.
      //
      // The step that returned the label has already reported its own
      // `step.end` with `outcome: "ok"` (it did what it was asked), and the
      // machine goes straight to `stopping`, so no further step starts and
      // none is fabricated. Nothing is lost by skipping `exiting`: a
      // control-flow step may not declare `outputs:`, and a step returning a
      // label produced no error record, so it has nothing to write.
      //
      // An empty `reason` counts as none: `failureOf` falls back to
      // `String(error)` for an empty message, which would report the run's
      // failure as the bare word "Error".
      return err(
        typeof reason === 'string' && reason !== ''
          ? reason
          : describeFailWithoutReason(doneStep.index, stepLabel),
      );
    default: {
      const index = stepList.findIndex((step) => step.label === label);
      return index === -1 ? err(`No step found with label: "${String(label)}"`) : ok({ index });
    }
  }
}

async function selectNextStep(
  doneStep: DoneStep,
  stepList: readonly ResolvedStep[],
  contractRegistryCache: ContractRegistryCache,
): Promise<Selection> {
  const finishedStep = stepList[doneStep.index];
  if (!finishedStep) {
    return err(`Step at index ${doneStep.index} not found in stepList`);
  }

  const contract = await loadContract(finishedStep.definitionLocation, contractRegistryCache);
  if (contract.isErr()) {
    return err(contract.error);
  }
  if (contract.value.type === CONTRACT_TYPE.CONTROL_FLOW) {
    return selectByLabel(doneStep, stepList);
  }

  const index = doneStep.index + 1;
  return ok(stepList[index] ? { index } : null);
}

export const selectFunc = async ({
  input: { contractRegistryCache, execution, workflow },
}: {
  input: {
    contractRegistryCache: ContractRegistryCache;
    execution: MachineExecution;
    workflow: ResolvedWorkflow;
  };
}): Promise<Result<{
  todoStep: MachineExecution['todoStep'];
}, Error>> => {
  const selection = execution.doneStep
    ? await selectNextStep(execution.doneStep, workflow.stepList, contractRegistryCache)
    : selectFirstStep(execution, workflow.stepList);

  return selection.map((todoStep) => ({ todoStep })).mapErr((message) => new Error(message));
};
