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

export class ReadOnlySessionIndexer {
  readonly sessionsRoot: string;

  constructor(sessionsRoot?: string) {
    this.sessionsRoot =
      sessionsRoot ||
      process.env.PI_SESSIONS_DIR ||
      path.join(os.homedir(), '.pi', 'agent', 'sessions');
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
    const summaries: SessionSummary[] = [];

    for (const file of files) {
      try {
        const stat = fs.statSync(file);
        const buf = fs.readFileSync(file);
        const lines = splitJsonlBuffer0x0A(buf);
        if (lines.length === 0) continue;

        let id = path.basename(file, '.jsonl');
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

        // Hide internal subagent sessions from user sidebar
        if (isSubagent) continue;

        const ws = workspaces.find((w) => cwd && path.resolve(w.path) === path.resolve(cwd));
        summaries.push({
          id,
          workspaceId: ws?.id ?? 'unassigned',
          workspacePath: cwd || ws?.path || '',
          title: title || '未命名对话',
          updatedAt: stat.mtime.toISOString(),
          messageCount,
          running: runningSessionIds.has(id),
          model,
          preview,
          sizeBytes: stat.size
        });
      } catch {
        // Ignore unreadable or half-written session files
      }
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
        const lines = splitJsonlBuffer0x0A(fs.readFileSync(absPath));
        for (const line of lines.slice(0, 8)) {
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
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') {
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
      return { status: 'deleted', filePath: targetResolved };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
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
  } {
    const entries = this.readSessionEntries(sessionId);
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

    const nodes = rawNodes.map((n, idx) => {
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

    return {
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
      }
    };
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
    return filePath;
  }

  ensureSessionFile(sessionId: string, cwd: string): string {
    const existing = this.findSessionFile(sessionId);
    if (existing) return existing;
    return this.createSessionFile(sessionId, cwd);
  }
}
