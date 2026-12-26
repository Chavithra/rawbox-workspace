import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCallerFilePath } from '../../src/core/entries-utils.js';

describe('getCallerFilePath', () => {
  const originalPrepare = Error.prepareStackTrace;

  afterEach(() => {
    vi.unstubAllGlobals();
    Error.prepareStackTrace = originalPrepare;
  });

  const callerOfCaller = () => getCallerFilePath(2);

  it('returns this file as the path of the calling frame', () => {
    expect(callerOfCaller()).toMatch(/entries-utils\.test\.ts$/);
  });

  it('returns a filesystem path, not a file:// URL', () => {
    expect(callerOfCaller().startsWith('file://')).toBe(false);
  });

  it('throws naming the depth when the stack is shallower than the depth', () => {
    expect(() => getCallerFilePath(10_000)).toThrow(
      'No caller found at stack depth 10000.',
    );
  });

  it('leaves the global prepareStackTrace as it found it after a normal call', () => {
    const sentinel = (_: Error, stack: NodeJS.CallSite[]) => stack;
    Error.prepareStackTrace = sentinel;
    callerOfCaller();
    expect(Error.prepareStackTrace).toBe(sentinel);
  });

  it('restores the global prepareStackTrace even when reading the stack throws', () => {
    const sentinel = (_: Error, stack: NodeJS.CallSite[]) => stack;
    Error.prepareStackTrace = sentinel;
    // Swapping the global Error for a class whose `stack` getter throws is the
    // only way to make the read itself fail; its static prepareStackTrace
    // forwards to the real Error so the swap-and-restore stays observable.
    const RealError = Error;
    class UnreadableStackError extends RealError {
      public constructor(message?: string) {
        super(message);
        Object.defineProperty(this, 'stack', {
          get: () => {
            throw new RealError('stack unavailable');
          },
        });
      }
    }
    Object.defineProperty(UnreadableStackError, 'prepareStackTrace', {
      configurable: true,
      get: () => RealError.prepareStackTrace,
      set: (value) => {
        RealError.prepareStackTrace = value;
      },
    });
    vi.stubGlobal('Error', UnreadableStackError);
    expect(() => getCallerFilePath()).toThrow('stack unavailable');
    vi.unstubAllGlobals();
    expect(Error.prepareStackTrace).toBe(sentinel);
  });

  it('restores an absent prepareStackTrace as absent', () => {
    Reflect.deleteProperty(Error, 'prepareStackTrace');
    callerOfCaller();
    expect(Object.hasOwn(Error, 'prepareStackTrace')).toBe(false);
    expect(Error.prepareStackTrace).toBeUndefined();
  });

  /** Replaces the global Error with one whose stack is the given call sites. */
  function stubStack(stack: unknown): void {
    const RealError = Error;
    class FixedStackError extends RealError {
      public constructor(message?: string) {
        super(message);
        Object.defineProperty(this, 'stack', { value: stack });
      }
    }
    vi.stubGlobal('Error', FixedStackError);
  }

  const site = (fileName: string | null) => ({ getFileName: () => fileName });

  it('converts a file:// URL frame into a filesystem path', () => {
    stubStack([site(null), site('file:///srv/plugin/registry.js')]);

    expect(getCallerFilePath(1)).toBe('/srv/plugin/registry.js');
  });

  it('returns a plain path frame untouched', () => {
    stubStack([site('/srv/plugin/registry.js')]);

    expect(getCallerFilePath(0)).toBe('/srv/plugin/registry.js');
  });

  it('does not treat a path merely ending in file:// as a URL', () => {
    stubStack([site('/srv/dir/file://')]);

    expect(getCallerFilePath(0)).toBe('/srv/dir/file://');
  });

  it('throws when the frame has no file name', () => {
    stubStack([site(null)]);

    expect(() => getCallerFilePath(0)).toThrow(
      'Caller was found but getFileName() returned null.',
    );
  });

  it('throws when the empty-string file name is all the frame has', () => {
    stubStack([site('')]);

    expect(() => getCallerFilePath(0)).toThrow(
      'Caller was found but getFileName() returned null.',
    );
  });

  it('throws naming the depth when the runtime gives no stack at all', () => {
    stubStack(undefined);

    expect(() => getCallerFilePath(1)).toThrow('No caller found at stack depth 1.');
  });
});
