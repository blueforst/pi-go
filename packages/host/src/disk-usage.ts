import fs from 'node:fs';
import path from 'node:path';
import type { DiskUsageCategory } from '@pi-go/protocol';
import { scanFiles } from './file-scan.js';
import { desktopRuntimeRoot, directoryKey } from './host-paths.js';
import { resolveMagicContextDbPath } from './magic-context.js';

interface StoragePaths {
  sessions: string;
  agent: string;
  config: string;
  desktop?: string;
}

const DIRECTORY_BATCH = 12;

function noteFailure(category: DiskUsageCategory, error: unknown) {
  // Missing optional roots and files removed mid-scan are normal.
  if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') category.incomplete = true;
}

/** Count logical file sizes at every depth, without following links within
 * a category or queuing one async I/O operation per file in node_modules. */
async function measure(
  category: DiskUsageCategory, root: string, roots: Set<string>, signal: AbortSignal
) {
  const dirs = [root];
  while (dirs.length) {
    signal.throwIfAborted();
    const pending = dirs.splice(-DIRECTORY_BATCH);
    const groups = await Promise.all(pending.map(async dir => {
      try {
        return await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (error) {
        noteFailure(category, error);
        return [];
      }
    }));
    function* files() {
      for (const [i, entries] of groups.entries()) {
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const file = path.join(pending[i]!, entry.name);
          if (entry.isDirectory() && !roots.has(file)) dirs.push(file);
          else if (entry.isFile()) yield file;
        }
      }
    }
    await scanFiles(files(), (_, stat) => {
      category.bytes += stat.size;
      category.fileCount++;
    }, signal, (_, error) => noteFailure(category, error));
  }
}

export async function measureStorage(paths: StoragePaths, signal: AbortSignal): Promise<DiskUsageCategory[]> {
  signal.throwIfAborted();
  const categories: DiskUsageCategory[] = [];
  const roots = new Map<string, DiskUsageCategory>();
  const seen = new Set<string>();
  function add(key: string, label: string, dir: string, optional = false) {
    const category: DiskUsageCategory = { key, label, path: path.resolve(dir), bytes: 0, fileCount: 0 };
    try {
      if (optional && !fs.lstatSync(category.path).isDirectory()) return;
      const resolved = fs.realpathSync.native(category.path);
      const identity = directoryKey(resolved);
      if (!seen.has(identity)) {
        seen.add(identity);
        roots.set(resolved, category);
      }
    } catch (error) {
      noteFailure(category, error);
      if (optional && !category.incomplete) return;
    }
    categories.push(category);
  }
  add('sessions', '会话记录', paths.sessions);
  add('pi-agent', 'Pi 配置与扩展', paths.agent);
  add('magic-context', 'Magic Context 记忆与索引', path.dirname(resolveMagicContextDbPath()));
  add('pigo-config', 'Pi-Go 宿主机配置', paths.config);
  add('desktop-runtime', '桌面端 Host、Pi 与依赖', paths.desktop ?? desktopRuntimeRoot(), true);

  const exclude = new Set(roots.keys());
  for (const [dir, category] of roots) await measure(category, dir, exclude, signal);
  signal.throwIfAborted();
  return categories;
}
