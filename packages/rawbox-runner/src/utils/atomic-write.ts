import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

function tempPathFor(filePath: string): string {
  const suffix = `${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.${suffix}.tmp`);
}

/**
 * Replaces `filePath` with `content` so that a reader — or a crash at any
 * point — sees either the old file or the new one, never a truncated mix.
 */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tempPath = tempPathFor(filePath);
  try {
    const handle = await fs.open(tempPath, 'w');
    try {
      await handle.writeFile(content, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

/** Synchronous {@link writeFileAtomic}, for exit paths that cannot await. */
export function writeFileAtomicSync(filePath: string, content: string): void {
  const tempPath = tempPathFor(filePath);
  try {
    const fd = fsSync.openSync(tempPath, 'w');
    try {
      fsSync.writeFileSync(fd, content, 'utf-8');
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
    fsSync.renameSync(tempPath, filePath);
  } catch (error) {
    fsSync.rmSync(tempPath, { force: true });
    throw error;
  }
}
