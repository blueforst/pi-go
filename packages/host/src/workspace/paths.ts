import fs from 'node:fs';
import path from 'node:path';

export function containsPath(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// A worker may still be exiting after its cwd has been removed.
export function workerPath(cwd: string) {
  try { return fs.realpathSync.native(cwd); } catch { return path.resolve(cwd); }
}
