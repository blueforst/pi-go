import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionSummary, WorkspaceRecord } from '@pi-go/protocol';

/**
 * Strict byte-0x0A JSONL line splitter (Magic Context guardrail §4.4).
 * Never uses Node readline, which wrongly splits on Unicode U+2028/U+2029 inside JSON strings.
 */
export class LineSplitter0x0A {
  private remainder: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    const combined = this.remainder.length > 0 ? Buffer.concat([this.remainder, chunk]) : chunk;
    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < combined.length; i++) {
      if (combined[i] === 0x0a) {
        let end = i;
        if (end > start && combined[end - 1] === 0x0d) {
          end -= 1;
        }
        if (end > start) {
          lines.push(combined.subarray(start, end).toString('utf8'));
        }
        start = i + 1;
      }
    }
    this.remainder = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    return lines;
  }

  flush(): string[] {
    if (this.remainder.length === 0) return [];
    const line = this.remainder.toString('utf8').replace(/\r$/, '');
    this.remainder = Buffer.alloc(0);
    return line.length > 0 ? [line] : [];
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
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
  };
  [key: string]: unknown;
}

export interface ResolvedSessionFile {
  filePath: string;
  id: string;
  cwd?: string;
  hasHeaderId: boolean;
}

export type SessionFileLookupResult =
  | { status: 'found'; match: ResolvedSessionFile }
  | { status: 'not_found' }
  | { status: 'conflict'; matches: ResolvedSessionFile[] }
  | { status: 'unreadable'; unreadablePaths: string[]; matches: ResolvedSessionFile[]; error: string };

export type DeleteSessionFileResult =
  | { status: 'deleted'; filePath: string }
  | { status: 'not_found' }
  | { status: 'conflict'; paths: string[] }
  | { status: 'io_error'; filePath: string; error: string; retryable?: boolean; unreadablePaths?: string[] };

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

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
        texts.push((part as { text: string }).text);
      }
    }
    return texts.join('\n');
  }
  return '';
}

export interface SessionEntriesPage {
  entries: ParsedSessionEntry[];
  totalEntries: number;
  startEntryIndex: number;
  endEntryIndex: number;
  hasMore: boolean;
  totalTurns: number;
  totalCompactions: number;
}

interface CachedHeaderInfo {
  sig: string;
  headerId?: string;
  headerCwd?: string;
  isSubagent: boolean;
}

interface CachedSummaryInfo {
  sig: string;
  id: string;
  cwd: string;
  title: string;
  model?: string;
  preview: string;
  messageCount: number;
  isSubagent: boolean;
  updatedAt: string;
  sizeBytes: number;
}

interface CachedTreeInfo {
  sig: string;
  result: ReturnType<ReadOnlySessionIndexer['buildSessionTree']>;
}

const MAX_HEADER_CACHE = 2048;
const MAX_SUMMARY_CACHE = 2048;
const MAX_TREE_CACHE = 64;
const MAX_TREE_NODES = 400;
const COMPACT_TOOL_TEXT_LIMIT = 2400;
const COMPACT_TOOL_ARG_STRING_LIMIT = 2400;

function statSignature(stat: fs.Stats): string {
  return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.mode}`;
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

/**
 * Read only the leading lines of a JSONL session file without loading the entire
 * multi-MB history into memory. Throws EACCES/ENOENT just like readFileSync.
 */
function readLeadingJsonlLines(absPath: string, maxLines = 8): string[] {
  const fd = fs.openSync(absPath, 'r');
  try {
    let chunkSize = 8192;
    let offset = 0;
    const parts: Buffer[] = [];
    let newlineCount = 0;
    const maxBytes = 256 * 1024;

    while (offset < maxBytes) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, offset);
      if (bytesRead <= 0) break;
      const slice = bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead);
      parts.push(slice);
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === 0x0a) newlineCount += 1;
      }
      offset += bytesRead;
      if (newlineCount >= maxLines || bytesRead < chunkSize) break;
      chunkSize = Math.min(chunkSize * 2, 65536);
    }
    if (parts.length === 0) return [];
    const combined = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    return splitJsonlBuffer0x0A(combined).slice(0, maxLines);
  } finally {
    fs.closeSync(fd);
  }
}

function compactToolArgValue(val: unknown): unknown {
  if (typeof val === 'string') {
    if (val.length > COMPACT_TOOL_ARG_STRING_LIMIT) {
      return `${val.slice(0, COMPACT_TOOL_ARG_STRING_LIMIT)}\n… (truncated ${val.length - COMPACT_TOOL_ARG_STRING_LIMIT} chars)`;
    }
    return val;
  }
  if (Array.isArray(val)) {
    let changed = false;
    const next = val.map((item) => {
      const c = compactToolArgValue(item);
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
      const c = compactToolArgValue(v);
      if (c !== v) changed = true;
      out[k] = c;
    }
    return changed ? out : val;
  }
  return val;
}

function compactSessionEntry(entry: ParsedSessionEntry): ParsedSessionEntry {
  if (entry.type !== 'message' || !entry.message) return entry;
  const role = entry.message.role;
  const content = entry.message.content;

  if (role === 'toolResult') {
    if (typeof content === 'string') {
      if (content.length <= COMPACT_TOOL_TEXT_LIMIT) return entry;
      return {
        ...entry,
        message: {
          ...entry.message,
          content: `${content.slice(0, COMPACT_TOOL_TEXT_LIMIT)}\n… (truncated ${content.length - COMPACT_TOOL_TEXT_LIMIT} chars)`
        }
      };
    }
    if (Array.isArray(content)) {
      let changed = false;
      const nextParts = content.map((part) => {
        if (!part || typeof part !== 'object') return part;
        const p = part as Record<string, unknown>;
        if (typeof p.text === 'string' && p.text.length > COMPACT_TOOL_TEXT_LIMIT) {
          changed = true;
          return {
            ...p,
            text: `${p.text.slice(0, COMPACT_TOOL_TEXT_LIMIT)}\n… (truncated ${p.text.length - COMPACT_TOOL_TEXT_LIMIT} chars)`
          };
        }
        if (typeof p.data === 'string' && p.data.length > 4096) {
          changed = true;
          return {
            ...p,
            data: `[omitted binary payload: ${p.data.length} chars]`
          };
        }
        return part;
      });
      if (!changed) return entry;
      return {
        ...entry,
        message: {
          ...entry.message,
          content: nextParts
        }
      };
    }
    return entry;
  }

  if (role === 'assistant' && Array.isArray(content)) {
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
      }
      return part;
    });
    if (!changed) return entry;
    return {
      ...entry,
      message: {
        ...entry.message,
        content: nextParts
      }
    };
  }

  return entry;
}

export class ReadOnlySessionIndexer {
  readonly sessionsRoot: string;
  private readonly headerCache = new Map<string, CachedHeaderInfo>();
  private readonly summaryCache = new Map<string, CachedSummaryInfo>();
  private readonly treeCache = new Map<string, CachedTreeInfo>();

  constructor(sessionsRoot?: string) {
    this.sessionsRoot =
      sessionsRoot ||
      process.env.PI_SESSIONS_DIR ||
      path.join(os.homedir(), '.pi', 'agent', 'sessions');
  }

  private invalidateFileCache(absPath: string): void {
    const resolved = path.resolve(absPath);
    this.headerCache.delete(resolved);
    this.summaryCache.delete(resolved);
    this.treeCache.delete(resolved);
  }

  private collectJsonlFiles(
    dir: string,
    out: string[],
    unreadable: Array<{ path: string; error: string }>,
    depth = 0
  ): void {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return;
      unreadable.push({
        path: path.resolve(dir),
        error: err instanceof Error ? err.message : String(err)
      });
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        this.collectJsonlFiles(full, out, unreadable, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }

  listSessions(workspaces: WorkspaceRecord[], runningSessionIds: Set<string>): SessionSummary[] {
    const files: string[] = [];
    const unreadable: Array<{ path: string; error: string }> = [];
    this.collectJsonlFiles(this.sessionsRoot, files, unreadable);
    const livePaths = new Set<string>();
    const summaries: SessionSummary[] = [];

    for (const file of files) {
      const absPath = path.resolve(file);
      livePaths.add(absPath);
      try {
        const stat = fs.statSync(absPath);
        const sig = statSignature(stat);
        let cached = this.summaryCache.get(absPath);

        if (!cached || cached.sig !== sig) {
          const buf = fs.readFileSync(absPath);
          const lines = splitJsonlBuffer0x0A(buf);
          if (lines.length === 0) continue;

          let id = path.basename(absPath, '.jsonl');
          let cwd = '';
          let title = '';
          let model: string | undefined;
          let preview = '';
          let messageCount = 0;
          let isSubagent = false;

          for (const line of lines) {
            let entry: ParsedSessionEntry;
            try {
              entry = JSON.parse(line) as ParsedSessionEntry;
            } catch {
              continue;
            }
            if (entry.type === 'session') {
              if (entry.id) id = entry.id;
              if (entry.cwd) cwd = entry.cwd;
              if (entry.isSubagent) isSubagent = true;
            } else if (entry.type === 'session_info' && entry.name) {
              title = entry.name;
            } else if (entry.type === 'message' && entry.message) {
              messageCount += 1;
              const txt = extractTextFromContent(entry.message.content).trim();
              if (!title && entry.message.role === 'user' && txt) {
                title = txt.slice(0, 48);
              }
              if (txt) preview = txt.slice(0, 120);
              if (entry.message.model) model = entry.message.model;
            }
          }

          cached = {
            sig,
            id,
            cwd,
            title: title || '未命名对话',
            model,
            preview,
            messageCount,
            isSubagent,
            updatedAt: stat.mtime.toISOString(),
            sizeBytes: stat.size
          };
          setBounded(this.summaryCache, absPath, cached, MAX_SUMMARY_CACHE);
          setBounded(
            this.headerCache,
            absPath,
            {
              sig,
              headerId: cached.id !== path.basename(absPath, '.jsonl') ? cached.id : undefined,
              headerCwd: cached.cwd || undefined,
              isSubagent: cached.isSubagent
            },
            MAX_HEADER_CACHE
          );
        }

        // Hide internal subagent sessions from user sidebar
        if (cached.isSubagent) continue;

        const ws = workspaces.find((w) => cached.cwd && path.resolve(w.path) === path.resolve(cached.cwd));
        summaries.push({
          id: cached.id,
          workspaceId: ws?.id ?? 'unassigned',
          workspacePath: cached.cwd || ws?.path || '',
          title: cached.title,
          updatedAt: cached.updatedAt,
          messageCount: cached.messageCount,
          running: runningSessionIds.has(cached.id),
          model: cached.model,
          preview: cached.preview,
          sizeBytes: cached.sizeBytes
        });
      } catch {
        // Ignore unreadable or half-written session files
      }
    }

    // Prune deleted files from caches
    for (const key of this.summaryCache.keys()) {
      if (!livePaths.has(key)) this.summaryCache.delete(key);
    }
    for (const key of this.headerCache.keys()) {
      if (!livePaths.has(key)) this.headerCache.delete(key);
    }
    for (const key of this.treeCache.keys()) {
      if (!livePaths.has(key)) this.treeCache.delete(key);
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  resolveSessionFile(sessionId: string): SessionFileLookupResult {
    const files: string[] = [];
    const unreadable: Array<{ path: string; error: string }> = [];
    this.collectJsonlFiles(this.sessionsRoot, files, unreadable);
    const seen = new Set<string>();
    const matches: ResolvedSessionFile[] = [];

    for (const f of files) {
      const absPath = path.resolve(f);
      if (seen.has(absPath)) continue;
      seen.add(absPath);

      const base = path.basename(absPath, '.jsonl');
      let headerId: string | undefined;
      let headerCwd: string | undefined;
      let isSubagent = false;

      try {
        const stat = fs.statSync(absPath);
        const sig = statSignature(stat);
        const cached = this.headerCache.get(absPath);
        if (cached && cached.sig === sig) {
          headerId = cached.headerId;
          headerCwd = cached.headerCwd;
          isSubagent = cached.isSubagent;
        } else {
          const lines = readLeadingJsonlLines(absPath, 8);
          for (const line of lines) {
            let entry: ParsedSessionEntry;
            try {
              entry = JSON.parse(line) as ParsedSessionEntry;
            } catch {
              continue;
            }
            if (entry.type === 'session') {
              if (typeof entry.id === 'string' && entry.id) headerId = entry.id;
              if (typeof entry.cwd === 'string' && entry.cwd) headerCwd = entry.cwd;
              if (entry.isSubagent) isSubagent = true;
              break;
            }
          }
          setBounded(
            this.headerCache,
            absPath,
            { sig, headerId, headerCwd, isSubagent },
            MAX_HEADER_CACHE
          );
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
          this.invalidateFileCache(absPath);
          continue;
        }
        unreadable.push({
          path: absPath,
          error: err instanceof Error ? err.message : String(err)
        });
        continue;
      }

      if (isSubagent) continue;
      const isMatch = headerId ? headerId === sessionId : base === sessionId;
      if (isMatch) {
        matches.push({
          filePath: absPath,
          id: headerId || base,
          cwd: headerCwd,
          hasHeaderId: Boolean(headerId)
        });
      }
    }

    if (matches.length > 1) {
      matches.sort((a, b) => a.filePath.localeCompare(b.filePath));
      return { status: 'conflict', matches };
    }
    if (unreadable.length > 0) {
      const unreadablePaths = [...new Set(unreadable.map((u) => u.path))].sort();
      return {
        status: 'unreadable',
        unreadablePaths,
        matches,
        error: unreadable[0]!.error
      };
    }
    if (matches.length === 0) return { status: 'not_found' };
    return { status: 'found', match: matches[0]! };
  }

  findSessionFile(sessionId: string): string | null {
    const res = this.resolveSessionFile(sessionId);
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
      this.invalidateFileCache(targetResolved);
      return { status: 'deleted', filePath: targetResolved };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.invalidateFileCache(targetResolved);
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
      fs.appendFileSync(match, line + '\n', 'utf8');
      this.invalidateFileCache(match);
      return true;
    } catch {
      return false;
    }
  }

  readSessionEntries(sessionId: string): ParsedSessionEntry[] {
    const match = this.findSessionFile(sessionId);
    if (!match) return [];
    const lines = splitJsonlBuffer0x0A(fs.readFileSync(match));
    const entries: ParsedSessionEntry[] = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as ParsedSessionEntry);
      } catch {
        // skip corrupted line
      }
    }
    return entries;
  }

  readSessionPage(
    sessionId: string,
    opts?: {
      tailTurns?: number;
      beforeEntryIndex?: number;
      compactToolResults?: boolean;
    }
  ): SessionEntriesPage {
    const match = this.findSessionFile(sessionId);
    if (!match) {
      return {
        entries: [],
        totalEntries: 0,
        startEntryIndex: 0,
        endEntryIndex: 0,
        hasMore: false,
        totalTurns: 0,
        totalCompactions: 0
      };
    }
    const rawLines = splitJsonlBuffer0x0A(fs.readFileSync(match));
    const totalEntries = rawLines.length;
    const turnStarts: number[] = [];
    let totalCompactions = 0;

    // Fast lightweight scan to locate user-turn boundaries & compaction count without full JSON.parse of giant tool payloads
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i]!;
      if (line.includes('"compaction"')) {
        try {
          const parsed = JSON.parse(line) as ParsedSessionEntry;
          if (parsed.type === 'compaction') totalCompactions += 1;
        } catch {}
        continue;
      }
      if (line.includes('"role":"user"') || line.includes('"role": "user"')) {
        try {
          const parsed = JSON.parse(line) as ParsedSessionEntry;
          if (parsed.type === 'message' && parsed.message?.role === 'user') {
            turnStarts.push(i);
          }
        } catch {}
      }
    }

    const rawEnd =
      typeof opts?.beforeEntryIndex === 'number' && Number.isFinite(opts.beforeEntryIndex)
        ? Math.max(0, Math.min(totalEntries, Math.floor(opts.beforeEntryIndex)))
        : totalEntries;
    const tailTurns =
      typeof opts?.tailTurns === 'number' && Number.isFinite(opts.tailTurns) && opts.tailTurns > 0
        ? Math.floor(opts.tailTurns)
        : 0;

    let startEntryIndex = 0;
    if (tailTurns > 0 && rawEnd > 0) {
      const eligibleStarts = turnStarts.filter((idx) => idx < rawEnd);
      if (eligibleStarts.length > tailTurns) {
        startEntryIndex = eligibleStarts[eligibleStarts.length - tailTurns]!;
      } else {
        startEntryIndex = 0;
      }
    } else if (rawEnd === 0) {
      startEntryIndex = 0;
    }

    const compact = Boolean(opts?.compactToolResults);
    const entries: ParsedSessionEntry[] = [];
    for (let i = startEntryIndex; i < rawEnd; i++) {
      try {
        const parsed = JSON.parse(rawLines[i]!) as ParsedSessionEntry;
        entries.push(compact ? compactSessionEntry(parsed) : parsed);
      } catch {
        // skip corrupted line
      }
    }

    return {
      entries,
      totalEntries,
      startEntryIndex,
      endEntryIndex: rawEnd,
      hasMore: startEntryIndex > 0,
      totalTurns: turnStarts.length,
      totalCompactions
    };
  }

  buildSessionTree(sessionId: string): {
    sessionId: string;
    nodes: Array<{
      id: string;
      parentId?: string;
      type: string;
      role?: string;
      preview: string;
      timestamp?: string;
      model?: string;
      depth: number;
      isLeaf?: boolean;
      usage?: {
        input: number;
        output: number;
        cacheRead?: number;
        cacheWrite?: number;
        totalTokens?: number;
        cost?: number;
      };
    }>;
    usage: {
      totalInput: number;
      totalOutput: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      totalCost: number;
      latestInput: number;
      turnCount: number;
    };
    totalNodes?: number;
    truncated?: boolean;
  } {
    const match = this.findSessionFile(sessionId);
    if (!match) {
      return {
        sessionId,
        nodes: [],
        usage: {
          totalInput: 0,
          totalOutput: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          totalCost: 0,
          latestInput: 0,
          turnCount: 0
        },
        totalNodes: 0,
        truncated: false
      };
    }

    const absPath = path.resolve(match);
    let sig = '';
    try {
      sig = statSignature(fs.statSync(absPath));
      const cached = this.treeCache.get(absPath);
      if (cached && cached.sig === sig && cached.result.sessionId === sessionId) {
        return cached.result;
      }
    } catch {
      // proceed to read
    }

    const lines = splitJsonlBuffer0x0A(fs.readFileSync(absPath));
    const entries: ParsedSessionEntry[] = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as ParsedSessionEntry);
      } catch {
        // skip corrupted line
      }
    }

    let totalInput = 0;
    let totalOutput = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let latestInput = 0;
    let turnCount = 0;

    const rawNodes: Array<{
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
    }> = [];

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.type === 'session' || e.type === 'session_info') continue;
      const nodeId = typeof e.id === 'string' && e.id ? e.id : `entry-${i}`;
      const parentId = typeof e.parentId === 'string' && e.parentId ? e.parentId : undefined;

      if (e.type === 'message' && e.message) {
        const role = e.message.role || 'unknown';
        if (role === 'user') turnCount += 1;
        const text = extractTextFromContent(e.message.content).replace(/\s+/g, ' ').trim();
        const msgObj = e.message as Record<string, unknown>;
        const rawUsage = msgObj.usage as
          | {
              input?: number;
              output?: number;
              cacheRead?: number;
              cacheWrite?: number;
              totalTokens?: number;
              cost?: { total?: number; input?: number; output?: number } | number;
            }
          | undefined;

        let usage:
          | {
              input: number;
              output: number;
              cacheRead?: number;
              cacheWrite?: number;
              totalTokens?: number;
              cost?: number;
            }
          | undefined;

        if (rawUsage && role === 'assistant') {
          const inp = Number(rawUsage.input ?? 0) || 0;
          const out = Number(rawUsage.output ?? 0) || 0;
          const cr = Number(rawUsage.cacheRead ?? 0) || 0;
          const cw = Number(rawUsage.cacheWrite ?? 0) || 0;
          const tot = Number(rawUsage.totalTokens ?? inp + out + cr + cw) || inp + out;
          const costVal =
            typeof rawUsage.cost === 'number'
              ? rawUsage.cost
              : typeof rawUsage.cost === 'object' && rawUsage.cost
                ? Number(rawUsage.cost.total ?? (rawUsage.cost.input ?? 0) + (rawUsage.cost.output ?? 0)) || 0
                : 0;
          totalInput += inp;
          totalOutput += out;
          cacheRead += cr;
          cacheWrite += cw;
          totalTokens += tot;
          totalCost += costVal;
          if (inp > 0) latestInput = inp;
          usage = {
            input: inp,
            output: out,
            ...(cr > 0 ? { cacheRead: cr } : {}),
            ...(cw > 0 ? { cacheWrite: cw } : {}),
            totalTokens: tot,
            ...(costVal > 0 ? { cost: costVal } : {})
          };
        }

        rawNodes.push({
          id: nodeId,
          parentId,
          type: 'message',
          role,
          preview: text ? text.slice(0, 90) : role === 'toolResult' ? '(工具输出)' : '(无文本)',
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
        rawNodes.push({
          id: nodeId,
          parentId,
          type: e.type,
          preview: label,
          timestamp: e.timestamp
        });
      }
    }

    const parentSet = new Set(rawNodes.map((n) => n.parentId).filter((x): x is string => Boolean(x)));
    const depthById = new Map<string, number>();
    const childrenMap = new Map<string, number>();
    for (const n of rawNodes) {
      if (n.parentId) {
        childrenMap.set(n.parentId, (childrenMap.get(n.parentId) ?? 0) + 1);
      }
    }

    const allNodes = rawNodes.map((n, idx) => {
      let depth = 0;
      if (n.parentId && depthById.has(n.parentId)) {
        const parentDepth = depthById.get(n.parentId)!;
        const siblings = childrenMap.get(n.parentId) ?? 1;
        depth = siblings > 1 ? Math.min(parentDepth + 1, 5) : parentDepth;
      }
      depthById.set(n.id, depth);
      return {
        ...n,
        depth,
        isLeaf: !parentSet.has(n.id) && (idx === rawNodes.length - 1 || rawNodes.length > 0)
      };
    });

    const truncated = allNodes.length > MAX_TREE_NODES;
    const nodes = truncated ? allNodes.slice(-MAX_TREE_NODES) : allNodes;

    const result = {
      sessionId,
      nodes,
      usage: {
        totalInput,
        totalOutput,
        cacheRead,
        cacheWrite,
        totalTokens,
        totalCost,
        latestInput,
        turnCount
      },
      totalNodes: allNodes.length,
      truncated
    };
    if (sig) {
      setBounded(this.treeCache, absPath, { sig, result }, MAX_TREE_CACHE);
    }
    return result;
  }

  createSessionFile(sessionId: string, cwd: string): string {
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
    const safeDir = path.join(this.sessionsRoot, resolvedCwd.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(-48) || 'default');
    fs.mkdirSync(safeDir, { recursive: true });
    const filePath = path.resolve(safeDir, `${sessionId}.jsonl`);
    const header = JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: resolvedCwd
    });
    fs.writeFileSync(filePath, header + '\n', 'utf8');
    this.invalidateFileCache(filePath);
    return filePath;
  }

  ensureSessionFile(sessionId: string, cwd: string): string {
    const existing = this.findSessionFile(sessionId);
    if (existing) return existing;
    return this.createSessionFile(sessionId, cwd);
  }
}
