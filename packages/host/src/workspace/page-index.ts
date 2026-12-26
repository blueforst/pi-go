import { setImmediate } from 'node:timers/promises';

export function pageOffset(offset = 0, limit: number, total = Infinity) {
  return Math.max(0, Math.floor(Math.min(Number(offset) || 0, total - 1) / limit) * limit);
}

export interface PageCodec<T> {
  encode(rows: T[]): string;
  decode(page: string): T[];
}

// Each page is independent of the rest of the listing. Retaining sliced
// strings instead would keep the full source strings alive in V8.
export class PageIndex<T> {
  private pages: Buffer[] = [];
  private current: T[] = [];
  private lastSearch?: { query: string; positions: Promise<Uint32Array> };
  private count = 0;
  bytes = 0;

  constructor(
    private readonly matches: (row: T, query: string) => boolean,
    private readonly limit: number,
    private readonly budget: number,
    private readonly codec: PageCodec<T> = { encode: JSON.stringify, decode: JSON.parse }
  ) {}

  add(row: T) {
    if (this.bytes > this.budget) return;
    this.current.push(row);
    this.count++;
    if (this.current.length === this.limit) this.flush();
  }

  private flush() {
    if (!this.current.length) return;
    const encoded = this.codec.encode(this.current);
    const length = Buffer.byteLength(encoded);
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
    data.write(encoded);
    this.pages.push(data);
  }

  finish() {
    this.flush();
    return this.bytes <= this.budget;
  }

  private read(page: number): T[] {
    return this.codec.decode(this.pages[page]!.toString());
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

  // Clients can change the requested page size while reusing the same packed blocks.
  async page(query: string, requested: number, limit = this.limit) {
    if (!query) {
      const offset = pageOffset(requested, limit, this.count);
      if (limit === this.limit) {
        return { offset, total: this.count, items: this.count ? this.read(offset / this.limit) : [] };
      }
      const items: T[] = [];
      const end = Math.min(this.count, offset + limit);
      for (let pos = offset; pos < end;) {
        const start = pos % this.limit;
        const size = Math.min(end - pos, this.limit - start);
        items.push(...this.read(Math.floor(pos / this.limit)).slice(start, start + size));
        pos += size;
      }
      return { offset, total: this.count, items };
    }
    if (this.lastSearch?.query !== query) this.lastSearch = { query, positions: this.search(query) };
    const positions = await this.lastSearch.positions;
    const offset = pageOffset(requested, limit, positions.length);
    let current = -1;
    let rows: T[] = [];
    const items: T[] = [];
    for (const pos of positions.subarray(offset, offset + limit)) {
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
