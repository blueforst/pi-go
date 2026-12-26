import { randomUUID } from 'node:crypto';

interface Entry<T> {
  id: string;
  index: T;
  bytes: number;
  timer: NodeJS.Timeout;
  previous?: string;
}

/** A token can only reuse a listing of the same workspace. A request
 * without a token always gets a fresh scan, even before expiry. */
export class ListingSnapshots<T extends { root: string }> {
  private readonly entries = new Map<string, Entry<T>>();
  private bytes = 0;

  constructor(private readonly budget: number, private readonly ttlMs = 90_000) {}

  get(root: string, id?: string) {
    if (!id) return;
    const entry = this.entries.get(id);
    if (entry) return entry.index.root === root ? entry : undefined;
    // An open patch may outlive its original listing. Subsequent expansions
    // can reuse the replacement until the panel explicitly refreshes.
    for (const next of this.entries.values()) {
      if (next.previous === id && next.index.root === root) return next;
    }
  }

  remove(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.bytes;
    this.entries.delete(id);
  }

  clear() {
    for (const id of this.entries.keys()) this.remove(id);
  }

  retain(index: T, bytes: number, previous?: string) {
    if (bytes > this.budget) return '';
    for (const id of this.entries.keys()) {
      if (this.entries.size < 4 && this.bytes + bytes <= this.budget) break;
      this.remove(id);
    }
    const id = randomUUID();
    const timer = setTimeout(() => this.remove(id), this.ttlMs).unref();
    this.entries.set(id, { id, index, timer, bytes, previous });
    this.bytes += bytes;
    return id;
  }
}
