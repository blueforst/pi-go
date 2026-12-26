import { setImmediate } from 'node:timers/promises';
import { WORKSPACE_GIT_PAGE_SIZE as PAGE } from '@pi-go/protocol';
import type { Change } from './git-status.js';

export const GIT_INDEX_BUDGET = 24 * 1024 * 1024;

export function pageOffset(offset = 0, total = Infinity, limit: number = PAGE) {
  return Math.max(0, Math.floor(Math.min(Number(offset) || 0, total - 1) / limit) * limit);
}

export function pathQuery(query?: string) {
  if (query === undefined) return '';
  if (typeof query !== 'string' || query.length > 512) throw new Error('改动筛选内容过长');
  const value = query.trim().toLowerCase();
  return process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
}

export function matchesPath(change: Change, query: string) {
  return !query || change.path.toLowerCase().includes(query) || !!change.originalPath?.toLowerCase().includes(query);
}

// Each page is independent of the rest of Git's output. Retaining sliced
// strings instead would keep the full stdout chunks alive in V8.
export class GitPageIndex<T> {
  private pages: Buffer[] = [];
  private current: T[] = [];
  private lastSearch?: { query: string; positions: Promise<Uint32Array> };
  private count = 0;
  bytes = 0;

  constructor(
    private readonly matches: (row: T, query: string) => boolean,
    private readonly limit: number,
    private readonly budget: number
  ) {}

  add(row: T) {
    if (this.bytes > this.budget) return;
    this.current.push(row);
    this.count++;
    if (this.current.length === this.limit) this.flush();
  }

  private flush() {
    if (!this.current.length) return;
    const json = JSON.stringify(this.current);
    const length = Buffer.byteLength(json);
    // Include space for one optional search result, even before its first use.
    this.bytes += length + this.current.length * Uint32Array.BYTES_PER_ELEMENT;
    this.current = [];
    if (this.bytes > this.budget) {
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
    return this.bytes <= this.budget;
  }

  private read(page: number): T[] {
    return JSON.parse(this.pages[page]!.toString());
  }

  private async search(query: string) {
    const positions = new Uint32Array(this.count);
    let found = 0;
    let started = performance.now();
    for (let p = 0; p < this.pages.length; p++) {
      const items = this.read(p);
      for (let i = 0; i < items.length; i++) {
        if (this.matches(items[i]!, query)) positions[found++] = p * this.limit + i;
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
      const offset = pageOffset(requested, this.count, this.limit);
      return { offset, total: this.count, items: this.count ? this.read(offset / this.limit) : [] };
    }
    if (this.lastSearch?.query !== query) this.lastSearch = { query, positions: this.search(query) };
    const positions = await this.lastSearch.positions;
    const offset = pageOffset(requested, positions.length, this.limit);
    let current = -1;
    let rows: T[] = [];
    const items: T[] = [];
    for (const pos of positions.subarray(offset, offset + this.limit)) {
      const page = Math.floor(pos / this.limit);
      if (current !== page) {
        rows = this.read(page);
        current = page;
      }
      items.push(rows[pos % this.limit]!);
    }
    return { offset, total: positions.length, items };
  }
}
