import fs from 'node:fs';
import { ImageBlocks } from './jsonl-images.js';

interface LinePreview<T> {
  push(chunk: Buffer): void;
  finish(part?: Buffer): T | undefined;
  readonly projectedBytes?: number;
}

const PIPE_BLOCK_BYTES = 16 * 1024;
const MIB = 1024 * 1024;

export class PiEventTooLargeError extends Error {
  constructor(max: number) {
    super(`PI_EVENT_TOO_LARGE: Pi 单条输出超过 ${max / MIB} MiB，已停止该会话进程。请核对会话历史并减少输出后重试`);
  }
}

/**
 * Strict byte-0x0A JSONL line splitter (Magic Context guardrail §4.4).
 * Never uses Node readline, which wrongly splits on Unicode U+2028/U+2029 inside JSON strings.
 */
export class LineSplitter0x0A<T = never> {
  private fragments: Buffer[] = [];
  private preview?: LinePreview<T>;
  private skipping = false;
  private rawBytes = 0;
  private carry?: Buffer;
  private used = 0;

  constructor(private readonly createPreview?: () => LinePreview<T>, private readonly objectLimit?: number) {}

  // Extensions sometimes print progress without a newline. Live Pi frames
  // are JSON objects. Never resync in the middle of a diagnostic, even when
  // a log contains a JSON-looking suffix. Raw JSONL readers keep all lines.
  private piece(part: Buffer): Buffer | undefined {
    if (!this.objectLimit || this.rawBytes || this.used) return part;
    if (this.skipping) return;
    let i = 0;
    while (part[i] === 0x20 || part[i] === 0x09 || part[i] === 0x0d) i++;
    if (i === part.length) return;
    if (part[i] !== 0x7b) {
      this.skipping = true;
      return;
    }
    return i ? part.subarray(i) : part;
  }

  push(chunk: Buffer): (T | string)[] {
    const lines: (T | string)[] = [];
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      const part = this.piece(chunk.subarray(start, end));
      if (part) {
        const split = this.rawBytes || this.used || (this.objectLimit && part.length > this.objectLimit);
        const line = split ? this.finish(part) : decodeLine(part);
        if (line) lines.push(line);
      }
      this.skipping = false;
      start = end + 1;
    }
    if (start < chunk.length) {
      const tail = this.piece(chunk.subarray(start));
      if (tail) this.append(tail);
    }
    return lines;
  }

  private addBlock(block: Buffer): void {
    this.rawBytes += block.length;
    if (this.createPreview) (this.preview ??= this.createPreview()).push(block);
    if (!this.objectLimit || this.rawBytes <= this.objectLimit) this.fragments.push(block);
    else {
      // Only the compact image projection can still fit. Do not retain
      // the original base64 or ever return a partial fallback string.
      this.fragments.length = 0;
      if ((this.preview?.projectedBytes ?? this.rawBytes) > this.objectLimit) throw new PiEventTooLargeError(this.objectLimit);
    }
  }

  private append(chunk: Buffer): void {
    if (!this.objectLimit) return this.addBlock(Buffer.from(chunk));
    // Bound allocation overhead even for a pipe delivering one byte at a time.
    let offset = 0;
    while (offset < chunk.length) {
      const block = this.carry ??= Buffer.allocUnsafe(PIPE_BLOCK_BYTES);
      const n = chunk.copy(block, this.used, offset, offset + block.length - this.used);
      offset += n;
      this.used += n;
      if (this.used === block.length) {
        this.carry = undefined;
        this.used = 0;
        this.addBlock(block);
      }
    }
  }

  private finish(part?: Buffer): string | T {
    if (this.objectLimit) {
      if (part) this.append(part);
      part = this.carry?.subarray(0, this.used);
      this.used = 0;
      // A trailing CR can arrive separately from LF on Windows. It is
      // part of the delimiter, including for an object exactly at the cap.
      if (part?.at(-1) === 0x0d) part = part.subarray(0, -1);
      if ((this.preview?.projectedBytes ?? this.rawBytes) + (part?.length ?? 0) > this.objectLimit) {
        throw new PiEventTooLargeError(this.objectLimit);
      }
    }
    const preview = this.preview?.finish(part);
    this.preview = undefined;
    const bytes = this.rawBytes + (part?.length ?? 0);
    this.rawBytes = 0;
    if (preview !== undefined) {
      this.fragments = [];
      return preview;
    }
    if (this.objectLimit && bytes > this.objectLimit) throw new PiEventTooLargeError(this.objectLimit);
    if (part) this.fragments.push(part);
    const line = decodeLine(this.fragments.length === 1 ? this.fragments[0]! : Buffer.concat(this.fragments));
    this.fragments = [];
    return line;
  }

  flush(): (string | T)[] {
    this.skipping = false;
    if (!this.rawBytes && !this.used) return [];
    const line = this.finish();
    return line ? [line] : [];
  }
}

// A pipe cannot be re-read. Share its original buffers with the preview
// until the event is verified or only the image projection can still fit.
export function liveEventSplitter() {
  const configured = Number(process.env.PI_GO_MAX_EVENT_MB);
  const limit = Number.isInteger(configured) && configured >= 1 && configured <= 256 ? configured : 64;
  return new LineSplitter0x0A<Record<string, unknown>>(() => {
    const blocks = new ImageBlocks();
    const parts: Buffer[] = [];
    let projectedBytes = 0;
    return {
      get projectedBytes() { return projectedBytes; },
      push(chunk) {
        const before = parts.length;
        blocks.push(parts, chunk, false);
        if (parts.length !== before) projectedBytes += parts.at(-1)!.length;
      },
      finish(part) {
        if (!blocks.changed) return;
        if (part) parts.push(part);
        const event = parseEntry(decodeLine(Buffer.concat(parts)));
        return event && blocks.restoreEvent(event) ? event : undefined;
      }
    };
  }, limit * MIB);
}

function decodeLine(bytes: Buffer): string {
  const n = bytes.length;
  return bytes.toString('utf8', 0, n && bytes[n - 1] === 0x0d ? n - 1 : n);
}

// Byte offsets refer to the original file, even for CRLF, multibyte UTF-8 and
// non-JSON lines. Decode only after assembling the complete 0x0A-delimited line.
export function* jsonlLines(
  file: string, start = 0, end = Infinity, { blockSize = 128 * 1024, skipImages = false } = {}
) {
  if (end <= start) return;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(blockSize, end - start));
    let offset = start;
    let parts: Buffer[] = [];
    let images: ImageBlocks | undefined;
    function finish(part: Buffer, stop: number) {
      let line = decodeLine(parts.length ? Buffer.concat([...parts, part]) : part);
      if (parts.length) parts = [];
      const blocks = images;
      images = undefined;
      if (blocks?.changed) {
        const projected = parseEntry(line);
        if (blocks.restoreLengths(projected)) return { offset, line, projected };
        // An unfamiliar shape, duplicate key or split escape. Re-read only
        // this record using its original byte offsets in the same open file.
        const raw = Buffer.allocUnsafe(stop - offset);
        for (let pos = 0; pos < raw.length;) {
          const n = fs.readSync(fd, raw, pos, raw.length - pos, offset + pos);
          if (!n) throw new Error('Session changed during read');
          pos += n;
        }
        line = decodeLine(raw);
      }
      return { offset, line, projected: undefined };
    }
    let pos = start;
    let carried = 0;
    while (pos < end) {
      const n = fs.readSync(fd, buf, carried, Math.min(buf.length - carried, end - pos), pos);
      if (!n) break;
      const base = pos - carried;
      const chunk = buf.subarray(0, carried + n);
      carried = 0;
      let i = 0;
      for (let j = chunk.indexOf(0x0a); j !== -1; j = chunk.indexOf(0x0a, i)) {
        const record = finish(chunk.subarray(i, j), base + j);
        if (record.line) yield record;
        i = j + 1;
        offset = base + i;
      }
      if (i && i < chunk.length) {
        // The unfinished line still fits. Reuse this buffer across the
        // boundary instead of allocating and concatenating two fragments.
        carried = chunk.length - i;
        buf.copyWithin(0, i, chunk.length);
      } else if (!i) {
        const tail = chunk.subarray(i);
        if (skipImages) (images ??= new ImageBlocks()).push(parts, tail);
        else parts.push(Buffer.from(tail));
      }
      pos += n;
    }
    if (parts.length || carried) {
      const record = finish(buf.subarray(0, carried), pos);
      if (record.line) yield record;
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function splitJsonlBuffer0x0A(buf: Buffer): string[] {
  const splitter = new LineSplitter0x0A();
  return [...splitter.push(buf), ...splitter.flush()];
}

export interface ParsedSessionEntry {
  type?: string;
  id?: string;
  parentId?: string;
  cwd?: string;
  name?: string;
  timestamp?: string;
  isSubagent?: boolean;
  role?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  message?: {
    role?: string;
    content?: unknown;
    usage?: unknown;
    provider?: string;
    model?: string;
  };
  [key: string]: unknown;
}

// A malformed line still occupies a physical cursor position. Skip its
// contents in previews and pages, but keep the invalid count for safe edits.
export function parseEntry(line: string): ParsedSessionEntry | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
