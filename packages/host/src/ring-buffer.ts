export interface BufferedSessionEvent {
  seq: number;
  streamId?: string;
  timestamp: number;
  event: Record<string, unknown>;
}

export type ReplayResult =
  | { mode: 'delta'; events: BufferedSessionEvent[]; minSeq: number; maxSeq: number; streamId?: string }
  | { mode: 'snapshot'; minSeq: number; maxSeq: number; streamId?: string };

/**
 * Per-session Event Ring Buffer (default 2,000 events) for seamless reconnect
 * delta replay with automatic snapshot fallback when the reconnect gap overflows.
 */
export class EventRingBuffer {
  readonly capacity: number;
  readonly streamId?: string;
  private readonly items: BufferedSessionEvent[] = [];
  private seq: number;

  constructor(capacity = 2000, initialSeq = 0, streamId?: string) {
    this.capacity = Math.max(16, capacity);
    this.seq = Math.max(0, Math.floor(initialSeq));
    this.streamId = streamId;
  }

  get maxSeq(): number {
    return this.seq;
  }

  get minSeq(): number {
    return this.items.length > 0 ? this.items[0]!.seq : this.seq + 1;
  }

  push(event: Record<string, unknown>): BufferedSessionEvent {
    this.seq += 1;
    const entry: BufferedSessionEvent = {
      seq: this.seq,
      ...(this.streamId ? { streamId: this.streamId } : {}),
      timestamp: Date.now(),
      event
    };
    this.items.push(entry);
    if (this.items.length > this.capacity) {
      this.items.shift();
    }
    return entry;
  }

  replaySince(lastSeq: number): ReplayResult {
    if (lastSeq >= this.seq) {
      return {
        mode: 'delta',
        events: [],
        minSeq: this.minSeq,
        maxSeq: this.seq,
        ...(this.streamId ? { streamId: this.streamId } : {})
      };
    }
    if (this.items.length === 0) {
      return {
        mode: 'snapshot',
        minSeq: this.minSeq,
        maxSeq: this.seq,
        ...(this.streamId ? { streamId: this.streamId } : {})
      };
    }
    if (lastSeq < this.minSeq - 1) {
      return {
        mode: 'snapshot',
        minSeq: this.minSeq,
        maxSeq: this.seq,
        ...(this.streamId ? { streamId: this.streamId } : {})
      };
    }
    const events = this.items.filter((e) => e.seq > lastSeq);
    return {
      mode: 'delta',
      events,
      minSeq: this.minSeq,
      maxSeq: this.seq,
      ...(this.streamId ? { streamId: this.streamId } : {})
    };
  }
}
