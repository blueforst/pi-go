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
 * Per-session O(1) Circular Event Ring Buffer (default 4,000 events) for seamless
 * reconnect delta replay with automatic snapshot fallback when the gap overflows.
 */
export class EventRingBuffer {
  readonly capacity: number;
  readonly streamId?: string;
  private readonly ring: Array<BufferedSessionEvent | undefined>;
  private readonly byteSizes: Uint32Array;
  private bytes = 0;
  private head = 0;
  private size = 0;
  private seq: number;

  constructor(capacity = 4000, initialSeq = 0, streamId?: string, private readonly maxBytes = 8 * 1024 * 1024) {
    this.capacity = Math.max(16, capacity);
    this.ring = new Array<BufferedSessionEvent | undefined>(this.capacity);
    this.byteSizes = new Uint32Array(this.capacity);
    this.seq = Math.max(0, Math.floor(initialSeq));
    this.streamId = streamId;
  }

  get maxSeq(): number {
    return this.seq;
  }

  get minSeq(): number {
    return this.size > 0 ? this.ring[this.head]!.seq : this.seq + 1;
  }

  /** Release replay payloads while keeping the sequence monotonic. */
  clear(): void {
    this.ring.fill(undefined);
    this.head = 0;
    this.size = 0;
    this.bytes = 0;
  }

  push(event: Record<string, unknown>, bytes = Buffer.byteLength(JSON.stringify(event))): BufferedSessionEvent {
    this.seq += 1;
    const entry: BufferedSessionEvent = {
      seq: this.seq,
      ...(this.streamId ? { streamId: this.streamId } : {}),
      timestamp: Date.now(),
      event
    };
    // Count alone cannot bound a stream of large tool outputs. Always retain
    // a contiguous suffix, so a gap forces the normal snapshot fallback.
    while (this.size && (this.size === this.capacity || this.bytes + bytes > this.maxBytes)) {
      this.bytes -= this.byteSizes[this.head]!;
      this.ring[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.size--;
    }
    // Oversize events still reach live clients, without pinning them for replay.
    if (bytes <= this.maxBytes) {
      const tail = (this.head + this.size) % this.capacity;
      this.ring[tail] = entry;
      this.byteSizes[tail] = bytes;
      this.bytes += bytes;
      this.size++;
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
    if (this.size === 0) {
      return {
        mode: 'snapshot',
        minSeq: this.minSeq,
        maxSeq: this.seq,
        ...(this.streamId ? { streamId: this.streamId } : {})
      };
    }
    const min = this.minSeq;
    if (lastSeq < min - 1) {
      return {
        mode: 'snapshot',
        minSeq: min,
        maxSeq: this.seq,
        ...(this.streamId ? { streamId: this.streamId } : {})
      };
    }
    const startOffset = Math.max(0, lastSeq - min + 1);
    const events: BufferedSessionEvent[] = [];
    for (let i = startOffset; i < this.size; i++) {
      const item = this.ring[(this.head + i) % this.capacity];
      if (item && item.seq > lastSeq) {
        events.push(item);
      }
    }
    return {
      mode: 'delta',
      events,
      minSeq: min,
      maxSeq: this.seq,
      ...(this.streamId ? { streamId: this.streamId } : {})
    };
  }
}
