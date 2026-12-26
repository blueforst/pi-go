import type { CtxStatusResult } from '@pi-go/protocol';

interface StatusEntry {
  data: CtxStatusResult | null;
  loading: boolean;
  error: string | null;
  fetchedAt: number;
  signal: string;
  manual: boolean;
}

export function contextKey(hostId: string, workspaceId: string | null, sessionId: string | null) {
  return JSON.stringify([hostId, workspaceId, sessionId]);
}

// Status can contain large raw text and memory details. Keep a small recent
// history for switching between overview and details, scoped to the target.
export class ContextStatusCache {
  private entries = new Map<string, StatusEntry>();
  private listeners = new Set<() => void>();

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };

  get(key: string | null) {
    return key ? this.entries.get(key) : undefined;
  }

  private publish(key: string, entry: StatusEntry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > 16) this.entries.delete(this.entries.keys().next().value!);
    for (const notify of this.listeners) notify();
  }

  async load(key: string, signal: string, manual: boolean, read: () => Promise<CtxStatusResult>) {
    const previous = this.get(key);
    if (previous?.signal === signal) {
      if (previous.loading && (previous.manual || !manual)) return;
      if (!manual && Date.now() - previous.fetchedAt < 1500) return;
    }
    const pending = {
      data: previous?.data ?? null, loading: true, error: null, fetchedAt: 0, signal, manual
    };
    this.publish(key, pending);
    let data = pending.data;
    let error: string | null;
    try {
      data = await read();
      error = data.error ?? null;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    // A manual refresh, a newer turn or eviction supersedes this request.
    if (this.get(key) === pending) {
      this.publish(key, { ...pending, data, error, loading: false, fetchedAt: Date.now() });
    }
  }
}
