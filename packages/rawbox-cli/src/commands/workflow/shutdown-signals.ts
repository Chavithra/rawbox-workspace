import pc from 'picocolors';

/** 128 + signum, the shell convention for "terminated by signal N". */
const EXIT_CODE_BY_SIGNAL = { SIGINT: 130, SIGTERM: 143 } as const;

type ShutdownSignal = keyof typeof EXIT_CODE_BY_SIGNAL;

export interface ShutdownConclusion<T> {
  readonly value: T;
  /** What to exit with if the work reports it was interrupted: the received signal's code, else SIGTERM's. */
  readonly interruptedExitCode: number;
}

/**
 * Runs `work` with SIGTERM and SIGINT turned into an abort (OBSERVABILITY.md,
 * "Event kinds" and "Lifecycle and crash detection").
 *
 * A long-looping workflow is stopped exactly this way, so an operator stop must
 * leave an honest record. The first signal aborts: the runner then starts no new
 * step, writes `run.end` with `outcome: "interrupted"` as the final event, and
 * flushes and closes every sink. A second signal means the operator is done
 * waiting: exit at once, leaving the registry entry non-terminal — the same
 * truncated record a SIGKILL leaves, classified `crashed` at read time. Both
 * listeners are removed once `work` settles.
 *
 * ## Exiting and the buffered sink (`--log-async`)
 *
 * An exit drops what a buffered NDJSON sink has not landed yet, and `cli.ts`
 * exits as soon as a command returns a non-zero code. `run` returns one either
 * before any sink exists, or after `runWorkflowInstance`, whose own `finally`
 * flushes and closes every sink before it resolves. The force quit here is the
 * one `process.exit` outside `cli.ts`: the run is stuck, so there is no return
 * to wait for, and a truncated record is the documented meaning of the repeat
 * signal.
 */
export async function withShutdownSignals<T>(
  work: (signal: AbortSignal) => Promise<T>,
): Promise<ShutdownConclusion<T>> {
  const abortController = new AbortController();
  let received: ShutdownSignal | undefined;

  const onSignal = (signal: ShutdownSignal): void => {
    if (received !== undefined) {
      process.exit(EXIT_CODE_BY_SIGNAL[signal]);
    }
    received = signal;
    // On stderr, so no `--output` mode's stdout stream is polluted; dimmed like
    // the renderer's other incidental lines.
    process.stderr.write(
      pc.dim(`\nreceived ${signal} — writing run.end and flushing logs (repeat to force quit)\n`),
    );
    abortController.abort();
  };
  const onSigterm = (): void => onSignal('SIGTERM');
  const onSigint = (): void => onSignal('SIGINT');
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);

  try {
    const value = await work(abortController.signal);
    return { value, interruptedExitCode: EXIT_CODE_BY_SIGNAL[received ?? 'SIGTERM'] };
  } finally {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
  }
}
