import fs from 'node:fs';
import { ImageBlocks } from './jsonl-images.js';

interface LinePreview<T> {
  push(chunk: Buffer): void;
  finish(part?: Buffer): T | undefined;
}

/**
 * Strict byte-0x0A JSONL line splitter (Magic Context guardrail §4.4).
 * Never uses Node readline, which wrongly splits on Unicode U+2028/U+2029 inside JSON strings.
 */
export class LineSplitter0x0A<T = never> {
  private fragments: Buffer[] = [];
  private preview?: LinePreview<T>;

  constructor(private readonly createPreview?: () => LinePreview<T>) {}

  push(chunk: Buffer): (T | string)[] {
    const lines: (T | string)[] = [];
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
      const part = chunk.subarray(start, end);
      const line = this.fragments.length ? this.finish(part) : decodeLine(part);
      if (line) lines.push(line);
      start = end + 1;
    }
    // Never repeatedly concatenate an unfinished multi-MB line with every pipe chunk.
    if (start < chunk.length) {
      const fragment = Buffer.from(chunk.subarray(start));
      this.fragments.push(fragment);
      if (this.createPreview) (this.preview ??= this.createPreview()).push(fragment);
    }
    return lines;
  }

  private finish(part?: Buffer): string | T {
    const preview = this.preview?.finish(part);
    this.preview = undefined;
    if (preview !== undefined) {
      this.fragments = [];
      return preview;
    }
    if (part) this.fragments.push(part);
    const line = decodeLine(this.fragments.length === 1 ? this.fragments[0]! : Buffer.concat(this.fragments));
    this.fragments = [];
    return line;
  }

  flush(): (string | T)[] {
    if (!this.fragments.length) return [];
    const line = this.finish();
    return line ? [line] : [];
  }
}

// A pipe cannot be re-read. Share its original buffers with the preview
// until the event is verified, then release them before dispatching it.
export function liveEventSplitter() {
  return new LineSplitter0x0A<Record<string, unknown>>(() => {
    const blocks = new ImageBlocks();
    const parts: Buffer[] = [];
    return {
      push(chunk) { blocks.push(parts, chunk, false); },
      finish(part) {
        if (!blocks.changed) return;
        if (part) parts.push(part);
        const event = parseEntry(decodeLine(Buffer.concat(parts)));
        return event && blocks.restoreEvent(event) ? event : undefined;
      }
    };
  });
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
