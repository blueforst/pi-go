import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function absoluteDir(value: string): string {
  return path.resolve(/^~(?:[\\/]|$)/.test(value) ? path.join(os.homedir(), value.slice(2)) : value);
}

export function desktopRuntimeRoot(): string {
  return path.join(os.homedir(), '.pi-go', 'runtime');
}

// Different names for a Windows directory can survive realpath, and even
// Windows can have case-sensitive directories. Compare existing directories
// by identity, never by blindly lowercasing the path.
export function directoryKey(resolved: string): string {
  try {
    const stat = fs.statSync(resolved, { bigint: true });
    if (stat.isDirectory() && stat.ino !== 0n) return 'dir:' + stat.dev + ':' + stat.ino;
    return 'path:' + fs.realpathSync.native(resolved);
  } catch {
    return 'path:' + resolved;
  }
}
