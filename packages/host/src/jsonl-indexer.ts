import { originalPrompt } from './session-references.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { ImageLength } from './jsonl-images.js';
import { jsonlLines, parseEntry, scanJsonl, type ParsedSessionEntry } from './jsonl-lines.js';
import { piSessionStorage } from './pi-directories.js';
import { workspaceLookup } from './workspace/paths.js';
import { ForegroundFileScans, scanFiles } from './file-scan.js';
import { SessionLookup, type SessionFileLookupResult } from './session-lookup.js';
import { extractLatestCtxStatusEntry } from './magic-context.js';
import path from 'node:path';
import {
  attachmentSummary, readPiUsage, type ClientRpcRequest, type SessionSummary,
  type SessionTreeResult, type SessionUsageSummary, type WorkspaceRecord
} from '@pi-go/protocol';

export type { ResolvedSessionFile, SessionFileLookupResult } from './session-lookup.js';

export { LineSplitter0x0A, splitJsonlBuffer0x0A, type ParsedSessionEntry } from './jsonl-lines.js';

// A V8 sliced string can otherwise pin the entire source tool dump in a cache.
function previewOf(text: string, limit: number): string {
  return text.length > limit ? Buffer.from(text.slice(0, limit)).toString('utf8') : text;
}

type PageOptions = Omit<Extract<ClientRpcRequest, { method: 'sessions.get' }>['params'], 'sessionId' | 'streamId' | 'lastSeq'>;

export type DeleteSessionFileResult =
  | { status: 'deleted'; filePath: string }
  | { status: 'not_found' }
  | { status: 'conflict'; paths: string[] }
  | { status: 'io_error'; filePath: string; error: string; retryable?: boolean; unreadablePaths?: string[] };

interface UserMessageLocator {
  entryId?: string;
  userIndexFromEnd?: number;
  expectedText?: string;
  expectedUserTurns?: number;
}

export interface MatchedUserEntry {
  entryId?: string;
  text: string;
  offset: number;
  entryIndex: number;
  userIndex: number;
  totalUserTurns: number;
  totalEntries: number;
}

export interface RewindSessionResult {
  rewound: boolean;
  inMemoryOnly: boolean;
  rewoundEntryId?: string;
  text: string;
  remainingEntries: number;
  remainingTurns: number;
}

export class SessionConflictError extends Error {
  readonly code = 'SESSION_ID_CONFLICT' as const;
  readonly sessionId: string;
  readonly files: string[];

  constructor(sessionId: string, files: string[]) {
    super(
      `会话 ID 冲突（SESSION_ID_CONFLICT）：发现 ${files.length} 份同 ID (${sessionId}) 的会话文件，已阻止写入并保留原文件`
    );
    this.name = 'SessionConflictError';
    this.sessionId = sessionId;
    this.files = files;
  }
}

export class SessionNotFoundError extends Error {
  readonly code = 'SESSION_NOT_FOUND' as const;
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`会话不存在（SESSION_NOT_FOUND）：${sessionId}`);
    this.name = 'SessionNotFoundError';
    this.sessionId = sessionId;
  }
}

export class SessionReadError extends Error {
  readonly code = 'SESSION_READ_ERROR' as const;
  readonly sessionId: string;
  readonly unreadablePaths: string[];
  readonly retryable = true as const;

  constructor(sessionId: string, unreadablePaths: string[], detail?: string) {
    super(
      `会话目录存在不可读文件（SESSION_READ_ERROR）：无法安全确认会话 ${sessionId} 的状态（${unreadablePaths.length} 个路径读取失败），已中止破坏性操作并保留原数据，请检查文件权限后重试${detail ? ` (${detail})` : ''}`
    );
    this.name = 'SessionReadError';
    this.sessionId = sessionId;
    this.unreadablePaths = unreadablePaths;
  }
}

function isWsCode(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0c || c === 0x0b || c === 0xa0 || c === 0xfeff;
}

/**
 * Extracts at most `limit` preview characters from message content without
 * joining, copying, or regex-scanning multi-megabyte tool dumps.
 */
function extractPreviewFromContent(content: unknown, limit: number, collapseWhitespace: boolean, user: boolean): string {
  if (limit <= 0) return '';
  // A suffix beyond the preview cannot affect it. Avoid parsing large pastes.
  const visible = (value: string) => {
    if (!user) return value;
    const prompt = originalPrompt(value);
    return prompt.slice(0, limit).includes('[') ? attachmentSummary(prompt) : prompt;
  };
  let out = '';
  let pendingSpace = false;

  const appendCollapsed = (str: string): boolean => {
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (isWsCode(code)) {
        if (out.length > 0) pendingSpace = true;
        continue;
      }
      if (pendingSpace) {
        out += ' ';
        pendingSpace = false;
        if (out.length >= limit) return true;
      }
      out += str[i]!;
      if (out.length >= limit) return true;
    }
    return false;
  };

  if (collapseWhitespace) {
    if (typeof content === 'string') {
      appendCollapsed(visible(content));
    } else if (Array.isArray(content)) {
      let sawText = false;
      for (const part of content) {
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          const text = (part as { text: string }).text;
          if (sawText && out.length > 0) pendingSpace = true;
          sawText = true;
          if (appendCollapsed(visible(text))) break;
        }
      }
    }
    return out ? Buffer.from(out).toString('utf8') : '';
  }

  // Non-collapsing preview: skip leading whitespace and stop once `limit` chars are collected.
  let started = false;
  const appendRaw = (str: string): boolean => {
    let i = 0;
    if (!started) {
      while (i < str.length && isWsCode(str.charCodeAt(i))) i++;
      if (i >= str.length) return false;
      started = true;
    }
    const need = limit - out.length;
    if (need <= 0) return true;
    out += str.slice(i, i + need);
    return out.length >= limit;
  };

  if (typeof content === 'string') {
    appendRaw(visible(content));
  } else if (Array.isArray(content)) {
    let firstPart = true;
    for (const part of content) {
      if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
        const text = (part as { text: string }).text;
        if (!firstPart && started && out.length < limit) {
          out += '\n';
          if (out.length >= limit) break;
        }
        firstPart = false;
        if (appendRaw(visible(text))) break;
      }
    }
  }
  const trimmed = out.length < limit ? out.trimEnd() : out;
  return trimmed ? Buffer.from(trimmed).toString('utf8') : '';
}

export interface SessionEntriesPage {
  entries: ParsedSessionEntry[];
  totalEntries: number;
  startEntryIndex: number;
  endEntryIndex: number;
  hasMore: boolean;
  hasNewer?: boolean;
  turnRanges?: Array<{ start: number; end: number; userEntryId?: string }>;
  totalTurns: number;
  totalCompactions: number;
  model?: string;
  thinkingLevel?: string;
}

interface CachedHeaderInfo {
  sig: string;
  headerId?: string;
  headerCwd?: string;
  isSubagent: boolean;
  listing?: SessionListing;
}

interface TurnOffset {
  id?: string;
  entry: number;
  offset: number;
}

interface SessionListing {
  totalEntries: number;
  id: string;
  cwd: string;
  title: string;
  model?: string;
  thinkingLevel?: string;
  preview: string;
  messageCount: number;
  isSubagent: boolean;
  updatedAt: string;
  sizeBytes: number;
}

interface CachedSummaryInfo extends SessionListing {
  inode: string;
  validEntries: number;
  totalCompactions: number;
  usage: SessionUsageSummary;
  latestStatus: ReturnType<typeof extractLatestCtxStatusEntry>;
  turnStarts?: TurnOffset[];
  boundary?: Buffer;
  sig: string;
}

function emptyUsage(): SessionUsageSummary {
  return {
    totalInput: 0, totalOutput: 0, cacheRead: 0, cacheWrite: 0,
    totalTokens: 0, totalCost: 0, latestInput: 0, turnCount: 0
  };
}

/** The paged history and full tree must agree about partial and cached turns. */
function countMessage(totals: SessionUsageSummary, message: NonNullable<ParsedSessionEntry['message']>) {
  if (message.role === 'user') totals.turnCount++;
  if (message.role !== 'assistant') return;
  const usage = readPiUsage(message.usage);
  if (!usage) return;
  totals.totalInput += usage.input;
  totals.totalOutput += usage.output;
  totals.cacheRead += usage.cacheRead;
  totals.cacheWrite += usage.cacheWrite;
  totals.totalTokens += usage.totalTokens;
  totals.totalCost += usage.cost ?? 0;
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  if (prompt > 0) totals.latestInput = prompt;
  return usage;
}

// Sidebar snapshots never retain offsets, boundary buffers or tool results.
function sessionListing(result: CachedSummaryInfo): SessionListing {
  const { id, cwd, totalEntries, title, preview, messageCount, model, thinkingLevel, isSubagent, updatedAt, sizeBytes } = result;
  return { id, cwd, totalEntries, title, preview, messageCount, model, thinkingLevel, isSubagent, updatedAt, sizeBytes };
}

interface RawTreeNode {
  id: string;
  parentId?: string;
  type: string;
  role?: string;
  preview: string;
  timestamp?: string;
  model?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: number;
  };
}

interface CachedTreeState {
  inode: string;
  sig: string;
  sizeBytes: number;
  boundary?: Buffer;
  sessionId: string;
  validEntries: number;
  totalNodes: number;
  tailNodes: RawTreeNode[];
  /** Stores only nodes with depth > 0 so linear chains consume zero map entries. */
  depthById: Map<string, number>;
  /** Tracks parentId -> child count (capped at 2) to detect forks and leaf status incrementally. */
  childrenMap: Map<string, number>;
  result: SessionTreeResult;
}

const MAX_HEADER_CACHE = 16_384;
const MAX_SUMMARY_CACHE = 2048;
const MAX_INDEXED_TURNS = 250_000;
const MAX_TREE_CACHE = 32;
const MAX_TREE_NODES = 400;
const MAX_TREE_PARENT_TRACK = 250_000;
// Shared across sessions, independently for child counts and branch depths.
const MAX_CACHED_TREE_LINKS = 250_000;
// Soft input budget for compact pages. A single user turn is indivisible,
// even if it exceeds this bound. Raw export and range-only reads are unaffected.
export const COMPACT_PAGE_INPUT_BYTES = 4 * 1024 * 1024;
export const COMPACT_TOOL_TEXT_LIMIT = 2400;
export const COMPACT_TOOL_ARG_STRING_LIMIT = 2400;
export const COMPACT_BINARY_DATA_LIMIT = 4096;
export const COMPACT_AGENT_END_TEXT_LIMIT = 4096;

function statSignature(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.mode}`;
}

interface PendingScan<T> {
  sig: string;
  signal?: AbortSignal;
  scan: Promise<T | undefined>;
}

interface PreviousPage {
  file: string;
  info: CachedSummaryInfo;
  page: SessionEntriesPage;
}

function readSynchronously<T>(scan: Generator<void, T>): T {
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

// Pi appends to JSONL. Only resume on the same file, after a complete
// newline, with unchanged bytes at both ends of the previously indexed range.
function readBoundary(file: string, size: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const n = Math.min(size, 512);
    const bytes = Buffer.alloc(n * 2);
    if (fs.readSync(fd, bytes, 0, n, 0) !== n ||
        fs.readSync(fd, bytes, n, n, size - n) !== n) throw new Error('Session changed during read');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function canExtend(file: string, prev: CachedSummaryInfo | CachedTreeState, inode: string, size: number) {
  if (prev.inode !== inode || prev.sizeBytes >= size || prev.boundary?.at(-1) !== 0x0a) return false;
  try {
    return prev.boundary.equals(readBoundary(file, prev.sizeBytes));
  } catch {
    return false;
  }
}

function setBounded<K, V>(map: Map<K, V>, key: K, val: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

export function compactToolArgValue(val: unknown, limit = COMPACT_TOOL_ARG_STRING_LIMIT, depth = 0): unknown {
  // Extension-provided structures can exceed the call stack. Only truncate
  // nested previews. The raw JSONL data remains accessible in full.
  if (depth >= 64 && val && typeof val === 'object') return '[omitted deeply nested tool data]';
  if (typeof val === 'string') {
    if (val.length > limit) {
      return `${previewOf(val, limit)}\n… (truncated ${val.length - limit} chars)`;
    }
    return val;
  }
  if (Array.isArray(val)) {
    let changed = false;
    const next = val.map((item) => {
      const c = compactToolArgValue(item, limit, depth + 1);
      if (c !== item) changed = true;
      return c;
    });
    return changed ? next : val;
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const c =
        k === 'data' && typeof v === 'string' && v.length > COMPACT_BINARY_DATA_LIMIT
          ? `[omitted binary payload: ${v.length} chars]`
          : compactToolArgValue(v, limit, depth + 1);
      if (c !== v) changed = true;
      out[k] = c;
    }
    return changed ? out : val;
  }
  return val;
}

function compactBinaryPart(p: Record<string, unknown>): Record<string, unknown> | null {
  let nextP: Record<string, unknown> | null = null;
  // Browser clients use the text and attachment metadata. Even small images
  // would otherwise be retransmitted in every replay and history response.
  const limit = p.type === 'image' ? 0 : COMPACT_BINARY_DATA_LIMIT;
  if ((typeof p.data === 'string' || p.data instanceof ImageLength) && p.data.length > limit) {
    nextP = { ...p, data: `[omitted binary payload: ${p.data.length} chars]` };
  }
  const src = p.source;
  if (src && typeof src === 'object') {
    const srcObj = src as Record<string, unknown>;
    if ((typeof srcObj.data === 'string' || srcObj.data instanceof ImageLength) &&
        srcObj.data.length > (srcObj.type === 'base64' ? 0 : limit)) {
      nextP = {
        ...(nextP ?? p),
        source: { ...srcObj, data: `[omitted binary payload: ${srcObj.data.length} chars]` }
      };
    }
  }
  return nextP;
}

export function compactToolResultContent(content: unknown, textLimit = COMPACT_TOOL_TEXT_LIMIT): unknown {
  if (typeof content === 'string') {
    if (content.length <= textLimit) return content;
    return `${previewOf(content, textLimit)}\n… (truncated ${content.length - textLimit} chars)`;
  }
  if (Array.isArray(content)) {
    let changed = false;
    const nextParts = content.map((part) => {
      if (!part || typeof part !== 'object') return part;
      const p = part as Record<string, unknown>;
      let nextP = compactBinaryPart(p);
      if (typeof p.text === 'string' && p.text.length > textLimit) {
        nextP = {
          ...(nextP ?? p),
          text: `${previewOf(p.text, textLimit)}\n… (truncated ${p.text.length - textLimit} chars)`
        };
      }
      if (nextP) {
        changed = true;
        return nextP;
      }
      return part;
    });
    return changed ? nextParts : content;
  }
  return content;
}

export function compactToolResultValue(rawRes: unknown, textLimit = COMPACT_TOOL_TEXT_LIMIT): unknown {
  if (typeof rawRes === 'string') {
    return compactToolResultContent(rawRes, textLimit);
  }
  if (Array.isArray(rawRes)) {
    return compactToolResultContent(rawRes, textLimit);
  }
  if (rawRes && typeof rawRes === 'object') {
    const obj = rawRes as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const c =
        k === 'content'
          ? compactToolResultContent(v, textLimit)
          : k === 'data' && typeof v === 'string' && v.length > COMPACT_BINARY_DATA_LIMIT
            ? `[omitted binary payload: ${v.length} chars]`
            : compactToolArgValue(v, textLimit);
      if (c !== v) changed = true;
      out[k] = c;
    }
    return changed ? out : rawRes;
  }
  return rawRes;
}

export function compactMessagePayload(
  message: Record<string, unknown>,
  opts?: { compactAssistantText?: boolean; assistantTextLimit?: number }
): Record<string, unknown> {
  const role = message.role;
  const content = message.content;

  if (role === 'toolResult') {
    // details (for example edit diffs) can duplicate the complete output.
    return compactToolResultValue(message) as Record<string, unknown>;
  }

  if (role === 'user' && typeof content === 'string') {
    const text = originalPrompt(content);
    return text === content ? message : { ...message, content: text };
  }
  if (role === 'user' && Array.isArray(content)) {
    let changed = false;
    const nextParts = content.map((part) => {
      if (!part || typeof part !== 'object') return part;
      if (typeof part.text === 'string') {
        const text = originalPrompt(part.text);
        if (text !== part.text) { changed = true; return { ...part, text }; }
      }
      const nextP = compactBinaryPart(part as Record<string, unknown>);
      if (nextP) {
        changed = true;
        return nextP;
      }
      return part;
    });
    return changed ? { ...message, content: nextParts } : message;
  }

  if (role === 'assistant') {
    const textLimit = opts?.assistantTextLimit ?? COMPACT_AGENT_END_TEXT_LIMIT;
    if (opts?.compactAssistantText && typeof content === 'string' && content.length > textLimit) {
      return {
        ...message,
        content: `${previewOf(content, textLimit)}\n… (truncated ${content.length - textLimit} chars)`
      };
    }
    if (Array.isArray(content)) {
      let changed = false;
      const nextParts = content.map((part) => {
        if (!part || typeof part !== 'object') return part;
        const p = part as Record<string, unknown>;
        if (p.type === 'toolCall' || p.type === 'tool_use') {
          const nextP: Record<string, unknown> = { ...p };
          let partChanged = false;
          if (p.arguments !== undefined) {
            const cArgs = compactToolArgValue(p.arguments);
            if (cArgs !== p.arguments) {
              nextP.arguments = cArgs;
              partChanged = true;
            }
          }
          if (p.input !== undefined) {
            const cInput = compactToolArgValue(p.input);
            if (cInput !== p.input) {
              nextP.input = cInput;
              partChanged = true;
            }
          }
          if (partChanged) {
            changed = true;
            return nextP;
          }
          return part;
        }
        let nextP = compactBinaryPart(p);
        if (opts?.compactAssistantText) {
          if (typeof p.text === 'string' && p.text.length > textLimit) {
            nextP = {
              ...(nextP ?? p),
              text: `${previewOf(p.text, textLimit)}\n… (truncated ${p.text.length - textLimit} chars)`
            };
          }
          if (typeof p.thinking === 'string' && p.thinking.length > textLimit) {
            nextP = {
              ...(nextP ?? p),
              thinking: `${previewOf(p.thinking, textLimit)}\n… (truncated ${p.thinking.length - textLimit} chars)`
            };
          }
        }
        if (nextP) {
          changed = true;
          return nextP;
        }
        return part;
      });
      return changed ? { ...message, content: nextParts } : message;
    }
  }

  return message;
}

function compactSessionEntry(entry: ParsedSessionEntry): ParsedSessionEntry {
  if (entry.type !== 'message' || !entry.message) return entry;
  const nextMessage = compactMessagePayload(entry.message as Record<string, unknown>);
  return nextMessage === entry.message
    ? entry
    : { ...entry, message: nextMessage as ParsedSessionEntry['message'] };
}

export class ReadOnlySessionIndexer {
  readonly sessionsRoot: string;
  private readonly flatStorage: boolean;
  private readonly lookup: SessionLookup;
  private readonly headerCache = new Map<string, CachedHeaderInfo>();
  private readonly summaryCache = new Map<string, CachedSummaryInfo>();
  private readonly indexScans = new ForegroundFileScans();
  private readonly pendingIndexes = new Map<string, PendingScan<CachedSummaryInfo>>();
  private readonly pendingPages = new Map<string, PendingScan<SessionEntriesPage>>();
  private readonly pendingTrees = new Map<string, PendingScan<SessionTreeResult>>();
  private indexedTurns = 0;
  private preparingList?: Promise<SessionListing[]>;
  private scanningList?: { seen: Set<string>; changed: Set<string> };
  private readonly treeCache = new Map<string, CachedTreeState>();

  constructor(sessionsRoot?: string, agentDir?: string) {
    const storage = piSessionStorage(sessionsRoot, agentDir);
    this.sessionsRoot = storage.directory;
    this.flatStorage = storage.flat;
    this.lookup = new SessionLookup(path.resolve(this.sessionsRoot), (file, stat) => this.readHeader(file, stat));
  }

  private invalidateFileCache(absPath: string, sessionId: string): void {
    const resolved = path.resolve(absPath);
    this.lookup.invalidate(sessionId);
    this.noteSessionWrite(resolved);
    this.headerCache.delete(resolved);
    this.dropSummary(resolved);
    this.treeCache.delete(resolved);
  }

  private *sessionFiles(seen: Set<string>) {
    for (const file of this.lookup.walk()) {
      if (file !== undefined) seen.add(file);
      yield file;
    }
  }

  private dropSummary(file: string): void {
    this.indexedTurns -= this.summaryCache.get(file)?.turnStarts?.length ?? 0;
    this.summaryCache.delete(file);
  }

  // A sequential scan larger than a FIFO cache evicts every entry just
  // before it would have been reused. Retain a stable set across scans and
  // prune deleted files in listSessions. Never skip stat or conflict checks.
  private rememberHeader(file: string, header: CachedHeaderInfo): void {
    if (this.headerCache.size < MAX_HEADER_CACHE || this.headerCache.has(file)) {
      this.headerCache.set(file, header);
    }
  }

  /** Only share reads until completion. A queue wait or a yield can span
   * a file replacement. The caller must resolve the session again on a miss. */
  private async sharedScan<T>(
    pending: Map<string, PendingScan<T>>, key: string, file: string, sig: string, signal: AbortSignal | undefined,
    open: (stat: fs.Stats, pause: () => boolean) => Generator<void, T>, changed?: (previous: T) => void
  ): Promise<T | undefined> {
    const current = () => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      return stat?.isFile() && statSignature(stat) === sig ? stat : undefined;
    };
    let entry = pending.get(key);
    if (!entry || entry.sig !== sig || entry.signal !== signal) {
      const scan = this.indexScans.run(pause => {
        const stat = current();
        return stat && open(stat, pause);
      }, signal);
      entry = { sig, signal, scan };
      pending.set(key, entry);
    }
    try {
      const result = await entry.scan;
      signal?.throwIfAborted();
      if (result === undefined || current()) return result;
      changed?.(result);
      return undefined;
    } finally {
      if (pending.get(key) === entry) pending.delete(key);
    }
  }

  /** Share one cold scan across a page, its inspector and context polling. */
  private async withIndexedSession<T>(
    sessionId: string, signal: AbortSignal | undefined, needOffsets: boolean,
    read: (file: string | null, info?: CachedSummaryInfo) => T
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const lookup = await this.lookup.forRead(sessionId, signal);
      const file = this.checkedFile(sessionId, lookup);
      if (!file) return read(null);
      const stat = fs.lstatSync(file);
      const sig = statSignature(stat);
      const cached = this.summaryCache.get(file);
      if (cached?.sig === sig && (!needOffsets || cached.turnStarts)) return read(file, cached);
      // Bound retries when another process continuously rewrites the file.
      if (attempt >= 2) return read(file, this.metadata(file, stat, needOffsets));

      const info = await this.sharedScan(this.pendingIndexes, file, file, sig, signal,
        (current, pause) => this.scanMetadata(file, current, true, pause));
      if (info && (!needOffsets || info.turnStarts)) return read(file, info);
    }
  }

  // One pass shared by the sidebar, pagination and Magic Context polling.
  // Keep only offsets and summaries, never parsed histories or tool results.
  private metadata(file: string, stat: fs.Stats, needOffsets = false): CachedSummaryInfo {
    return readSynchronously(this.scanMetadata(file, stat, needOffsets));
  }

  private *scanMetadata(
    file: string, stat: fs.Stats, needOffsets: boolean, pause?: () => boolean
  ): Generator<void, CachedSummaryInfo> {
    const sig = statSignature(stat);
    const inode = `${stat.dev}:${stat.ino}`;
    const cached = this.summaryCache.get(file);
    if (cached?.sig === sig && (!needOffsets || cached.turnStarts)) return cached;
    const prev = cached?.turnStarts && canExtend(file, cached, inode, stat.size) ? cached : undefined;
    const turnStarts = prev?.turnStarts ?? [];
    const result: CachedSummaryInfo = {
      id: path.basename(file, '.jsonl'), cwd: '', title: '', preview: '',
      isSubagent: false, messageCount: 0, validEntries: 0, totalEntries: 0,
      totalCompactions: 0, latestStatus: null, ...prev,
      usage: prev ? { ...prev.usage } : emptyUsage(),
      turnStarts, inode, sig, updatedAt: stat.mtime.toISOString(), sizeBytes: stat.size
    };
    // Drop the old cache entry before extending its offsets in place. Failed
    // reads must never expose a partly updated index to subsequent requests.
    this.dropSummary(file);
    let beforePause: Buffer | undefined;
    const records = scanJsonl(file, prev?.sizeBytes ?? 0, stat.size, { skipImages: true, objectsOnly: true }, pause);
    for (const record of records) {
      if (!record || ((result.totalEntries % 64 === 0 || record.line.length > 128 * 1024) && pause?.())) {
        beforePause ??= readBoundary(file, stat.size);
        yield;
        if (!record) continue;
      }
      const { offset, line, projected } = record;
      const entryIndex = result.totalEntries++;
      const entry = projected ?? parseEntry(line);
      if (!entry) continue;
      result.validEntries++;
      if (entry.type === 'session') {
        if (typeof entry.id === 'string' && entry.id) result.id = entry.id;
        if (typeof entry.cwd === 'string' && entry.cwd) result.cwd = entry.cwd;
        if (entry.isSubagent) result.isSubagent = true;
      } else if (entry.type === 'session_info' && typeof entry.name === 'string' && entry.name) {
        result.title = entry.name;
      } else if (entry.type === 'compaction') {
        result.totalCompactions++;
      } else if (entry.type === 'model_change') {
        const prov = typeof entry.provider === 'string' ? entry.provider.trim() : '';
        const mid =
          typeof entry.modelId === 'string' && entry.modelId.trim()
            ? entry.modelId.trim()
            : typeof entry.model === 'string' && entry.model.trim()
              ? entry.model.trim()
              : '';
        if (prov && mid) result.model = `${prov}/${mid}`;
        else if (mid) result.model = mid;
      } else if (entry.type === 'thinking_level_change') {
        if (typeof entry.thinkingLevel === 'string' && entry.thinkingLevel.trim()) {
          result.thinkingLevel = entry.thinkingLevel.trim();
        }
      } else if (entry.type === 'custom' && entry.customType === 'ctx-status') {
        result.latestStatus = extractLatestCtxStatusEntry([entry]) ?? result.latestStatus;
      } else if (entry.type === 'message' && entry.message) {
        result.messageCount++;
        countMessage(result.usage, entry.message);
        const isUser = entry.message.role === 'user';
        if (isUser) {
          const id = typeof entry.id === 'string' ? entry.id.trim() : '';
          turnStarts.push({ entry: entryIndex, offset, id: id ? Buffer.from(id).toString('utf8') : undefined });
        }
        const txt = extractPreviewFromContent(entry.message.content, 120, false, isUser);
        if (!result.title && isUser && txt) result.title = previewOf(txt, 48);
        if (txt) result.preview = txt;
        if (typeof entry.message.model === 'string' && entry.message.model) {
          const msgProv = typeof entry.message.provider === 'string' ? entry.message.provider.trim() : '';
          if (msgProv) {
            result.model = `${msgProv}/${entry.message.model}`;
          } else if (!result.model || !result.model.endsWith(`/${entry.message.model}`)) {
            result.model = entry.message.model;
          }
        }
      }
    }
    if (beforePause) {
      const current = fs.lstatSync(file, { throwIfNoEntry: false });
      if (this.summaryCache.has(file) || !current?.isFile() || statSignature(current) !== sig) {
        this.noteSessionWrite(file);
        // Keep a completed prefix only for a possible append. The next
        // scan verifies the original boundaries and never trusts a new inode.
        if (this.summaryCache.has(file) || !current?.isFile() || current.size <= stat.size ||
            current.ino !== stat.ino || current.dev !== stat.dev) return result;
      }
    }
    result.boundary = beforePause ?? readBoundary(file, stat.size);
    if (this.summaryCache.size >= MAX_SUMMARY_CACHE) {
      this.dropSummary(this.summaryCache.keys().next().value!);
    }
    // Keep cheap summaries even when old pagination offsets must be evicted.
    if (turnStarts.length <= MAX_INDEXED_TURNS && this.indexedTurns + turnStarts.length > MAX_INDEXED_TURNS) {
      for (const old of this.summaryCache.values()) {
        if (!old.turnStarts) continue;
        this.indexedTurns -= old.turnStarts.length;
        old.turnStarts = undefined;
        if (this.indexedTurns + turnStarts.length <= MAX_INDEXED_TURNS) break;
      }
    }
    this.summaryCache.set(file, result);
    if (turnStarts.length <= MAX_INDEXED_TURNS) this.indexedTurns += turnStarts.length;
    else this.summaryCache.set(file, { ...result, turnStarts: undefined });
    this.rememberHeader(file, {
      sig, headerId: result.id !== path.basename(file, '.jsonl') ? result.id : undefined,
      headerCwd: result.cwd || undefined, isSubagent: result.isSubagent,
      listing: sessionListing(result)
    });
    return result;
  }

  readLatestCtxStatus(sessionId: string) {
    return this.observeStatusFile(this.findSessionFile(sessionId)).status;
  }

  observeCtxStatus(sessionId: string, signal?: AbortSignal) {
    return this.withIndexedSession(sessionId, signal, false, (file, info) => this.observeStatusFile(file, info));
  }

  /** Only poll the known file while Pi responds. A change is a hint to
   * resolve the ID again, never permission to bypass conflict checks. */
  private observeStatusFile(file: string | null, indexed?: CachedSummaryInfo) {
    if (!file) return { present: false, status: { count: 0, entry: null }, changed: () => false };
    const info = indexed ?? this.metadata(file, fs.lstatSync(file));
    const signature = info.sig;
    return {
      present: true,
      status: { count: info.validEntries, entry: info.latestStatus },
      changed: () => {
        try {
          return statSignature(fs.lstatSync(file)) !== signature;
        } catch {
          return true;
        }
      }
    };
  }

  /** Mark writes that overlap a shared list scan. Only paths already seen
   * under sessionsRoot may be re-opened through worker notifications. */
  noteSessionWrite(file: string) {
    if (this.scanningList?.seen.has(file)) this.scanningList.changed.add(file);
  }

  /** One scan per concurrent group of clients. Client-specific workspace,
   * running and archive state is applied only after this promise resolves. */
  prepareSessionList(signal?: AbortSignal): Promise<SessionListing[]> {
    if (this.preparingList) return this.preparingList;
    const scan = { seen: new Set<string>(), changed: new Set<string>() };
    this.scanningList = scan;
    const listings = new Map<string, SessionListing>();
    this.preparingList = scanFiles(
      this.sessionFiles(scan.seen),
      (file, stat, pause) => {
        const header = this.headerCache.get(file);
        if (header?.listing && header.sig === statSignature(stat)) {
          listings.set(file, header.listing);
        } else {
          return this.scanListing(file, stat, pause, listings);
        }
      },
      signal
    ).then(() => {
      if (signal?.aborted) return [];
      for (const file of scan.changed) {
        const listing = this.readListing(file);
        if (listing) listings.set(file, listing);
        else listings.delete(file);
      }
      this.pruneCaches(scan.seen);
      return [...listings.values()];
    }).finally(() => {
      this.preparingList = undefined;
      this.scanningList = undefined;
    });
    return this.preparingList;
  }

  private *scanListing(
    file: string, stat: fs.Stats, pause: () => boolean, listings: Map<string, SessionListing>
  ): Generator<void> {
    const result = yield* this.scanMetadata(file, stat, false, pause);
    const cached = this.headerCache.get(file);
    // A foreground read or write can supersede a paused scan. Re-read
    // that file before delivering this snapshot to any waiting clients.
    if (cached && cached.sig !== result.sig) this.noteSessionWrite(file);
    else listings.set(file, cached?.listing ?? sessionListing(result));
  }

  private readListing(file: string): SessionListing | undefined {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return;
      const header = this.headerCache.get(file);
      return header?.listing && header.sig === statSignature(stat)
        ? header.listing
        : sessionListing(this.metadata(file, stat));
    } catch {
      // Ignore unreadable or half-written session files in the sidebar.
      return undefined;
    }
  }

  listSessions(workspaces: WorkspaceRecord[], runningSessionIds: Set<string>): SessionSummary[] {
    const livePaths = new Set(this.lookup.files());
    const listings: SessionListing[] = [];
    for (const file of livePaths) {
      const listing = this.readListing(file);
      if (listing) listings.push(listing);
    }
    this.pruneCaches(livePaths);
    return this.sessionSummaries(listings, workspaces, runningSessionIds);
  }

  sessionSummaries(
    listings: readonly SessionListing[], workspaces: WorkspaceRecord[], runningSessionIds: Set<string>
  ): SessionSummary[] {
    const summaries: SessionSummary[] = [];
    const findWorkspace = workspaceLookup(workspaces);
    for (const cached of listings) {
      if (!cached.totalEntries || cached.isSubagent) continue;
      summaries.push({
        id: cached.id,
        workspaceId: findWorkspace(cached.cwd)?.id ?? 'unassigned',
        workspacePath: cached.cwd,
        title: cached.title || '未命名对话',
        updatedAt: cached.updatedAt,
        messageCount: cached.messageCount,
        running: runningSessionIds.has(cached.id),
        model: cached.model,
        ...(cached.thinkingLevel ? { thinkingLevel: cached.thinkingLevel } : {}),
        preview: cached.preview,
        sizeBytes: cached.sizeBytes
      });
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  private pruneCaches(livePaths: Set<string>) {
    for (const key of this.summaryCache.keys()) {
      if (!livePaths.has(key)) this.dropSummary(key);
    }
    for (const key of this.headerCache.keys()) {
      if (!livePaths.has(key)) this.headerCache.delete(key);
    }
    for (const key of this.treeCache.keys()) {
      if (!livePaths.has(key)) this.treeCache.delete(key);
    }
  }

  private readHeader(file: string, stat: fs.Stats): CachedHeaderInfo {
    const sig = statSignature(stat);
    const cached = this.headerCache.get(file);
    if (cached?.sig === sig) return cached;

    // Stop at the first header instead of waiting for eight potentially huge tool lines.
    const header: CachedHeaderInfo = { sig, isSubagent: false };
    let inspected = 0;
    for (const { line } of jsonlLines(file, 0, 256 * 1024, { blockSize: 8192 })) {
      if (inspected++ >= 8) break;
      const entry = parseEntry(line);
      if (entry?.type !== 'session') continue;
      if (typeof entry.id === 'string' && entry.id) header.headerId = entry.id;
      if (typeof entry.cwd === 'string' && entry.cwd) header.headerCwd = entry.cwd;
      header.isSubagent = Boolean(entry.isSubagent);
      break;
    }
    this.rememberHeader(file, header);
    return header;
  }

  resolveSessionFile(sessionId: string): SessionFileLookupResult {
    return this.lookup.resolve(sessionId);
  }

  withSessionLookup<T>(sessionId: string, run: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.lookup.withSelection(sessionId, run, signal);
  }

  findSessionFile(sessionId: string): string | null {
    return this.checkedFile(sessionId, this.resolveSessionFile(sessionId));
  }

  private checkedFile(sessionId: string, res: SessionFileLookupResult): string | null {
    if (res.status === 'conflict') {
      throw new SessionConflictError(
        sessionId,
        res.matches.map((m) => m.filePath)
      );
    }
    if (res.status === 'unreadable') {
      throw new SessionReadError(sessionId, res.unreadablePaths, res.error);
    }
    return res.status === 'found' ? res.match.filePath : null;
  }

  deleteSessionFileDetailed(sessionId: string): DeleteSessionFileResult {
    const res = this.resolveSessionFile(sessionId);
    if (res.status === 'conflict') {
      return {
        status: 'conflict',
        paths: res.matches.map((m) => m.filePath)
      };
    }
    if (res.status === 'unreadable') {
      return {
        status: 'io_error',
        filePath: res.unreadablePaths[0] ?? path.resolve(this.sessionsRoot),
        error: `SESSION_READ_ERROR: ${res.error}`,
        retryable: true,
        unreadablePaths: res.unreadablePaths
      };
    }
    if (res.status === 'not_found') {
      return { status: 'not_found' };
    }
    const rootResolved = path.resolve(this.sessionsRoot);
    const targetResolved = path.resolve(res.match.filePath);
    if (!targetResolved.startsWith(rootResolved + path.sep)) {
      return {
        status: 'io_error',
        filePath: targetResolved,
        error: `Refused to delete path outside sessionsRoot (${targetResolved})`
      };
    }
    try {
      fs.unlinkSync(targetResolved);
      this.invalidateFileCache(targetResolved, sessionId);
      return { status: 'deleted', filePath: targetResolved };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.invalidateFileCache(targetResolved, sessionId);
        return { status: 'not_found' };
      }
      return {
        status: 'io_error',
        filePath: targetResolved,
        error: err instanceof Error ? err.message : String(err),
        retryable: true
      };
    }
  }

  deleteSessionFile(sessionId: string): boolean {
    const result = this.deleteSessionFileDetailed(sessionId);
    if (result.status === 'conflict') {
      throw new SessionConflictError(sessionId, result.paths);
    }
    if (result.status === 'io_error' && result.unreadablePaths?.length) {
      throw new SessionReadError(sessionId, result.unreadablePaths, result.error);
    }
    return result.status === 'deleted';
  }

  appendSessionName(sessionId: string, title: string, _cwd?: string): boolean {
    const match = this.findSessionFile(sessionId);
    if (!match) {
      throw new SessionNotFoundError(sessionId);
    }
    try {
      const line = JSON.stringify({
        type: 'session_info',
        timestamp: new Date().toISOString(),
        name: title
      });
      // Open the existing file without O_CREAT. A concurrent delete must
      // not leave behind a new file containing only session_info.
      const fd = fs.openSync(match, fs.constants.O_RDWR | fs.constants.O_APPEND);
      try {
        const { size } = fs.fstatSync(fd);
        const tail = Buffer.alloc(1);
        if (size && fs.readSync(fd, tail, 0, 1, size - 1) !== 1) throw new Error('Session changed during rename');
        const separator = size && tail[0] !== 0x0a ? '\n' : '';
        fs.appendFileSync(fd, separator + line + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      this.noteSessionWrite(match);
      // statSignature notices the growth. Keep the old prefix so the tree
      // and offset indexes can extend it incrementally.
      return true;
    } catch (error) {
      throw new Error(`SESSION_RENAME_FAILED: 无法保存会话标题 (${error instanceof Error ? error.message : String(error)})`, { cause: error });
    }
  }

  private extractFullMessageText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const texts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (p.type === 'text' && typeof p.text === 'string') {
        texts.push(p.text);
      } else if (!('type' in p) && typeof p.text === 'string') {
        texts.push(p.text);
      }
    }
    return texts.join('\n');
  }

  private scanUserMessageTarget(sessionId: string, opts?: UserMessageLocator) {
    const filePath = this.findSessionFile(sessionId);
    if (!filePath) throw new SessionNotFoundError(sessionId);
    const stat = fs.statSync(filePath);
    const info = this.metadata(filePath, stat, true);
    const turns = info.turnStarts!;
    const wantedId = opts?.entryId?.trim();
    const expected = opts?.expectedText?.trim();
    const fromEnd = opts?.userIndexFromEnd ?? 0;
    if (!Number.isSafeInteger(fromEnd) || fromEnd < 0) {
      throw new Error('INVALID_TURN_INDEX: 无效的消息位置');
    }

    // An id is authoritative. A positional lookup must agree with both the
    // supplied text and the total, never search backwards for an older repeat.
    let index = turns.length - 1 - fromEnd;
    if (wantedId) {
      index = turns.findIndex(turn => turn.id === wantedId);
      if (index >= 0 && turns.some((turn, i) => i > index && turn.id === wantedId)) {
        throw new Error('AMBIGUOUS_ENTRY_ID: 存在重复消息 ID，请检查会话文件');
      }
    } else if (opts?.expectedUserTurns !== undefined && opts.expectedUserTurns !== turns.length) {
      // Pi can still have the newest optimistic prompt in memory, including
      // one with exactly the same text as the previous saved prompt.
      if (fromEnd === 0 && expected && opts.expectedUserTurns === turns.length + 1) index = -1;
      else throw new Error('SESSION_CHANGED: 消息数量已变化，请刷新后重试');
    }

    let match: MatchedUserEntry | null = null;
    const target = turns[index];
    if (target) {
      const lines = jsonlLines(filePath, target.offset, info.sizeBytes, { blockSize: 8192, objectsOnly: true });
      for (const { line, offset } of lines) {
        const entry = parseEntry(line);
        if (!entry) throw new Error('SESSION_CHANGED: 消息已变化，请刷新后重试');
        const entryId = typeof entry.id === 'string' ? entry.id.trim() || undefined : undefined;
        if (offset !== target.offset || entry.type !== 'message' || entry.message?.role !== 'user' ||
            entryId !== target.id) throw new Error('SESSION_CHANGED: 消息位置已变化，请刷新后重试');
        const text = originalPrompt(this.extractFullMessageText(entry.message.content));
        if (!expected || expected === text.trim()) {
          match = { entryId, text, offset, entryIndex: target.entry, userIndex: index,
            totalUserTurns: turns.length, totalEntries: info.totalEntries };
        } else if (wantedId || opts?.expectedUserTurns !== undefined) {
          throw new Error('SESSION_CHANGED: 消息内容已变化，请刷新后重试');
        }
        break;
      }
    }
    return { filePath, stat, match, totalUserTurns: turns.length, totalEntries: info.totalEntries,
      validEntries: info.validEntries, headerCwd: info.cwd };
  }

  findUserMessageEntry(sessionId: string, opts?: UserMessageLocator): MatchedUserEntry | null {
    return this.scanUserMessageTarget(sessionId, opts).match;
  }

  rewindSessionFile(sessionId: string, opts?: UserMessageLocator): RewindSessionResult {
    return this.prepareRewind(sessionId, opts)();
  }

  /** Validate the target before stopping Pi, then recheck the file after it exits. */
  prepareRewind(sessionId: string, opts?: UserMessageLocator, inspect?: (storedText: string) => void): () => RewindSessionResult {
    const { filePath, stat, match, totalUserTurns, totalEntries, validEntries, headerCwd } =
      this.scanUserMessageTarget(sessionId, opts);
    if (validEntries !== totalEntries) {
      throw new Error('REWIND_INVALID_JSONL: 会话含有无法解析的记录，已保留原文件');
    }
    if (!match && (opts?.entryId?.trim() || opts?.userIndexFromEnd !== 0 ||
        (totalUserTurns > 0 && !opts.expectedText?.trim()))) {
      throw new Error('REWIND_ENTRY_NOT_FOUND: 未找到要撤回的用户消息');
    }
    if (match) inspect?.(match.text);
    const check = (current: fs.Stats) => {
      if (statSignature(current) !== statSignature(stat)) {
        throw new Error('SESSION_CHANGED: 撤回期间会话文件已变化，请刷新后重试');
      }
    };

    return () => {
      check(fs.statSync(filePath));
      if (!match) {
        return { rewound: false, inMemoryOnly: true, text: opts?.expectedText ?? '',
          remainingEntries: totalEntries, remainingTurns: totalUserTurns };
      }
      const tmp = `${filePath}.rewind.${randomUUID()}.tmp`;
      const dst = fs.openSync(tmp, 'wx', stat.mode & 0o777);
      try {
        try {
          if (match.offset > 0) {
            const src = fs.openSync(filePath, 'r');
            try {
              check(fs.fstatSync(src));
              const buf = Buffer.allocUnsafe(Math.min(256 * 1024, match.offset));
              let pos = 0;
              while (pos < match.offset) {
                const n = fs.readSync(src, buf, 0, Math.min(buf.length, match.offset - pos), pos);
                if (!n) throw new Error('REWIND_SHORT_READ: 读取会话文件提前结束');
                for (let written = 0; written < n;) {
                  const count = fs.writeSync(dst, buf, written, n - written);
                  if (!count) throw new Error('REWIND_SHORT_WRITE: 未能完整写入临时文件');
                  written += count;
                }
                pos += n;
              }
            } finally {
              fs.closeSync(src);
            }
          } else {
            const header = { type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(),
              ...(headerCwd ? { cwd: headerCwd } : {}) };
            fs.writeFileSync(dst, JSON.stringify(header) + '\n');
          }
          fs.fsyncSync(dst);
        } finally {
          fs.closeSync(dst);
        }
        check(fs.statSync(filePath));
        fs.renameSync(tmp, filePath);
        this.invalidateFileCache(filePath, sessionId);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
        throw err;
      }
      return { rewound: true, inMemoryOnly: false, rewoundEntryId: match.entryId, text: match.text,
        remainingEntries: match.entryIndex, remainingTurns: match.userIndex };
    };
  }

  readSessionEntries(sessionId: string): ParsedSessionEntry[] {
    const match = this.findSessionFile(sessionId);
    if (!match) return [];
    const entries: ParsedSessionEntry[] = [];
    for (const { line } of jsonlLines(match, 0, Infinity, { objectsOnly: true })) {
      const parsed = parseEntry(line);
      if (parsed) entries.push(parsed);
    }
    return entries;
  }

  readSessionPage(sessionId: string, opts?: PageOptions): SessionEntriesPage {
    return readSynchronously(this.pageFromFile(this.findSessionFile(sessionId), opts));
  }

  async readSessionPageAsync(sessionId: string, opts?: PageOptions, signal?: AbortSignal): Promise<SessionEntriesPage> {
    let previous: PreviousPage | undefined;
    for (let attempt = 0; ; attempt++) {
      const page = await this.withIndexedSession(sessionId, signal, true, (file, info) => {
        if (previous && (!info || file !== previous.file || !canExtend(file, previous.info, info.inode, info.sizeBytes))) {
          previous = undefined;
        }
        if (!file || !info || opts?.rangesOnly || attempt >= 2) {
          return readSynchronously(this.pageFromFile(file, opts, info, undefined, previous));
        }
        const key = JSON.stringify([file, opts?.firstTurn, opts?.beforeEntryIndex, opts?.afterEntryIndex,
          opts?.tailTurns, opts?.maxEntries, !!opts?.compactToolResults]);
        // A different session can trim the cached offsets while this page
        // waits for a reader. Retain the array reference only for this read.
        const snapshot = { ...info };
        return this.sharedScan(this.pendingPages, key, file, info.sig, signal,
          (_, pause) => this.pageFromFile(file, opts, snapshot, pause, previous),
          stale => { previous = { file, info, page: stale }; });
      });
      if (page) return page;
    }
  }

  private *pageEntries(
    file: string, seek: TurnOffset | undefined, start: number, end: number, endOffset: number,
    compact: boolean, pause?: () => boolean, previous?: PreviousPage
  ): Generator<void, ParsedSessionEntry[]> {
    let entries: ParsedSessionEntry[] = [];
    let index = seek?.entry ?? 0;
    let offset = seek?.offset ?? 0;
    // Only a verified append to the same file can reach here with a
    // previous page. Keep its records local to this request's retries.
    if (previous && previous.page.startEntryIndex === start) {
      if (previous.page.endEntryIndex === end) return previous.page.entries;
      if (previous.page.endEntryIndex === previous.info.totalEntries && end > previous.info.totalEntries) {
        entries = previous.page.entries.slice();
        index = previous.info.totalEntries;
        offset = previous.info.sizeBytes;
      }
    }
    for (const record of scanJsonl(file, offset, endOffset, { skipImages: compact, objectsOnly: true }, pause)) {
      if (!record || pause?.()) yield;
      if (!record) continue;
      const cursor = index++;
      if (cursor < start) continue;
      if (cursor >= end) break;
      const parsed = record.projected ?? parseEntry(record.line);
      if (parsed) entries.push(compact ? compactSessionEntry(parsed) : parsed);
    }
    return entries;
  }

  private *pageFromFile(
    match: string | null, opts?: PageOptions, indexed?: CachedSummaryInfo, pause?: () => boolean, previous?: PreviousPage
  ): Generator<void, SessionEntriesPage> {
    if (!match) {
      return {
        entries: [],
        totalEntries: 0,
        startEntryIndex: 0,
        endEntryIndex: 0,
        hasMore: false,
        hasNewer: false,
        turnRanges: [],
        totalTurns: 0,
        totalCompactions: 0
      };
    }
    const info = indexed ?? this.metadata(match, fs.statSync(match), true);
    const { totalEntries, totalCompactions } = info;
    const turnStarts = info.turnStarts!;
    const tailTurns =
      typeof opts?.tailTurns === 'number' && Number.isFinite(opts.tailTurns) && opts.tailTurns > 0
        ? Math.floor(opts.tailTurns)
        : 0;
    const maxEntries =
      typeof opts?.maxEntries === 'number' && Number.isFinite(opts.maxEntries) && opts.maxEntries > 0
        ? Math.floor(opts.maxEntries)
        : 0;
    const compact = Boolean(opts?.compactToolResults);
    const byteBudget = compact && maxEntries > 0 && !opts?.rangesOnly ? COMPACT_PAGE_INPUT_BYTES : Infinity;

    // A citation can start at a specific one-based turn. Seek using the same
    // index as history paging, without scanning earlier messages a second time.
    if (opts?.firstTurn !== undefined && Number.isSafeInteger(opts.firstTurn) && opts.firstTurn > 0) {
      opts = { ...opts, afterEntryIndex: turnStarts[opts.firstTurn - 1]?.entry ?? totalEntries };
    }

    // Forward pagination: load turns starting at or after afterEntryIndex
    // (used when scrolling back down after reclaiming lower turns).
    if (typeof opts?.afterEntryIndex === 'number' && Number.isFinite(opts.afterEntryIndex)) {
      const rawStart = Math.max(0, Math.min(totalEntries, Math.floor(opts.afterEntryIndex)));
      if (rawStart >= totalEntries) {
        return {
          entries: [],
          totalEntries,
          startEntryIndex: totalEntries,
          endEntryIndex: totalEntries,
          hasMore: totalEntries > 0,
          hasNewer: false,
          turnRanges: [],
          totalTurns: turnStarts.length,
          totalCompactions,
          ...(info.model ? { model: info.model } : {}),
          ...(info.thinkingLevel ? { thinkingLevel: info.thinkingLevel } : {})
        };
      }

      let lo = 0;
      let hi = turnStarts.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (turnStarts[mid]!.entry < rawStart) lo = mid + 1;
        else hi = mid;
      }

      let endTurnIdx = turnStarts.length;
      let rawEnd = totalEntries;
      let endOffset = info.sizeBytes;
      if (lo < turnStarts.length) {
        const maxTurnIdx = tailTurns > 0 ? Math.min(turnStarts.length, lo + tailTurns) : turnStarts.length;
        endTurnIdx = maxTurnIdx;
        if (maxEntries > 0 && endTurnIdx > lo + 1) {
          // Always include at least one complete user turn, then advance while
          // total raw entries fit within the step/entry budget.
          let budgetedEnd = lo + 1;
          const firstOffset = rawStart === 0 ? 0 : turnStarts[lo]!.offset;
          for (let t = lo + 1; t < maxTurnIdx; t++) {
            const nextTurnEnd = turnStarts[t + 1]?.entry ?? totalEntries;
            const nextOffset = turnStarts[t + 1]?.offset ?? info.sizeBytes;
            if (nextTurnEnd - rawStart <= maxEntries && nextOffset - firstOffset <= byteBudget) {
              budgetedEnd = t + 1;
            } else {
              break;
            }
          }
          endTurnIdx = budgetedEnd;
        }
        if (endTurnIdx < turnStarts.length) {
          rawEnd = turnStarts[endTurnIdx]!.entry;
          endOffset = turnStarts[endTurnIdx]!.offset;
        }
      } else if (maxEntries > 0) {
        rawEnd = Math.min(totalEntries, rawStart + maxEntries);
      }

      const exactBoundary = lo < turnStarts.length && turnStarts[lo]!.entry === rawStart;
      const seekTurn = exactBoundary
        ? turnStarts[lo]
        : rawStart === 0
          ? undefined
          : lo > 0
            ? turnStarts[lo - 1]
            : undefined;
      const entries = opts?.rangesOnly ? [] :
        yield* this.pageEntries(match, seekTurn, rawStart, rawEnd, endOffset, compact, pause, previous);

      const turnRanges: Array<{ start: number; end: number; userEntryId?: string }> = [];
      for (let t = lo; t < endTurnIdx; t++) {
        turnRanges.push({
          start: turnStarts[t]!.entry,
          ...(opts?.rangesOnly ? { userEntryId: turnStarts[t]!.id } : {}),
          end: t + 1 < endTurnIdx ? turnStarts[t + 1]!.entry : rawEnd
        });
      }

      return {
        entries,
        totalEntries,
        startEntryIndex: rawStart,
        endEntryIndex: rawEnd,
        hasMore: rawStart > 0,
        hasNewer: rawEnd < totalEntries,
        turnRanges,
        totalTurns: turnStarts.length,
        totalCompactions,
        ...(info.model ? { model: info.model } : {}),
        ...(info.thinkingLevel ? { thinkingLevel: info.thinkingLevel } : {})
      };
    }

    // Backward pagination / initial tail snapshot
    const rawEnd =
      typeof opts?.beforeEntryIndex === 'number' && Number.isFinite(opts.beforeEntryIndex)
        ? Math.max(0, Math.min(totalEntries, Math.floor(opts.beforeEntryIndex)))
        : totalEntries;

    // Lower bound by raw entry index. Normally beforeEntryIndex is exactly
    // a previous turn boundary, but arbitrary legacy cursors remain supported.
    let lo = 0;
    let hi = turnStarts.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (turnStarts[mid]!.entry < rawEnd) lo = mid + 1;
      else hi = mid;
    }

    const endOffset = rawEnd === 0 ? 0 : turnStarts[lo]?.offset ?? info.sizeBytes;
    let chosenTurnIdx = tailTurns > 0 && lo > tailTurns ? lo - tailTurns : 0;
    if (maxEntries > 0 && lo > chosenTurnIdx) {
      // Always include at least the most recent turn before rawEnd, then walk
      // backwards while total raw entries (user + agent steps + tool results)
      // fit within the page budget.
      let budgetedIdx = lo - 1;
      for (let t = lo - 2; t >= chosenTurnIdx; t--) {
        const startOffset = t === 0 ? 0 : turnStarts[t]!.offset;
        if (rawEnd - turnStarts[t]!.entry <= maxEntries && endOffset - startOffset <= byteBudget) {
          budgetedIdx = t;
        } else {
          break;
        }
      }
      chosenTurnIdx = budgetedIdx;
    }

    const start = chosenTurnIdx > 0 ? turnStarts[chosenTurnIdx] : undefined;
    const startEntryIndex = start?.entry ?? 0;
    const entries = opts?.rangesOnly ? [] :
      yield* this.pageEntries(match, start, startEntryIndex, rawEnd, endOffset, compact, pause, previous);

    const turnRanges: Array<{ start: number; end: number; userEntryId?: string }> = [];
    for (let t = chosenTurnIdx; t < lo; t++) {
      turnRanges.push({
        start: turnStarts[t]!.entry,
        ...(opts?.rangesOnly ? { userEntryId: turnStarts[t]!.id } : {}),
        end: t + 1 < lo ? turnStarts[t + 1]!.entry : rawEnd
      });
    }

    return {
      entries,
      totalEntries,
      startEntryIndex,
      endEntryIndex: rawEnd,
      hasMore: startEntryIndex > 0,
      hasNewer: rawEnd < totalEntries,
      turnRanges,
      totalTurns: turnStarts.length,
      totalCompactions,
      ...(info.model ? { model: info.model } : {}),
      ...(info.thinkingLevel ? { thinkingLevel: info.thinkingLevel } : {})
    };
  }

  buildSessionTree(sessionId: string): SessionTreeResult {
    return readSynchronously(this.treeFromFile(sessionId, this.findSessionFile(sessionId)));
  }

  async buildSessionTreeAsync(sessionId: string, signal?: AbortSignal, summaryOnly = false): Promise<SessionTreeResult> {
    if (summaryOnly) {
      return this.withIndexedSession(sessionId, signal, false, (_, info) => ({
        sessionId, nodes: [],
        usage: info ? { ...info.usage } : emptyUsage(),
        totalCompactions: info?.totalCompactions ?? 0
      }));
    }
    for (let attempt = 0; ; attempt++) {
      const lookup = await this.lookup.forRead(sessionId, signal);
      const file = this.checkedFile(sessionId, lookup);
      if (!file || attempt >= 2) return readSynchronously(this.treeFromFile(sessionId, file));
      const sig = statSignature(fs.lstatSync(file));
      const tree = await this.sharedScan(this.pendingTrees, file, file, sig, signal,
        (_, pause) => this.treeFromFile(sessionId, file, pause));
      if (tree) return tree;
    }
  }

  private *treeFromFile(sessionId: string, match: string | null, pause?: () => boolean): Generator<void, SessionTreeResult> {
    if (!match) {
      return {
        sessionId,
        nodes: [],
        usage: emptyUsage(),
        totalNodes: 0,
        truncated: false
      };
    }

    const absPath = path.resolve(match);
    let stat: fs.Stats | null = null;
    let sig = '';
    let inode = '';
    let cached: CachedTreeState | undefined;
    try {
      stat = fs.statSync(absPath);
      sig = statSignature(stat);
      inode = `${stat.dev}:${stat.ino}`;
      cached = this.treeCache.get(absPath);
      if (cached && cached.sig === sig && cached.sessionId === sessionId) {
        // Promote the active tree so idle sessions shed their large maps first.
        setBounded(this.treeCache, absPath, cached, MAX_TREE_CACHE);
        return cached.result;
      }
    } catch {
      // proceed to full read
    }

    const prev = stat && cached?.sessionId === sessionId && canExtend(absPath, cached, inode, stat.size)
      ? cached : undefined;

    // Remove stale cache before mutating in place so partial reads never leak.
    this.treeCache.delete(absPath);

    let validEntries = prev?.validEntries ?? 0;
    let totalNodes = prev?.totalNodes ?? 0;
    const totals = prev ? { ...prev.result.usage } : emptyUsage();
    const tailNodes: RawTreeNode[] = prev?.tailNodes ?? [];
    const depthById = prev?.depthById ?? new Map<string, number>();
    const childrenMap = prev?.childrenMap ?? new Map<string, number>();

    // Reuse iterators throughout this pass. Repeatedly starting an iterator
    // at the beginning scans an ever longer prefix of deleted map keys.
    const oldestParent = childrenMap.keys();
    const oldestDepth = depthById.keys();
    const recordChild = (parentId: string) => {
      const nextCount = Math.min(2, (childrenMap.get(parentId) ?? 0) + 1);
      if (!childrenMap.has(parentId) && childrenMap.size >= MAX_TREE_PARENT_TRACK) {
        const oldest = oldestParent.next().value;
        if (oldest !== undefined) childrenMap.delete(oldest);
      }
      childrenMap.set(parentId, nextCount);
    };

    const pushNode = (node: RawTreeNode) => {
      totalNodes += 1;
      if (node.parentId) {
        recordChild(node.parentId);
        const parentDepth = depthById.get(node.parentId) ?? 0;
        const siblings = childrenMap.get(node.parentId) ?? 1;
        const depth = siblings > 1 && node.parentId !== sessionId ? Math.min(parentDepth + 1, 5) : parentDepth;
        if (depth > 0) {
          if (!depthById.has(node.id) && depthById.size >= MAX_TREE_PARENT_TRACK) {
            const oldest = oldestDepth.next().value;
            if (oldest !== undefined) depthById.delete(oldest);
          }
          depthById.set(node.id, depth);
        }
      }
      tailNodes.push(node);
      if (tailNodes.length >= MAX_TREE_NODES * 2) {
        tailNodes.splice(0, tailNodes.length - MAX_TREE_NODES);
      }
    };

    const readStart = prev?.sizeBytes ?? 0;
    const readEnd = stat ? stat.size : Infinity;
    let beforePause: Buffer | undefined;
    for (const record of scanJsonl(absPath, readStart, readEnd, { skipImages: true, objectsOnly: true }, pause)) {
      if (!record || pause?.()) {
        if (stat) beforePause ??= readBoundary(absPath, stat.size);
        yield;
        if (!record) continue;
      }
      const e = record.projected ?? parseEntry(record.line);
      if (!e) continue;
      const entryIdx = validEntries++;
      if (e.type === 'session' || e.type === 'session_info') continue;
      const nodeId = typeof e.id === 'string' && e.id ? e.id : `entry-${entryIdx}`;
      const parentId = typeof e.parentId === 'string' && e.parentId ? e.parentId : undefined;

      if (e.type === 'message' && e.message) {
        const role = e.message.role || 'unknown';
        const usage = countMessage(totals, e.message);
        const previewText = extractPreviewFromContent(e.message.content, 90, true, role === 'user');

        pushNode({
          id: nodeId,
          parentId,
          type: 'message',
          role,
          preview: previewText || (role === 'toolResult' ? '(工具输出)' : '(无文本)'),
          timestamp: e.timestamp,
          model: e.message.model,
          ...(usage ? { usage } : {})
        });
      } else if (e.type === 'compaction' || e.type === 'branch_summary' || e.type === 'model_change') {
        const label =
          e.type === 'compaction'
            ? '上下文压缩节点'
            : e.type === 'branch_summary'
              ? '分支摘要'
              : `切换模型 ${String(e.modelId || e.model || '')}`.trim();
        pushNode({
          id: nodeId,
          parentId,
          type: e.type,
          preview: label,
          timestamp: e.timestamp
        });
      }
    }

    if (tailNodes.length > MAX_TREE_NODES) {
      tailNodes.splice(0, tailNodes.length - MAX_TREE_NODES);
    }

    const nodes: SessionTreeResult['nodes'] = new Array(tailNodes.length);
    for (let idx = 0; idx < tailNodes.length; idx++) {
      const n = tailNodes[idx]!;
      let depth = depthById.get(n.id) ?? 0;
      if (n.parentId && n.parentId !== sessionId) {
        const parentDepth = depthById.get(n.parentId) ?? 0;
        const siblings = childrenMap.get(n.parentId) ?? 1;
        const computed = siblings > 1 ? Math.min(parentDepth + 1, 5) : parentDepth;
        if (computed > depth) {
          depth = computed;
          depthById.set(n.id, depth);
        }
      }
      nodes[idx] = { ...n, depth, isLeaf: !childrenMap.has(n.id) };
    }

    const truncated = totalNodes > MAX_TREE_NODES;
    const result = {
      sessionId,
      nodes,
      usage: totals,
      totalNodes,
      truncated
    };
    if (sig && stat) {
      // An append can extend this prefix after checking its original
      // boundaries. Never overwrite a more recent tree or cache a rewrite.
      if (beforePause) {
        const current = fs.lstatSync(absPath, { throwIfNoEntry: false });
        if (this.treeCache.has(absPath) || !current?.isFile() ||
            (statSignature(current) !== sig && (current.size <= stat.size ||
              current.ino !== stat.ino || current.dev !== stat.dev))) return result;
      }
      let boundary: Buffer | undefined;
      try {
        boundary = beforePause ?? readBoundary(absPath, stat.size);
      } catch {
        boundary = undefined;
      }
      // The cached response contains only the visible tail and usage.
      // Drop auxiliary maps independently and require a full scan on the
      // next append to that file. An unchanged result is still reusable.
      let parents = childrenMap.size;
      let depths = depthById.size;
      for (const old of this.treeCache.values()) {
        parents += old.childrenMap.size;
        depths += old.depthById.size;
      }
      for (const old of this.treeCache.values()) {
        if (parents <= MAX_CACHED_TREE_LINKS && depths <= MAX_CACHED_TREE_LINKS) break;
        parents -= old.childrenMap.size;
        depths -= old.depthById.size;
        old.childrenMap.clear();
        old.depthById.clear();
        old.boundary = undefined;
      }
      setBounded(
        this.treeCache,
        absPath,
        {
          inode,
          sig,
          sizeBytes: stat.size,
          boundary,
          sessionId,
          validEntries,
          totalNodes,
          tailNodes,
          depthById,
          childrenMap,
          result
        },
        MAX_TREE_CACHE
      );
    }
    return result;
  }

  createSessionFile(sessionId: string, cwd: string): string {
    if (!sessionId?.trim() || /[\\/:\0]/.test(sessionId)) {
      throw new Error('INVALID_SESSION_ID: 会话 ID 不能为空或包含路径');
    }
    const lookup = this.resolveSessionFile(sessionId);
    if (lookup.status === 'conflict') {
      throw new SessionConflictError(
        sessionId,
        lookup.matches.map((m) => m.filePath)
      );
    }
    if (lookup.status === 'unreadable') {
      throw new SessionReadError(sessionId, lookup.unreadablePaths, lookup.error);
    }
    if (lookup.status === 'found') {
      throw new Error(`会话已存在（${sessionId}）：${lookup.match.filePath}`);
    }
    const resolvedCwd = path.resolve(cwd);
    const safeDir = this.flatStorage
      ? this.sessionsRoot
      : path.join(this.sessionsRoot, resolvedCwd.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(-48) || 'default');
    fs.mkdirSync(safeDir, { recursive: true });
    if (!this.flatStorage && !fs.lstatSync(safeDir).isDirectory()) {
      throw new Error('INVALID_SESSION_DIRECTORY: 工作区的会话目录不能是符号链接');
    }
    const filePath = path.resolve(safeDir, `${sessionId}.jsonl`);
    const header = JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: resolvedCwd
    });
    // Header IDs can differ from filenames. An unindexed subagent, an
    // unrelated session or a concurrent writer may already own this name.
    try {
      fs.writeFileSync(filePath, header + '\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`SESSION_FILE_EXISTS: 已有同名会话文件，原文件已保留 (${filePath})`, { cause: error });
      }
      throw error;
    }
    this.scanningList?.seen.add(filePath);
    this.invalidateFileCache(filePath, sessionId);
    return filePath;
  }

  ensureSessionFile(sessionId: string, cwd: string): string {
    const existing = this.findSessionFile(sessionId);
    if (existing) return existing;
    return this.createSessionFile(sessionId, cwd);
  }
}
