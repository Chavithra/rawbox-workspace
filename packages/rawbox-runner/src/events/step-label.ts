import type { RunEventStep } from './event-types.js';

/** A step's display name in every sink: the authored `label:`, or `step-<index>`. */
export function stepLabel(step: Pick<RunEventStep, 'index' | 'label'>): string {
  return step.label ?? `step-${step.index}`;
}
