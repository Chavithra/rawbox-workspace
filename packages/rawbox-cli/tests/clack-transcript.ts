import { stripVTControlCharacters } from 'node:util';

// ---------------------------------------------------------------------------
// A recording stand-in for `@clack/prompts`
//
// ESM namespaces make `p.outro` and `p.spinner` unspyable, so a test that
// cares about the order of *every* line a command prints mocks the module:
//
//   vi.mock('@clack/prompts', async () => (await import('./clack-transcript.js')).clackMock);
//
// Text is recorded with its ANSI colouring stripped.
// ---------------------------------------------------------------------------

export interface ClackCall {
  /** `error`, `warn`, `info`, `step`, `message`, `outro` or `spinner.<method>`. */
  readonly call: string;
  readonly text: string;
}

const callList: ClackCall[] = [];

function recorder(call: string): (text?: unknown) => void {
  return (text = '') => {
    callList.push({ call, text: stripVTControlCharacters(String(text)) });
  };
}

export const clackMock = {
  log: {
    error: recorder('error'),
    warn: recorder('warn'),
    info: recorder('info'),
    step: recorder('step'),
    message: recorder('message'),
  },
  outro: recorder('outro'),
  spinner: () => ({
    start: recorder('spinner.start'),
    stop: recorder('spinner.stop'),
    error: recorder('spinner.error'),
  }),
};

export function clearTranscript(): void {
  callList.length = 0;
}

/** Every call so far, in order. */
export function transcript(): readonly ClackCall[] {
  return [...callList];
}

/** The text of every call, one per line. */
export function reported(): string {
  return callList.map(({ text }) => text).join('\n');
}

/** The text of every call made through `call`, in order. */
export function linesOf(call: string): string[] {
  return callList.filter((entry) => entry.call === call).map(({ text }) => text);
}
