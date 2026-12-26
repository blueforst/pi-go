import { type Stats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readPiUsage, type UsageBreakdown } from '@pi-go/protocol';
import { fileBatches, regularFiles, statBatch } from '../file-scan.js';

// A large inline image can span many chunks. Do not load the session or
// retain any prompt, tool output or response text in the usage cache.
const MAX_RECORD_BYTES = 20 * 1024 * 1024;
const MAX_CACHED_FILES = 8192;
const MAX_CACHED_ROWS = 150_000;
const SMALL_FILE_BYTES = 128 * 1024;
const PARALLEL_READS = 8;

// Pi rewrites parentId when forking a conversation. The timestamp, role and
// entry ID identify a copied row without retaining message text.
export interface UsageRow {
  unique?: string;
  day?: number;
  hour: number;
  // An absent usage marks a user turn.
  usage?: UsageBreakdown;
  modelKey?: string;
}

// The ordinal avoids losing a day at a daylight saving transition.
export function localDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

interface Model {
  provider: string;
  model: string;
}

interface Cursor extends Model {
  identity: string;
  size: number;
  fingerprint: string;
}

export interface SessionRows {
  signature: string;
  rows: UsageRow[];
  invalidEntries: number;
  missingUsage: number;
  cursor?: Cursor;
  resumed?: boolean;
}

function signature(stat: Stats) {
  return [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size, stat.mode].join(':');
}

// Pi appends whole JSONL records. Check both ends of the indexed region
// and one interior sample before resuming. Keep no raw conversation bytes
// in this cache. Manual refreshes and periodic checks re-read resumed files.
async function fingerprint(input: FileHandle, size: number) {
  const width = 512;
  const data = Buffer.allocUnsafe(width);
  const digest = createHash('sha256');
  for (const offset of [0, Math.floor(size / 2), size - width]) {
    if ((await input.read(data, 0, width, offset)).bytesRead !== width) throw new Error('Session truncated');
    digest.update(data);
  }
  return digest.digest('base64');
}

function label(value: unknown, max = 160): string {
  if (typeof value !== 'string') return '';
  // V8 sliced strings can otherwise retain an entire input line.
  return Buffer.from(value.trim().slice(0, max)).toString('utf8');
}

function timestamp(value: unknown): number {
  const t = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(t) && t > 0 && t < 253402300800000 ? t : 0;
}

// Standard Pi entries place type, id, timestamp and role before content.
// A tool result has no usage. A user turn only needs these four fields. If
// the prefix has an unfamiliar shape, fall back to parsing the normal record.
function compactPrefix(first: Buffer, next: Buffer): Buffer | undefined {
  const prefix = first.length >= 2048 ? first.subarray(0, 2048) :
    Buffer.concat([first, next.subarray(0, 2048 - first.length)]);
  const end = prefix.indexOf(',"content":');
  if (end < 0) return;
  const stub = Buffer.from(prefix.toString('utf8', 0, end) + '}}');
  try {
    const entry = JSON.parse(stub.toString('utf8'));
    if (entry?.type !== 'message') return;
    if (entry.message?.role === 'toolResult' || (entry.message?.role === 'user' && timestamp(entry.timestamp))) return stub;
  } catch { /* Not the standard Pi layout. */ }
}

function parseRow(data: Buffer, session: SessionRows, last: Model) {
  if (!data.length) return;
  let entry: Record<string, unknown>;
  try {
    const text = data.toString('utf8').trim();
    if (!text) return;
    entry = JSON.parse(text);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error();
  } catch {
    session.invalidEntries++;
    return;
  }
  if (entry.type === 'model_change') {
    last.provider = label(entry.provider);
    last.model = label(entry.modelId);
    return;
  }
  const message = entry.message as Record<string, unknown> | undefined;
  if (entry.type !== 'message' || !message || (message.role !== 'user' && message.role !== 'assistant')) return;
  const time = timestamp(entry.timestamp) || timestamp(message.timestamp);
  const id = label(entry.id, 128);
  const date = new Date(time);
  const day = time ? localDay(date) : undefined;
  const hour = date.getHours();
  const unique = id && time ? time + (message.role === 'user' ? ':u:' : ':a:') + id : undefined;
  if (message.role === 'user') {
    session.rows.push({ day, hour, unique });
    return;
  }
  const usage = readPiUsage(message.usage);
  if (!usage) {
    session.missingUsage++;
    return;
  }
  const provider = label(message.provider) || last.provider || '未知供应商';
  const model = label(message.model) || last.model || '未知模型';
  session.rows.push({
    unique, day, hour, modelKey: JSON.stringify([provider, model]),
    usage: {
      provider, model, input: usage.input, output: usage.output,
      cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, totalTokens: usage.totalTokens,
      requests: 1, totalCost: usage.cost ?? 0, pricedRequests: usage.cost === undefined ? 0 : 1
    }
  });
}

/** Split only on byte 0x0A. Read a fixed-size snapshot, including an
 * unterminated last record, without chasing writes to an active session. */
async function readRows(file: string, stat: Stats, previous?: SessionRows): Promise<SessionRows> {
  const result: SessionRows = { signature: signature(stat), rows: [], invalidEntries: 0, missingUsage: 0 };
  const last = { provider: '', model: '' };
  const input = await open(file, 'r');
  try {
    const actual = await input.stat();
    if (!actual.isFile() || actual.ino !== stat.ino || actual.dev !== stat.dev || actual.size < stat.size) {
      throw new Error('Session replaced');
    }
    // Some filesystems report ctime as birthtime, including Windows under
    // Wine. Use the same device/file identity as the JSONL session index.
    const identity = actual.dev + ':' + actual.ino;
    const cursor = previous?.cursor;
    let start = 0;
    if (previous && cursor && cursor.identity === identity && cursor.size < stat.size &&
        cursor.fingerprint === await fingerprint(input, cursor.size)) {
      start = cursor.size;
      last.provider = cursor.provider;
      last.model = cursor.model;
      result.rows = previous.rows.slice();
      result.invalidEntries = previous.invalidEntries;
      result.missingUsage = previous.missingUsage;
      result.resumed = true;
    }
    const parts: Buffer[] = [];
    let size = 0;
    let stub: Buffer | undefined;
    let closed = false;
    function consume(chunk: Buffer, complete: boolean) {
      const oldSize = size;
      size += chunk.length;
      if (size >= 128 * 1024 && oldSize < 128 * 1024) {
        stub = compactPrefix(parts[0] ?? Buffer.alloc(0), chunk);
        if (stub) parts.length = 0;
      }
      if (stub) {
        for (let i = chunk.length - 1; i >= 0; i--) {
          if (chunk[i]! > 32) { closed = chunk[i] === 125; break; }
        }
        if (complete && closed) parseRow(stub, result, last);
        else if (complete) result.invalidEntries++;
      } else if (size <= MAX_RECORD_BYTES) {
        if (complete) parseRow(parts.length ? Buffer.concat([...parts, chunk], size) : chunk, result, last);
        else if (chunk.length) parts.push(Buffer.from(chunk));
      } else if (complete) {
        result.invalidEntries++;
      }
      if (complete) {
        size = 0;
        closed = false;
        stub = undefined;
        parts.length = 0;
      }
    }
    const buf = Buffer.allocUnsafe(Math.min(stat.size - start, 128 * 1024));
    for (let pos = start; pos < stat.size;) {
      const { bytesRead } = await input.read(buf, 0, Math.min(buf.length, stat.size - pos), pos);
      if (!bytesRead) throw new Error('Session truncated');
      const chunk = buf.subarray(0, bytesRead);
      let i = 0;
      for (let j = chunk.indexOf(10); j !== -1; j = chunk.indexOf(10, i)) {
        consume(chunk.subarray(i, j), true);
        i = j + 1;
      }
      if (i < bytesRead) consume(chunk.subarray(i), false);
      pos += bytesRead;
    }
    if (size) {
      // May be valid JSON already, or a partial write that Pi will finish.
      // Never resume past an unterminated record.
      consume(Buffer.alloc(0), true);
    } else if (stat.size >= 256 * 1024 && actual.ino && signature(actual) === result.signature) {
      const hash = await fingerprint(input, stat.size);
      if (signature(await input.stat()) === result.signature) {
        result.cursor = { identity, size: stat.size, fingerprint: hash, ...last };
      }
    }
    return result;
  } finally {
    await input.close();
  }
}

export class SessionUsageReader {
  private readonly files = new Map<string, SessionRows>();
  private rows = 0;
  private zone?: string;

  constructor(
    private readonly root: string,
    private readonly limits = { files: MAX_CACHED_FILES, rows: MAX_CACHED_ROWS }
  ) {}

  private drop(file: string) {
    const old = this.files.get(file);
    if (!old) return;
    this.rows -= old.rows.length;
    this.files.delete(file);
  }

  private async load(file: string, stat: Stats, allowResume: boolean) {
    const cached = this.files.get(file);
    if (cached?.signature === signature(stat) && (allowResume || !cached.resumed)) return cached;
    this.drop(file);
    return readRows(file, stat, allowResume ? cached : undefined);
  }

  private remember(file: string, next: SessionRows) {
    if (this.files.has(file)) return;
    // Scans walk every file in directory order. Evicting the oldest entry
    // here would evict the very next file on every subsequent scan. Keep
    // unchanged entries and refill slots freed by edits or deletion.
    if (this.files.size < this.limits.files && this.rows + next.rows.length <= this.limits.rows) {
      this.files.set(file, next);
      this.rows += next.rows.length;
    }
  }

  /** Include archived sessions and subagents. Ignore symlinks and directories
   * outside the same depth as ReadOnlySessionIndexer. */
  async scan(accept: (session: SessionRows) => Promise<void>, allowResume = false) {
    // Calendar fields are cached with each row, so discard them if the
    // Host changes time zone without restarting.
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (this.zone !== zone) {
      this.zone = zone;
      this.files.clear();
      this.rows = 0;
    }
    const live = new Set<string>();
    let unreadable = 0;
    const files = regularFiles(this.root, {
      maxDepth: 3, suffix: '.jsonl',
      onError: (_, err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable++;
      }
    });
    // Keep large JSONL records isolated. Small files can overlap their
    // open/read/close calls, but fork de-duplication and cache admission
    // must still follow directory order.
    const pending: { file: string; stat: Stats }[] = [];
    const flush = async () => {
      const results = await Promise.allSettled(pending.map(({ file, stat }) => this.load(file, stat, allowResume)));
      for (const [i, result] of results.entries()) {
        if (result.status === 'rejected') {
          unreadable++;
          continue;
        }
        this.remember(pending[i]!.file, result.value);
        await accept(result.value);
      }
      pending.length = 0;
    };
    for (const batch of fileBatches(files)) {
      const stats = await statBatch(batch);
      for (const [i, file] of batch.entries()) {
        live.add(file);
        const stat = stats[i]!;
        if (stat.status === 'rejected' || !stat.value.isFile()) {
          unreadable++;
          continue;
        }
        const large = stat.value.size > SMALL_FILE_BYTES;
        if (large && pending.length) await flush();
        pending.push({ file, stat: stat.value });
        if (large || pending.length === PARALLEL_READS) await flush();
      }
      if (pending.length) await flush();
    }
    for (const file of this.files.keys()) if (!live.has(file)) this.drop(file);
    return unreadable;
  }
}
