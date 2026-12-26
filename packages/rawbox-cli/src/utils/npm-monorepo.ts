import fs from 'node:fs/promises';
import path from 'node:path';

/** Whether `directory` is an npm workspaces root. No readable `package.json` means it is not. */
export async function isNpmMonorepo(directory: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf-8'));
    return Array.isArray(manifest.workspaces);
  } catch {
    return false;
  }
}
