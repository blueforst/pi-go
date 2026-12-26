import type { ChangedFileItem, ChatStep, ChatTurn } from '../store/types';

/**
 * Pure helpers that turn raw Pi tool-call arguments / step details into
 * presentation data: per-file edit stats, per-turn changed-file summaries and
 * a structured view of a step's (possibly truncated) argument JSON + output.
 */

export interface ToolEditStats {
  path: string;
  add: number;
  del: number;
  created?: boolean;
}

const OUTPUT_SEPARATOR = '\n\n--- 输出 ---\n';

function countLines(text: string): number {
  if (!text) return 0;
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmed ? trimmed.split('\n').length : 0;
}

function lineDiffCounts(oldText: string, newText: string): { add: number; del: number } {
  const a = oldText ? oldText.split('\n') : [];
  const b = newText ? newText.split('\n') : [];
  // Strip common prefix/suffix lines, then treat the middle as replaced.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  return { add: Math.max(0, endB - start + 1), del: Math.max(0, endA - start + 1) };
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

/** Edit statistics for file-mutating tools (write / edit / multi-edit style args). */
export function computeToolEditStats(toolName: string, args: unknown): ToolEditStats | null {
  if (!args || typeof args !== 'object') return null;
  const n = toolName.toLowerCase();
  const isMutating = n.includes('edit') || n.includes('write') || n.includes('patch') || n.includes('replace');
  if (!isMutating) return null;
  const obj = args as Record<string, unknown>;
  const path = pickString(obj, 'path', 'file_path', 'filePath', 'file');
  if (!path) return null;

  const content = pickString(obj, 'content', 'text', 'contents');
  if (n.includes('write') && content !== undefined) {
    return { path, add: countLines(content), del: 0 };
  }

  let add = 0;
  let del = 0;
  let found = false;
  const oldText = pickString(obj, 'oldText', 'old_text', 'old_string', 'oldString');
  const newText = pickString(obj, 'newText', 'new_text', 'new_string', 'newString');
  if (oldText !== undefined || newText !== undefined) {
    const d = lineDiffCounts(oldText ?? '', newText ?? '');
    add += d.add;
    del += d.del;
    found = true;
  }
  const edits = obj.edits;
  if (Array.isArray(edits)) {
    for (const e of edits) {
      if (!e || typeof e !== 'object') continue;
      const eo = e as Record<string, unknown>;
      const d = lineDiffCounts(
        pickString(eo, 'oldText', 'old_text', 'old_string', 'oldString') ?? '',
        pickString(eo, 'newText', 'new_text', 'new_string', 'newString') ?? ''
      );
      add += d.add;
      del += d.del;
      found = true;
    }
  }
  if (!found && content !== undefined) {
    return { path, add: countLines(content), del: 0 };
  }
  return { path, add, del };
}

export function formatEditDiff(stats: Pick<ToolEditStats, 'add' | 'del'>): string {
  return `+${stats.add} -${stats.del}`;
}

function splitPath(p: string): { name: string; dir: string } {
  const norm = p.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  if (idx < 0) return { name: norm, dir: '' };
  return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) };
}

/** Aggregate successful file-mutating steps of a turn into a changed-file list. */
export function deriveChangedFilesFromSteps(steps: ChatStep[]): ChangedFileItem[] {
  const byPath = new Map<string, { add: number; del: number }>();
  for (const st of steps) {
    if (st.kind !== 'edit' || st.running || st.isError || !st.filePath) continue;
    const m = /^\+(\d+)\s+-(\d+)$/.exec(st.diff ?? '');
    const add = m ? Number(m[1]) : 0;
    const del = m ? Number(m[2]) : 0;
    const prev = byPath.get(st.filePath);
    if (prev) {
      prev.add += add;
      prev.del += del;
    } else {
      byPath.set(st.filePath, { add, del });
    }
  }
  return Array.from(byPath, ([path, s]) => ({
    ...splitPath(path), path, add: `+${s.add}`, del: `-${s.del}`
  }));
}

/** Count every distinct path in loaded turns, aggregating line totals only
 * for the bounded preview exposed to overview widgets. */
export function summarizeChangedFiles(turns: readonly Pick<ChatTurn, 'changedFiles'>[]) {
  const paths = new Set<string>();
  const preview = new Map<string, { name: string; dir: string; add: number; del: number }>();
  for (const turn of turns) {
    for (const file of turn.changedFiles) {
      paths.add(file.path);
      let item = preview.get(file.path);
      if (!item) {
        if (preview.size >= 40) continue;
        item = { name: file.name, dir: file.dir, add: 0, del: 0 };
        preview.set(file.path, item);
      }
      item.add += Number(file.add) || 0;
      item.del += Math.abs(Number(file.del)) || 0;
    }
  }
  const changedFiles = Array.from(preview, ([path, file]) => ({
    path, name: file.name, dir: file.dir, add: `+${file.add}`, del: `-${file.del}`
  }));
  return { changedFileCount: paths.size, changedFiles };
}

export interface ParsedStepDetail {
  /** Parsed argument object when the JSON was complete. */
  args: Record<string, unknown> | null;
  /** Raw argument text (possibly truncated JSON). */
  argsText: string;
  /** Tool output snippet, if any. */
  output: string;
}

export function parseStepDetail(detail: string | undefined): ParsedStepDetail {
  const src = detail ?? '';
  const sepIdx = src.indexOf(OUTPUT_SEPARATOR);
  let argsText = sepIdx >= 0 ? src.slice(0, sepIdx) : src;
  let output = sepIdx >= 0 ? src.slice(sepIdx + OUTPUT_SEPARATOR.length) : '';
  let args: Record<string, unknown> | null = null;
  const trimmed = argsText.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      args = null;
    }
  } else if (sepIdx < 0) {
    // Detail without an args block is pure output.
    output = argsText;
    argsText = '';
  }
  return { args, argsText, output };
}

/** Best-effort extraction of a string field from possibly truncated JSON text. */
export function extractJsonStringField(text: string, key: string): string | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("|$)`);
  const m = re.exec(text);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1]!.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
}

const EXT_LANG: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js', py: 'python', rs: 'rust', go: 'go',
  java: 'java', kt: 'kotlin', rb: 'ruby', sh: 'bash', bash: 'bash', zsh: 'bash', json: 'json', md: 'markdown',
  css: 'css', html: 'html', yml: 'yaml', yaml: 'yaml', toml: 'toml', sql: 'sql', c: 'c', h: 'c', cpp: 'cpp',
  swift: 'swift', vue: 'vue'
};

export function langFromPath(p: string | undefined): string {
  if (!p) return 'text';
  const ext = p.split('.').pop()?.toLowerCase() ?? '';
  return EXT_LANG[ext] ?? 'text';
}
