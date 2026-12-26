/**
 * Appends complete lines to one log destination: a file that rotates into
 * segments, or a descriptor someone else owns.
 *
 * ## The destination
 *
 * Lines go through `pino.destination()` — pino as a **destination, not a
 * logger**. Nothing here constructs a `pino()` logger or calls `logger.info()`:
 * the envelope (OBSERVABILITY.md, "Envelope") is normative and the events are
 * already fully-formed typed objects, so a logger would only inject `level`,
 * `time`, `pid`, `hostname` and a `msg` wrapper to be neutralised again. What
 * the destination is taken for is the writing:
 *
 * - **one open file descriptor per segment**, held for as long as that segment
 *   is the live one, and one `write` syscall per event;
 * - **partial-write and `EAGAIN`/`EBUSY` retry handling**, which is precisely
 *   what keeps a half-written line out of the file;
 * - **`sync: true | false` as one flag**, which is exactly the shape
 *   `logs.async` (`workspace/logs.ts`) needs.
 *
 * The descriptor is opened by `segment-sequence.ts` with `openSync` rather than left
 * to SonicBoom's own path handling, for two reasons: an open failure is then a
 * synchronous throw this module can turn into its own diagnostic, and `fd` is
 * set the instant the destination exists, so `flushSync()` is valid
 * immediately — SonicBoom's asynchronous `open` would leave it throwing "sonic
 * boom is not ready yet" for the first turns of a run, which is exactly when a
 * fast-failing run needs its lines.
 *
 * It is opened **lazily, on the first line that file receives**: a run with no
 * failures leaves no `<run-id>.error.ndjson` behind, rather than an empty one.
 *
 * ## Rotation
 *
 * Three properties are load-bearing for the readers (`segment-sequence.ts` states
 * the naming rules):
 *
 * - **A segment ends at a line boundary.** The bound is checked *between*
 *   lines, so a segment may exceed `maxBytes` by the length of its last line and
 *   never splits one. A reader treats an unterminated line in a sealed segment
 *   as damage and drops it, so a mid-line split would silently lose an event.
 * - **The successor is created only once the predecessor is complete on disk.**
 *   That is what lets a reader conclude "segment N+1 exists, so segment N is
 *   final" — see `@rawbox/cli`'s `readNewSegmentBytes`.
 * - **The oldest segment is deleted, never the live one.**
 *
 * ### Why sealing differs between the two modes
 *
 * In synchronous mode a segment is always complete on disk: every line went
 * through `fs.writeSync`, so the writer stops using the descriptor and opens the
 * next one.
 *
 * In buffered mode it is not, and the obvious seal is **wrong**. `flushSync()`
 * declines to touch a chunk that is already in flight (`sonic-boom`'s own
 * guard) and writes the *later* buffered chunks synchronously past it, so the
 * in-flight bytes land after them: the sealed segment ends up with its lines
 * out of order. A burst of lines keeps a write in flight for the whole burst,
 * which is precisely when a segment fills.
 *
 * So a buffered seal is **asynchronous**: `end()` drains whatever is buffered to
 * the segment's own descriptor, in SonicBoom's order, and closes it. Lines
 * emitted meanwhile are held and written to the successor once the predecessor
 * has closed — which is also the moment the successor file is first created.
 * `flush()` and `close()` wait for a seal in progress, and the producer awaits
 * both at the end of every run (`sink.ts`), so nothing is left pending. The one
 * gap is `run.end`'s synchronous flush landing *during* a seal: the held lines
 * are not yet durable at that instant, and the ordered `flush()` immediately
 * after it is what makes them so. That is a narrower version of the durability
 * window `logs.async` already trades away.
 *
 * ### The `log.rotate` marker and its re-entrancy
 *
 * `onRotate`, when supplied, is called once per roll with enough to build
 * `event-types.ts`'s `log.rotate` event. The caller (`producer.ts`'s
 * `logRotate`) emits it through the normal producer, which is what reaches every
 * sink, not only this file, and emits `run.plan` again straight after it. What is
 * written during that call is the segment's **header**.
 *
 * It is called from inside {@link LineWriter.open}, the instant the new
 * segment's descriptor exists and old segments are retired — before a byte of
 * real content is in it. The producer fans the event out to every sink, this
 * writer's among them, so the call comes back into {@link LineWriter.write}. By
 * then the stream is assigned, so the header is written whole; the line that
 * caused the roll follows once the call returns. That is what makes `log.rotate`
 * the segment's first line, with no microtask and no deferral.
 *
 * It cannot recurse: header lines are not counted in `liveBytes`, so each finds a
 * segment that still counts as empty, which never rotates, and the roll being
 * reported is forgotten *before* the call. Leaving them out of the bound is also
 * what stops a plan near or above `maxBytes` from rolling on every event, which
 * would delete the run's history to make room for copies of the plan. The price is
 * that a segment may exceed `maxBytes` by its header as well as by its last line.
 */

import fsSync from 'node:fs';
import path from 'node:path';

import pino from 'pino';

import { getErrorMessage } from '../utils/error.js';
import type { ResolvedLogRotate } from '../workspace/logs.js';
import { SegmentSequence } from './segment-sequence.js';

/**
 * What `pino.destination()` hands back — a SonicBoom, used purely as a line
 * writer. Named through `ReturnType` rather than imported from `sonic-boom`,
 * which is pino's dependency and not this package's to reach into.
 */
type NdjsonDestination = ReturnType<typeof pino.destination>;

/**
 * `minLength` for an asynchronous destination: bytes buffered before a write is
 * issued.
 *
 * `sync: false` on its own does **not** buffer — SonicBoom issues one
 * `fs.write` per `write()` whenever `minLength` is `0`, so the syscall count
 * would be unchanged and only the blocking would go away. `logs.async`
 * promises a throughput trade (`workspace/logs.ts`), and this is the field that
 * actually makes it one. 4096 is one filesystem block, and must stay below
 * SonicBoom's 16 KiB `maxWrite` or the destination refuses to construct.
 */
const ASYNC_MIN_LENGTH = 4096;

/** `minLength` for a synchronous destination: never buffer, write every line. */
const SYNC_MIN_LENGTH = 0;

/** What {@link LineWriterOptions.onRotate} is called with, once per roll. */
export interface SegmentRotationInfo {
  /** The segment that was just sealed. */
  readonly sealedSegment: number;
  /** The segment now live — about to receive the marker as its first line. */
  readonly liveSegment: number;
  /**
   * The segment unlinked to honour `maxFiles`, when the unlink succeeded.
   * `undefined` when the roll retired nothing, or when the one retirement
   * attempted failed — that failure is already reported on `console.error`
   * by the writer, so this field simply stays honest rather than claiming a
   * removal that did not happen.
   */
  readonly deletedSegment: number | undefined;
  readonly maxBytes: number;
  readonly maxFiles: number;
}

/** Where one {@link LineWriter} sends its bytes. */
export type WriterTarget =
  | {
      readonly kind: 'file';
      /** Segment 0's path — the name the run registry's `log_path` records. */
      readonly filePath: string;
      readonly rotate: ResolvedLogRotate;
    }
  | { readonly kind: 'descriptor'; readonly fd: number; readonly label: string };

export interface LineWriterOptions {
  /**
   * `true` writes each line with `fs.writeSync` before returning; `false`
   * buffers and writes asynchronously — `logs.async`'s trade.
   */
  readonly sync: boolean;
  /**
   * Called once per roll — see this module's "The `log.rotate` marker" section.
   * Absent for a target that stays silent about its own rolls (the error log).
   */
  readonly onRotate?: ((info: SegmentRotationInfo) => void) | undefined;
}

/** A file target and its rotation state. */
interface RotatingFile {
  readonly kind: 'file';
  readonly label: string;
  readonly segments: SegmentSequence;
  readonly bounds: ResolvedLogRotate;
  /** The sealed segment {@link LineWriterOptions.onRotate} has not been told of. */
  unreportedSeal: number | undefined;
}

/** Where the bytes go. A descriptor never rotates: no size to bound, no successor. */
type Output = RotatingFile | Extract<WriterTarget, { kind: 'descriptor' }>;

/** A buffered segment on its way to being complete on disk. */
interface Seal {
  /** Lines that arrived since, in order, awaiting the next segment. */
  readonly heldLineList: string[];
  /** Resolves once the held lines have been written on. */
  readonly settled: Promise<void>;
}

/**
 * One destination's worth of writing, with every failure mode already absorbed.
 *
 * Every method is best-effort and none throws: a broken log destination has no
 * business failing a run.
 */
export class LineWriter {
  /** False once this destination has been disabled or closed. */
  private usable: boolean;
  /** Open only while the live segment is being written; assigned by {@link open}. */
  private stream: NdjsonDestination | undefined;
  /**
   * Bytes this writer has committed to the live segment, buffered or not — what
   * will end up in the file, minus the header. Seeded from its real size when it is
   * opened, so a recovered segment already over the bound rotates on the first line.
   */
  private liveBytes = 0;
  /** True only during `onRotate`, whose lines are the new segment's header. */
  private writingHeader = false;
  private readonly output: Output;
  /** Set only while a buffered seal is in flight. */
  private seal: Seal | undefined;

  constructor(
    target: WriterTarget,
    private readonly options: LineWriterOptions,
  ) {
    if (target.kind === 'descriptor') {
      this.usable = true;
      this.output = target;
      return;
    }
    this.usable = ensureDirectory(target.filePath);
    this.output = {
      kind: 'file',
      label: target.filePath,
      segments: new SegmentSequence(target.filePath, target.rotate.maxFiles),
      bounds: target.rotate,
      unreportedSeal: undefined,
    };
  }

  isUsable(): boolean {
    return this.usable;
  }

  /** Appends one complete line (trailing `\n` included). */
  write(line: string): void {
    if (this.seal !== undefined) {
      this.seal.heldLineList.push(line);
      return;
    }
    const stream = this.open();
    if (stream === undefined) {
      return;
    }
    if (this.mustRollBefore(line)) {
      this.roll(stream, line);
      return;
    }
    this.append(stream, line);
  }

  /** Makes everything written so far durable, synchronously. */
  flushSync(): void {
    try {
      this.stream?.flushSync();
    } catch (error) {
      this.disable(error);
    }
  }

  /**
   * Drains a buffered destination, waiting for the write to land. Ordered,
   * unlike {@link flushSync}: it lets an in-flight write finish rather than
   * writing past it. Immediate for a synchronous destination.
   */
  async flush(): Promise<void> {
    await this.settleSeal();
    const stream = this.stream;
    if (stream === undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      try {
        stream.flush((error) => {
          if (error) {
            this.disable(error);
          }
          resolve();
        });
      } catch (error) {
        this.disable(error);
        resolve();
      }
    });
  }

  /** Flushes and releases the descriptor. */
  async close(): Promise<void> {
    // Before anything else: a seal in progress still owns lines this run
    // emitted, and settling it is what puts them in the next segment.
    await this.settleSeal();
    const stream = this.stream;
    this.usable = false;
    this.stream = undefined;
    if (stream === undefined) {
      return;
    }
    try {
      stream.flushSync();
    } catch {
      // Already reported by whatever failed first, and there is nothing left
      // to disable — this writer is closing.
    }
    // A descriptor this module did not open is not this module's to close:
    // fd 1 stays open for whatever the process prints after the run.
    if (this.output.kind === 'file') {
      endQuietly(stream);
    }
  }

  private disable(error: unknown): void {
    if (!this.usable) {
      return;
    }
    this.usable = false;
    this.stream = undefined;
    console.error(
      `[rawbox] failed to write "${this.output.label}", further writes disabled: ${getErrorMessage(error)}`,
    );
  }

  private append(stream: NdjsonDestination, line: string): void {
    try {
      stream.write(line);
      if (!this.writingHeader) {
        this.liveBytes += Buffer.byteLength(line);
      }
    } catch (error) {
      this.disable(error);
    }
  }

  // -- Opening -------------------------------------------------------------

  /** The live segment's stream, opened on demand, or `undefined` once disabled. */
  private open(): NdjsonDestination | undefined {
    if (!this.usable || this.stream !== undefined) {
      return this.stream;
    }
    try {
      this.stream = this.openStream();
      if (this.output.kind === 'file') {
        // After the file exists, never before — see `SegmentSequence.retireOldest`.
        this.reportRoll(this.output, this.output.segments.retireOldest());
      }
    } catch (error) {
      this.disable(error);
    }
    return this.stream;
  }

  private openStream(): NdjsonDestination {
    const { sync } = this.options;
    const stream = pino.destination({
      dest: this.openDescriptor(),
      sync,
      minLength: sync ? SYNC_MIN_LENGTH : ASYNC_MIN_LENGTH,
    });
    // SonicBoom reports write failures as an `error` event, not a throw, and
    // an EventEmitter with no `error` listener throws the error at the
    // process instead — so this listener is what makes "a broken log
    // disables that file" true rather than "a broken log kills the run".
    // (`pino.destination` installs one of its own ahead of this that
    // swallows EPIPE by neutering the stream, which is what lets
    // `--output ndjson | head -2` end without a diagnostic.)
    stream.on('error', (error) => this.disable(error));
    return stream;
  }

  private openDescriptor(): number {
    if (this.output.kind === 'descriptor') {
      return this.output.fd;
    }
    const { fd, bytes } = this.output.segments.openLive();
    this.liveBytes = bytes;
    return fd;
  }

  // -- Rolling -------------------------------------------------------------

  /**
   * An empty segment never rolls, and that is the policy for an oversized line:
   * one longer than `maxBytes` is written **whole** into a segment of its own
   * instead of being split across two or dropped. Splitting would leave both
   * halves unparseable; dropping would lose the one event — a giant step
   * `output` — most likely to explain what the run did.
   */
  private mustRollBefore(line: string): boolean {
    return (
      this.output.kind === 'file' &&
      this.liveBytes > 0 &&
      this.liveBytes + Buffer.byteLength(line) > this.output.bounds.maxBytes
    );
  }

  /**
   * Seals the live segment and writes `line` to the next one — see this module's
   * "Why sealing differs between the two modes" section.
   */
  private roll(stream: NdjsonDestination, line: string): void {
    this.stream = undefined;
    if (this.options.sync) {
      try {
        stream.flushSync();
      } catch (error) {
        this.disable(error);
      }
      endQuietly(stream);
      this.writeToNextSegment(line);
      return;
    }

    const heldLineList: string[] = [];
    this.seal = {
      heldLineList,
      settled: this.drainAndClose(stream).then(() => {
        this.seal = undefined;
        this.writeToNextSegment(line);
        // One of these may fill the new segment too; the rest are then held by
        // that seal, still in order.
        for (const heldLine of heldLineList) {
          this.write(heldLine);
        }
      }),
    };
  }

  /**
   * Writes the line that caused a roll to the segment opened for it, whatever
   * its length: that segment holds nothing but its header.
   */
  private writeToNextSegment(line: string): void {
    if (this.output.kind === 'file') {
      this.output.unreportedSeal = this.output.segments.advance();
      this.liveBytes = 0;
    }
    const stream = this.open();
    if (stream !== undefined) {
      this.append(stream, line);
    }
  }

  /**
   * Resolves once every byte given to `stream` is in its file and the descriptor
   * is closed — the point at which the segment is genuinely final.
   */
  private drainAndClose(stream: NdjsonDestination): Promise<void> {
    return new Promise((resolve) => {
      stream.once('close', () => resolve());
      // Already reported by the listener {@link openStream} attached. A seal
      // that can never finish must not hang the run's shutdown.
      stream.once('error', () => resolve());
      try {
        stream.end();
      } catch (error) {
        this.disable(error);
        resolve();
      }
    });
  }

  /** Tells `onRotate` about the roll the segment just opened completes, if any. */
  private reportRoll(file: RotatingFile, retiredList: readonly number[]): void {
    const sealedSegment = file.unreportedSeal;
    if (sealedSegment === undefined) {
      return;
    }
    // Before the call, which re-enters this writer.
    file.unreportedSeal = undefined;
    this.writingHeader = true;
    this.options.onRotate?.({
      sealedSegment,
      liveSegment: file.segments.live,
      deletedSegment: retiredList[0],
      maxBytes: file.bounds.maxBytes,
      maxFiles: file.bounds.maxFiles,
    });
    this.writingHeader = false;
  }

  /** Waits out a seal in progress, including one its own held lines start. */
  private async settleSeal(): Promise<void> {
    while (this.seal !== undefined) {
      await this.seal.settled;
    }
  }
}

/** Releases a descriptor whose bytes are already on disk, or past saving. */
function endQuietly(stream: NdjsonDestination): void {
  try {
    stream.end();
  } catch {
    // Best-effort: this only releases the fd.
  }
}

/**
 * Creates a file's parent directory, reporting whether the file is writable at
 * all.
 *
 * Done once at construction rather than lazily per write so that a run whose log
 * directory does not exist yet — the common case, since `.rawbox/logs/` is
 * machine-owned — still records the bootstrap errors it emits before anything
 * else has had a reason to create it.
 */
function ensureDirectory(filePath: string): boolean {
  try {
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    return true;
  } catch (error) {
    console.error(
      `[rawbox] cannot create the log directory for "${filePath}", logging there is disabled: ${getErrorMessage(error)}`,
    );
    return false;
  }
}
