import { isAscii } from 'node:buffer';
import { randomUUID } from 'node:crypto';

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

  push(parts: Buffer[], chunk: Buffer, copy = true) {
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
    parts.push(copy ? Buffer.from(chunk) : chunk);
  }

  get changed() {
    return this.skipped.size > 0;
  }

  /** A key named data in plugin metadata, tool arguments or any other
   * object must never be mistaken for an image. Reject the entire shortcut
   * unless every omitted range is in a supported message content part. */
  restoreLengths(entry: Record<string, unknown> | undefined): boolean {
    if (entry?.type === 'message') this.message(entry.message);
    return !this.changed;
  }

  // Only recognize shapes that SessionPool.compactLiveEvent will compact.
  // RPC responses and extension requests must retain their original data.
  restoreEvent(event: Record<string, unknown>): boolean {
    switch (event.type) {
      case 'message_start':
      case 'message_end':
        this.message(event.message);
        break;
      case 'turn_end':
        this.message(event.message);
        if (Array.isArray(event.toolResults)) {
          for (const tool of event.toolResults) this.content(tool?.content);
        }
        break;
      case 'agent_end':
      case 'agent_settled':
        if (Array.isArray(event.messages)) {
          for (const message of event.messages) this.message(message);
        }
        break;
      case 'tool_execution_update':
      case 'tool_execution_end':
        for (const result of [event.partialResult, event.result]) {
          if (result && typeof result === 'object' && 'content' in result) this.content(result.content);
        }
        break;
    }
    return !this.changed;
  }

  private message(value: unknown) {
    if (!value || typeof value !== 'object' || !('role' in value) || !('content' in value)) return;
    if (value.role === 'user' || value.role === 'assistant' || value.role === 'toolResult') this.content(value.content);
  }

  private content(content: unknown) {
    if (!Array.isArray(content)) return;
    for (const part of content) {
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
  }
}
