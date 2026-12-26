import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { WorkspaceFileEntry, WorkspaceFileListing, WorkspaceFileReadResult, WorkspaceListOptions } from '@pi-go/protocol';
import { containsPath } from './paths.js';
import { mapBatches } from './batches.js';

const MAX_READ_BYTES = 128 * 1024;

async function resolveEntry(workspaceRoot: string, subPath = '') {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, subPath);
  if (!containsPath(root, target) || path.isAbsolute(subPath)) throw new Error('Path escapes workspace root');
  const realRoot = await fs.realpath(root);
  const real = target === root ? realRoot : await fs.realpath(target);
  if (!containsPath(realRoot, real)) throw new Error('Path escapes workspace root');
  return { real, relativePath: path.relative(root, target).split(path.sep).join('/') };
}

export async function listWorkspaceFiles(
  workspaceRoot: string, subPath?: string, options: WorkspaceListOptions = {}
): Promise<WorkspaceFileListing> {
  const { real, relativePath } = await resolveEntry(workspaceRoot, subPath);
  const query = (options.query ?? '').trim().toLowerCase();
  const matching = (await fs.readdir(real, { withFileTypes: true }))
    .filter(d => d.name !== '.git' && (d.isFile() || d.isDirectory() || d.isSymbolicLink()) &&
      (!query || d.name.toLowerCase().includes(query)));
  matching.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  // Old clients request the whole directory. Avoid statting every file in
  // very large listings, even if the client has no pagination support.
  const limit = options.limit === undefined ? Math.max(matching.length, 1)
    : Math.max(1, Math.min(300, Math.trunc(options.limit) || 1));
  const last = Math.max(Math.floor((matching.length - 1) / limit), 0) * limit;
  const offset = Math.max(0, Math.min(last, Math.floor((options.offset || 0) / limit) * limit));
  const entries = await mapBatches(matching.slice(offset, offset + limit), 16, async d => {
    const child = relativePath ? relativePath + '/' + d.name : d.name;
    const entry: WorkspaceFileEntry = { name: d.name, relativePath: child, isDir: d.isDirectory() };
    if (!d.isSymbolicLink() && limit > 300) return entry;
    try {
      const childPath = d.isSymbolicLink() ? (await resolveEntry(workspaceRoot, child)).real : path.join(real, d.name);
      const st = await fs.lstat(childPath);
      if (!st.isFile() && !st.isDirectory()) return { ...entry, unavailable: true };
      entry.isDir = st.isDirectory();
      if (!entry.isDir) entry.size = st.size;
      entry.mtime = st.mtime.toISOString();
    } catch {
      // Show broken or external links by name only, without target metadata.
      entry.unavailable = true;
    }
    return entry;
  });
  return { path: path.resolve(workspaceRoot, relativePath), relativePath, entries, offset, totalEntries: matching.length };
}

export async function readWorkspaceFile(workspaceRoot: string, relativePath: string): Promise<WorkspaceFileReadResult> {
  const resolved = await resolveEntry(workspaceRoot, relativePath);
  const before = await fs.lstat(resolved.real);
  if (!before.isFile()) throw new Error('仅支持预览普通文件');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await fs.open(resolved.real, flags);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino ||
        (await resolveEntry(workspaceRoot, relativePath)).real !== resolved.real) {
      throw new Error('文件已变化，请刷新后重试');
    }
    const buffer = Buffer.allocUnsafe(Math.min(st.size, MAX_READ_BYTES));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const data = buffer.subarray(0, length);
    const binary = data.includes(0);
    const truncated = !binary && st.size > length;
    // Streaming decode leaves an incomplete final UTF-8 character out of a truncated preview.
    const content = binary ? '' : new TextDecoder('utf-8', { ignoreBOM: true }).decode(data, { stream: truncated });
    // Count line feeds without allocating one array entry per line. A
    // trailing newline leaves an empty row in the file viewer.
    let lineCount = content ? 1 : 0;
    if (content) {
      for (let i = 0; i < data.length; ++i) if (data[i] === 10) lineCount++;
    }
    return {
      relativePath: resolved.relativePath, content, binary, truncated, size: st.size,
      lineCount
    };
  } finally {
    await file.close();
  }
}
