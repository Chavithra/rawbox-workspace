import { fileURLToPath } from 'node:url';

/**
 * Attempts to determine the file path of the caller that invoked this function.
 * @param depth How many frames to go up the stack (default is 2).
 * @returns The file path of the caller.
 * @throws If the caller or file name cannot be determined.
 */
export function getCallerFilePath(depth: number = 2): string {
  // Inline, not a helper: an extra frame here would shift every caller's depth.
  // The global hook is swapped only while the stack is read.
  const hadPrepareStackTrace = Object.hasOwn(Error, 'prepareStackTrace');
  const originalFunc = Error.prepareStackTrace;
  Error.prepareStackTrace = (_, stack) => stack;
  let stack: NodeJS.CallSite[] | undefined;
  try {
    // `stack` is typed string; with the hook above it is the CallSite array.
    stack = new Error().stack as unknown as NodeJS.CallSite[] | undefined;
  } finally {
    if (hadPrepareStackTrace) {
      Error.prepareStackTrace = originalFunc;
    } else {
      Reflect.deleteProperty(Error, 'prepareStackTrace');
    }
  }

  const caller = stack?.[depth];
  if (!caller) {
    throw new Error(`No caller found at stack depth ${depth}.`);
  }

  const fileName = caller.getFileName();
  if (!fileName) {
    throw new Error('Caller was found but getFileName() returned null.');
  }

  return fileName.startsWith('file://') ? fileURLToPath(fileName) : fileName;
}
