import { isAscii } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { ParsedSessionEntry } from './jsonl-indexer.js';

/** Only compact readers may see this value. It cannot come from JSON.parse. */
export class ImageLength {
  constructor(readonly length: number) {}
}

const DATA = Buffer.from('"data":"');

function beginsData(parts: Buffer[], chunk: Buffer) {
  const end = chunk.lastIndexOf(34) + 1;
  if (end >= DATA.length) return chunk.subarray(end - DATA.length, end).equals(DATA);
  // The opening key can straddle two blocks.
  const prior = parts.at(-1);
  if (!end || !prior) return false;
  return Buffer.concat([prior.subarray(end - DATA.length), chunk.subarray(0, end)]).equals(DATA);
}

// Native byte searches avoid creating a JS string per chunk. Everything
// skipped must be exactly one UTF-16 unit per byte and legal inside a JSON
// string. Leave all escapes, quotes and control characters for JSON.parse.
function plainStringBytes(chunk: Buffer) {
  if (chunk.includes(34) || chunk.includes(92) || !isAscii(chunk)) return false;
  for (let c = 0; c < 32; c++) if (chunk.includes(c)) return false;
  return true;
}

/** Replace only whole blocks inside a possible inline image. Keep the two
 * boundary blocks intact so the original JSON structure can be verified. */
export class ImageBlocks {
  private candidate = false;
  private active?: string;
  private readonly skipped = new Map<string, number>();

  push(parts: Buffer[], chunk: Buffer) {
    if (this.candidate && plainStringBytes(chunk)) {
      // The leading Q also makes a split escape invalid. In that case the
      // reader falls back to parsing the original bytes without omissions.
      if (!this.active) {
        this.active = 'Q' + randomUUID();
        parts.push(Buffer.from(this.active));
      }
      this.skipped.set(this.active, (this.skipped.get(this.active) ?? 0) + chunk.length);
      return;
    }
    this.active = undefined;
    this.candidate = beginsData(parts, chunk);
    parts.push(Buffer.from(chunk));
  }

  get changed() {
    return this.skipped.size > 0;
  }

  /** A key named data in plugin metadata, tool arguments or any other
   * object must never be mistaken for an image. Reject the entire shortcut
   * unless every omitted range is in a supported message content part. */
  restoreLengths(entry: ParsedSessionEntry | undefined): boolean {
    const message = entry?.message;
    if (entry?.type !== 'message' || !message || !Array.isArray(message.content) ||
        !['user', 'assistant', 'toolResult'].includes(message.role ?? '')) return false;
    for (const part of message.content) {
      if (part?.type !== 'image') continue;
      for (const field of [part, part.source]) {
        if (typeof field?.data !== 'string') continue;
        for (const [marker, size] of this.skipped) {
          if (!field.data.includes(marker)) continue;
          field.data = new ImageLength(field.data.length - marker.length + size);
          this.skipped.delete(marker);
          break;
        }
      }
    }
    return !this.changed;
  }
}
