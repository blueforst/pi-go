import { type Dirent, promises as fs } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import type { WorkspaceListOptions } from '@pi-go/protocol';
import { ListingSnapshots } from './listing-snapshots.js';
import { PageIndex, pageOffset } from './page-index.js';

type Entry = { name: string; kind: 'd' | 'l' | 'f' };
type View = 'workspace' | 'picker';
type Snapshot = { root: string; stamp: string; rows: PageIndex<Entry> };
type Rows = { entries: Dirent[] } | { index: PageIndex<Entry>; snapshotId: string };
const BLOCK = 120;
const MAX_BYTES = 12 * 1024 * 1024;

function matches(entry: { name: string }, query: string) {
  return entry.name.toLowerCase().includes(query);
}

function byName(a: Dirent, b: Dirent) {
  return a.name.localeCompare(b.name);
}

function describe(item: Dirent): Entry {
  return { name: item.name, kind: item.isDirectory() ? 'd' : item.isSymbolicLink() ? 'l' : 'f' };
}

async function scan(real: string, view: View) {
  const entries = await fs.readdir(real, { withFileTypes: true });
  if (entries.length > 4096) await setImmediate();
  const directories: Dirent[] = [];
  const files: Dirent[] = [];
  for (const item of entries) {
    if (view === 'picker') {
      if (item.isDirectory() && !item.name.startsWith('.')) directories.push(item);
      continue;
    }
    if (item.name === '.git') continue;
    if (item.isDirectory()) directories.push(item);
    else if (item.isFile() || item.isSymbolicLink()) files.push(item);
  }
  return directories.sort(byName).concat(files.sort(byName));
}

/** Keep only names and file kinds. Always stat the visible page and resolve
 * links again, even when the directory's modification time is unchanged. */
export class WorkspaceDirectoryCache {
  private readonly snapshots: ListingSnapshots<Snapshot>;
  private readonly pending = new Map<string, Promise<Rows>>();

  constructor(private readonly budget = MAX_BYTES, ttlMs = 45_000) {
    this.snapshots = new ListingSnapshots(budget, ttlMs);
  }

  clear() {
    this.pending.clear();
    this.snapshots.clear();
  }

  async load(workspace: string, real: string, view: View, snapshotId?: string): Promise<Rows> {
    const root = JSON.stringify([workspace, real, view]);
    const st = await fs.lstat(real, { bigint: true });
    if (!st.isDirectory()) throw new Error('目录已变化，请刷新后重试');
    const stamp = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join('/');
    const cached = this.snapshots.get(root, snapshotId);
    if (cached) {
      if (cached.index.stamp === stamp) return { index: cached.index.rows, snapshotId: cached.id };
      this.snapshots.remove(cached.id);
    }
    const key = JSON.stringify([root, stamp]);
    const active = this.pending.get(key);
    if (active) return active;
    const build: Promise<Rows> = this.build(real, view, index => {
      if (this.pending.get(key) !== build) return '';
      return this.snapshots.retain({ root, stamp, rows: index }, index.bytes);
    });
    this.pending.set(key, build);
    try {
      return await build;
    } finally {
      if (this.pending.get(key) === build) this.pending.delete(key);
    }
  }

  private async build(real: string, view: View, retain: (index: PageIndex<Entry>) => string): Promise<Rows> {
    const entries = await scan(real, view);
    if (entries.length <= (view === 'picker' ? 60 : BLOCK)) return { entries };
    if (entries.length > 4096) await setImmediate();
    const index = new PageIndex<Entry>(matches, BLOCK, this.budget, {
      encode: rows => rows.map(row => row.kind + row.name).join('\0'),
      decode: page => page.split('\0').map(s => ({ kind: s[0] as Entry['kind'], name: s.slice(1) }))
    });
    let started = performance.now();
    for (let i = 0; i < entries.length; i++) {
      index.add(describe(entries[i]!));
      if (index.bytes > this.budget) return { entries };
      if (i % BLOCK === 0 && performance.now() - started >= 4) {
        await setImmediate();
        started = performance.now();
      }
    }
    const snapshotId = index.finish() && retain(index);
    return snapshotId ? { index, snapshotId } : { entries };
  }
}

export async function directoryPage(
  workspace: string, real: string, options: WorkspaceListOptions, cache?: WorkspaceDirectoryCache, view: View = 'workspace'
) {
  const input = options.query ?? '';
  if (typeof input !== 'string' || input.length > 512) throw new Error('文件筛选内容过长');
  const query = input.trim().toLowerCase();
  const limit = options.limit === undefined ? undefined : Math.max(1, Math.min(300, Math.trunc(options.limit) || 1));
  const rows = limit && cache ? await cache.load(workspace, real, view, options.snapshotId) : { entries: await scan(real, view) };
  if ('index' in rows) {
    return { ...await rows.index.page(query, options.offset ?? 0, limit), snapshotId: rows.snapshotId };
  }
  const entries = query ? rows.entries.filter(entry => matches(entry, query)) : rows.entries;
  const size = limit ?? Math.max(entries.length, 1);
  const offset = pageOffset(options.offset, size, entries.length);
  return { items: entries.slice(offset, offset + size).map(describe), total: entries.length, offset, snapshotId: undefined };
}
