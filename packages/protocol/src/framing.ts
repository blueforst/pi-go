import { concatBytes } from './encoding.js';

/**
 * Binary WebSocket frame format (saves 33% over Base64, max 256KB per chunk for CF Workers 1MB safety):
 * Header (24 bytes):
 *  [0..3]   MAGIC = 0x50 0x47 0x30 0x31 ("PG01")
 *  [4]      version = 1
 *  [5]      frameType (1 = E2EE_DATA, 2 = E2EE_CHUNK)
 *  [6..7]   reserved = 0
 *  [8..15]  seq (uint64 big-endian, strictly monotonic per direction)
 *  [16..19] msgId (uint32 big-endian, correlates chunks of one logical payload)
 *  [20..21] chunkIndex (uint16 big-endian, 0-based)
 *  [22..23] chunkTotal (uint16 big-endian, >= 1)
 *  [24..]   ciphertext (AES-256-GCM ciphertext + 16-byte tag)
 */
export const FRAME_MAGIC = new Uint8Array([0x50, 0x47, 0x30, 0x31]);
export const FRAME_VERSION = 1;
export const FRAME_HEADER_BYTES = 24;
/** Maximum plaintext bytes per encrypted chunk (240KB -> ~240KB+40B wire frame, strictly under 256KB) */
export const MAX_CHUNK_PLAINTEXT_BYTES = 240 * 1024;
export const MAX_WIRE_FRAME_BYTES = 256 * 1024;

export const FrameType = {
  E2EE_DATA: 1,
  E2EE_CHUNK: 2
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export interface WireFrameHeader {
  version: number;
  frameType: FrameTypeValue;
  seq: bigint;
  msgId: number;
  chunkIndex: number;
  chunkTotal: number;
}

export interface DecodedWireFrame {
  header: WireFrameHeader;
  ciphertext: Uint8Array;
}

export function encodeWireFrame(header: Omit<WireFrameHeader, 'version'>, ciphertext: Uint8Array): Uint8Array {
  const buf = new Uint8Array(FRAME_HEADER_BYTES + ciphertext.length);
  buf.set(FRAME_MAGIC, 0);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint8(4, FRAME_VERSION);
  view.setUint8(5, header.frameType);
  view.setUint16(6, 0, false);
  view.setBigUint64(8, header.seq, false);
  view.setUint32(16, header.msgId >>> 0, false);
  view.setUint16(20, header.chunkIndex, false);
  view.setUint16(22, header.chunkTotal, false);
  buf.set(ciphertext, FRAME_HEADER_BYTES);
  if (buf.byteLength > MAX_WIRE_FRAME_BYTES) {
    throw new Error(`Encoded wire frame (${buf.byteLength}B) exceeds 256KB ceiling`);
  }
  return buf;
}

export function decodeWireFrame(frame: Uint8Array): DecodedWireFrame {
  if (frame.byteLength < FRAME_HEADER_BYTES + 16) {
    throw new Error('Wire frame too short');
  }
  if (frame.byteLength > MAX_WIRE_FRAME_BYTES) {
    throw new Error('Wire frame exceeds 256KB limit');
  }
  for (let i = 0; i < 4; i++) {
    if (frame[i] !== FRAME_MAGIC[i]) {
      throw new Error('Invalid Pi-Go frame magic');
    }
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const version = view.getUint8(4);
  if (version !== FRAME_VERSION) {
    throw new Error(`Unsupported frame version: ${version}`);
  }
  const frameType = view.getUint8(5) as FrameTypeValue;
  const seq = view.getBigUint64(8, false);
  const msgId = view.getUint32(16, false);
  const chunkIndex = view.getUint16(20, false);
  const chunkTotal = view.getUint16(22, false);
  if (chunkTotal < 1 || chunkIndex >= chunkTotal) {
    throw new Error(`Invalid chunk header: ${chunkIndex}/${chunkTotal}`);
  }
  return {
    header: { version, frameType, seq, msgId, chunkIndex, chunkTotal },
    ciphertext: frame.subarray(FRAME_HEADER_BYTES)
  };
}

export function splitIntoChunks(payload: Uint8Array, maxChunkSize = MAX_CHUNK_PLAINTEXT_BYTES): Uint8Array[] {
  if (payload.byteLength <= maxChunkSize) {
    return [payload];
  }
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < payload.byteLength; offset += maxChunkSize) {
    chunks.push(payload.subarray(offset, Math.min(payload.byteLength, offset + maxChunkSize)));
  }
  return chunks;
}

interface PendingAssembly {
  total: number;
  received: number;
  parts: Array<Uint8Array | undefined>;
  lastProgressAt: number;
}

export class ChunkReassembler {
  private readonly pending = new Map<number, PendingAssembly>();
  private readonly ttlMs: number;

  constructor(ttlMs = 30_000) {
    this.ttlMs = ttlMs;
  }

  push(msgId: number, chunkIndex: number, chunkTotal: number, plaintext: Uint8Array): Uint8Array | null {
    if (chunkTotal === 1 && !this.pending.size) return plaintext;
    const now = Date.now();
    // Even a one-frame heartbeat should release an abandoned transfer.
    this.pruneExpired(now);
    if (chunkTotal === 1) return plaintext;
    let entry = this.pending.get(msgId);
    if (!entry) {
      entry = {
        total: chunkTotal,
        received: 0,
        parts: new Array<Uint8Array | undefined>(chunkTotal),
        lastProgressAt: now
      };
      this.pending.set(msgId, entry);
    }
    if (entry.total !== chunkTotal) {
      this.pending.delete(msgId);
      throw new Error(`Mismatched chunkTotal for msgId=${msgId}`);
    }
    if (!entry.parts[chunkIndex]) {
      entry.parts[chunkIndex] = plaintext;
      entry.received += 1;
      // A slow link can take longer than one timeout to deliver a page.
      // Only a new part extends the idle window.
      entry.lastProgressAt = now;
    }
    if (entry.received === entry.total) {
      this.pending.delete(msgId);
      return concatBytes(...(entry.parts as Uint8Array[]));
    }
    return null;
  }

  private pruneExpired(now: number): void {
    for (const [id, item] of this.pending) {
      if (now - item.lastProgressAt > this.ttlMs) {
        this.pending.delete(id);
      }
    }
  }
}
