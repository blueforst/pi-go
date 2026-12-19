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

  private collectJsonlFiles(dir: string, out: string[], depth = 0): void {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        this.collectJsonlFiles(full, out, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }

  listSessions(workspaces: WorkspaceRecord[], runningSessionIds: Set<string>): SessionSummary[] {
    const files: string[] = [];
    this.collectJsonlFiles(this.sessionsRoot, files);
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
          preview
        });
      } catch {
        // Ignore unreadable or half-written session files
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  readSessionEntries(sessionId: string): ParsedSessionEntry[] {
    const files: string[] = [];
    this.collectJsonlFiles(this.sessionsRoot, files);
    const match = files.find((f) => path.basename(f, '.jsonl') === sessionId);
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

  ensureSessionFile(sessionId: string, cwd: string): string {
    const safeDir = path.join(this.sessionsRoot, cwd.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(-48) || 'default');
    fs.mkdirSync(safeDir, { recursive: true });
    const filePath = path.join(safeDir, `${sessionId}.jsonl`);
    if (!fs.existsSync(filePath)) {
      const header = JSON.stringify({
        type: 'session',
        version: 3,
        id: sessionId,
        timestamp: new Date().toISOString(),
        cwd
      });
      fs.writeFileSync(filePath, header + '\n', 'utf8');
    }
    return filePath;
  }
}
