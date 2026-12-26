import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceRecord } from '@pi-go/protocol';
import { absoluteDir, directoryKey } from '../host-paths.js';

// Cache aliases for only one listing. Exact paths need no filesystem I/O.
export function workspaceLookup(workspaces: WorkspaceRecord[]) {
  const byPath = new Map<string, WorkspaceRecord | undefined>();
  const byIdentity = new Map<string, WorkspaceRecord>();
  const roots = new Set<string>();
  for (const ws of workspaces) {
    if (!ws.path) continue;
    const dir = absoluteDir(ws.path);
    if (!byPath.has(dir)) byPath.set(dir, ws);
    roots.add(path.parse(dir).root.toLowerCase());
  }
  return (cwd?: string) => {
    if (!cwd || !byPath.size) return undefined;
    const dir = path.resolve(cwd);
    if (byPath.has(dir)) return byPath.get(dir);
    // Avoid probing unrelated drives or network shares mentioned by old sessions.
    if (!roots.has(path.parse(dir).root.toLowerCase())) return undefined;
    if (!byIdentity.size) {
      for (const [registered, ws] of byPath) {
        if (!ws) continue;
        const key = directoryKey(registered);
        if (!byIdentity.has(key)) byIdentity.set(key, ws);
      }
    }
    const match = byIdentity.get(directoryKey(dir));
    byPath.set(dir, match);
    return match;
  };
}

export function containsPath(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// A worker may still be exiting after its cwd has been removed.
export function workerPath(cwd: string) {
  try { return fs.realpathSync.native(cwd); } catch { return path.resolve(cwd); }
}
