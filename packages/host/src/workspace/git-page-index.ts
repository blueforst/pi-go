import { setImmediate } from 'node:timers/promises';
import { WORKSPACE_GIT_PAGE_SIZE as PAGE } from '@pi-go/protocol';
import type { Change } from './git-status.js';

export const GIT_INDEX_BUDGET = 24 * 1024 * 1024;

export function pageOffset(offset = 0, total = Infinity) {
  return Math.max(0, Math.floor(Math.min(Number(offset) || 0, total - 1) / PAGE) * PAGE);
}

export function pathQuery(query?: string) {
  if (query === undefined) return '';
  if (typeof query !== 'string' || query.length > 512) throw new Error('改动筛选内容过长');
  const value = query.trim().toLowerCase();
  return process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
}

export function matchesPath(change: Change, query: string) {
  return !query || change.path.toLowerCase().includes(query) || change.originalPath?.toLowerCase().includes(query);
}

// Each page is independent of the rest of Git's output. Retaining sliced
// strings instead would keep the full porcelain chunks alive in V8.
export class GitPageIndex {
  private pages: Buffer[] = [];
  private current: Change[] = [];
  private lastSearch?: { query: string; positions: Promise<Uint32Array> };
  private count = 0;
  bytes = 0;

  add(change: Change) {
    if (this.bytes > GIT_INDEX_BUDGET) return;
    this.current.push(change);
    this.count++;
    if (this.current.length === PAGE) this.flush();
  }

  private flush() {
    if (!this.current.length) return;
    const json = JSON.stringify(this.current);
    const length = Buffer.byteLength(json);
    // Include space for one optional search result, even before its first use.
    this.bytes += length + this.current.length * Uint32Array.BYTES_PER_ELEMENT;
    this.current = [];
    if (this.bytes > GIT_INDEX_BUDGET) {
      this.pages = [];
      return;
    }
    // Buffer.from(string) can pin an entire shared Node slab for the life
    // of this snapshot. Give each retained page exactly its charged bytes.
    const data = Buffer.alloc(length);
    data.write(json);
    this.pages.push(data);
  }

  finish() {
    this.flush();
    return this.pages.length > 0;
  }

  private read(page: number): Change[] {
    return JSON.parse(this.pages[page]!.toString());
  }

  private async search(query: string) {
    const positions = new Uint32Array(this.count);
    let found = 0;
    let started = performance.now();
    for (let p = 0; p < this.pages.length; p++) {
      const changes = this.read(p);
      for (let i = 0; i < changes.length; i++) {
        if (matchesPath(changes[i]!, query)) positions[found++] = p * PAGE + i;
      }
      // Keep chat and heartbeat processing responsive during a large search.
      if (performance.now() - started >= 4) {
        await setImmediate();
        started = performance.now();
      }
    }
    return positions.subarray(0, found);
  }

  async page(query: string, requested: number) {
    if (!query) {
      const offset = pageOffset(requested, this.count);
      return { offset, matchedFiles: this.count, changes: this.read(offset / PAGE) };
    }
    if (this.lastSearch?.query !== query) this.lastSearch = { query, positions: this.search(query) };
    const positions = await this.lastSearch.positions;
    const offset = pageOffset(requested, positions.length);
    let current = -1;
    let rows: Change[] = [];
    const changes: Change[] = [];
    for (const pos of positions.subarray(offset, offset + PAGE)) {
      const page = Math.floor(pos / PAGE);
      if (current !== page) {
        rows = this.read(page);
        current = page;
      }
      changes.push(rows[pos % PAGE]!);
    }
    return { offset, matchedFiles: positions.length, changes };
  }
}
