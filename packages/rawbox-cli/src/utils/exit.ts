import * as p from '@clack/prompts';

/**
 * What a command hands back to `cli.ts`, the one place that ends the process.
 * 0 lets the process end on its own once the event loop drains.
 */
export type ExitCode = number;

/** Thrown from a prompt group's `onCancel`, so the command can stop where the user did. */
export class PromptCancelled extends Error {
  public constructor() {
    super('Prompt cancelled');
    this.name = 'PromptCancelled';
  }
}

/** Cancels the active prompt with the standard message and throws {@link PromptCancelled}. */
export function onPromptCancel(): never {
  p.cancel('Operation cancelled.');
  throw new PromptCancelled();
}

/** The prompt group's answers, or `undefined` when its `onCancel` threw {@link PromptCancelled}. */
export async function unlessCancelled<T>(prompt: Promise<T>): Promise<T | undefined> {
  try {
    return await prompt;
  } catch (error) {
    if (error instanceof PromptCancelled) {
      return undefined;
    }
    throw error;
  }
}
