import type { TurnUsage, ChatStep, ChatTurn } from './types';
import { computeToolEditStats, deriveChangedFilesFromSteps, formatEditDiff } from '../lib/toolSteps';

export function extractTextContent(content: unknown): { text: string; thinking?: string } {
  if (typeof content === 'string') return { text: content };
  if (!Array.isArray(content)) return { text: '' };
  const texts: string[] = [];
  const thinks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
    if (p.type === 'thinking' && typeof p.thinking === 'string') thinks.push(p.thinking);
  }
  return {
    text: texts.join('\n'),
    ...(thinks.length ? { thinking: thinks.join('\n') } : {})
  };
}

export function classifyToolKind(toolName: string): ChatStep['kind'] {
  const n = toolName.toLowerCase();
  if (n.includes('read') || n.includes('grep') || n.includes('find') || n.includes('ls') || n.includes('search')) return 'read';
  if (n.includes('edit') || n.includes('write') || n.includes('patch') || n.includes('replace')) return 'edit';
  return 'run';
}

export function summarizeToolArgs(
  toolName: string,
  args: unknown
): { label: string; detail?: string; diff?: string; filePath?: string } {
  if (!args || typeof args !== 'object') {
    return { label: toolName };
  }
  const edit = computeToolEditStats(toolName, args);
  const obj = args as Record<string, unknown>;
  const target =
    typeof obj.path === 'string'
      ? obj.path
      : typeof obj.file === 'string'
        ? obj.file
        : typeof obj.command === 'string'
          ? obj.command
          : typeof obj.pattern === 'string'
            ? obj.pattern
            : '';
  const detail = JSON.stringify(obj, null, 2).slice(0, 4000);
  return {
    label: target ? `${toolName} · ${target.slice(0, 72)}` : toolName,
    detail,
    ...(edit ? { diff: formatEditDiff(edit), filePath: edit.path } : {})
  };
}

export function parseRawUsage(raw: unknown): TurnUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: number | { total?: number; input?: number; output?: number };
  };
  const input = Number(u.input ?? 0) || 0;
  const output = Number(u.output ?? 0) || 0;
  const cacheRead = Number(u.cacheRead ?? 0) || 0;
  const cacheWrite = Number(u.cacheWrite ?? 0) || 0;
  const totalTokens = Number(u.totalTokens ?? input + output + cacheRead + cacheWrite) || input + output;
  const cost =
    typeof u.cost === 'number'
      ? u.cost
      : typeof u.cost === 'object' && u.cost
        ? Number(u.cost.total ?? (u.cost.input ?? 0) + (u.cost.output ?? 0)) || 0
        : 0;
  if (input === 0 && output === 0 && totalTokens === 0) return undefined;
  return {
    input,
    output,
    ...(cacheRead > 0 ? { cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    totalTokens,
    ...(cost > 0 ? { cost } : {})
  };
}

function parseEntryTs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return undefined;
}

export function parseSessionEntries(
  entries: ReadonlyArray<Record<string, unknown> | null | undefined>,
  opts?: {
    idPrefix?: string;
    turnRanges?: Array<{ start: number; end: number }>;
    startEntryIndex?: number;
    endEntryIndex?: number;
  }
): {
  turns: ChatTurn[];
  compactionCount: number;
} {
  const turns: ChatTurn[] = [];
  let current: ChatTurn | null = null;
  let seq = 1;
  let userTurnIdx = 0;
  let compactionCount = 0;
  const prefix = opts?.idPrefix ? `${opts.idPrefix}-` : '';
  const usedIds = new Set<string>();
  const nextTurnId = (entryId: unknown): string => {
    const raw = typeof entryId === 'string' && entryId.trim() ? `t-${entryId.trim()}` : `t-${prefix}${seq++}`;
    let id = raw;
    while (usedIds.has(id)) id = `${raw}-${seq++}`;
    usedIds.add(id);
    return id;
  };

  // Pi retains failed attempts in the raw JSONL and records their omission
  // with a later context_edit. Preserve real final errors and the raw offsets.
  const omitted = new Set<string>();
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.type !== 'context_edit' || typeof e.targetId !== 'string') continue;
    if (e.replacement === null) omitted.add(e.targetId);
    else omitted.delete(e.targetId);
  }
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'compaction') {
      compactionCount += 1;
      continue;
    }
    if (e.type !== 'message') continue;
    const msg = e.message as Record<string, unknown> | undefined;
    if (!msg) continue;
    const role = String(msg.role || '');
    if (role === 'assistant' && msg.stopReason === 'error' && typeof e.id === 'string' && omitted.has(e.id)) continue;
    const entryTs = parseEntryTs(e.timestamp) ?? parseEntryTs(msg.timestamp);
    const { text, thinking } = extractTextContent(msg.content);
    if (role === 'user') {
      const range = opts?.turnRanges?.[userTurnIdx++];
      const userEntryId = typeof e.id === 'string' && e.id.trim() ? e.id.trim() : undefined;
      current = {
        id: nextTurnId(e.id),
        ...(userEntryId ? { userEntryId } : {}),
        userText: text,
        steps: [],
        reply: '',
        stats: '',
        ...(entryTs ? { startedAt: entryTs } : {}),
        changedFiles: [],
        ...(range ? { entryStart: range.start, entryEnd: range.end } : {})
      };
      turns.push(current);
    } else if (role === 'assistant') {
      if (!current) {
        const leadStart = typeof opts?.startEntryIndex === 'number' ? opts.startEntryIndex : undefined;
        const leadEnd =
          opts?.turnRanges?.[0]?.start ??
          (typeof opts?.endEntryIndex === 'number' ? opts.endEntryIndex : undefined);
        current = {
          id: nextTurnId(e.id),
          userText: '',
          steps: [],
          reply: '',
          stats: '',
          ...(entryTs ? { startedAt: entryTs } : {}),
          changedFiles: [],
          ...(leadStart !== undefined ? { entryStart: leadStart } : {}),
          ...(leadEnd !== undefined ? { entryEnd: leadEnd } : {})
        };
        turns.push(current);
      }
      if (thinking) current.thinking = current.thinking ? `${current.thinking}\n${thinking}` : thinking;
      if (text) current.reply = current.reply ? `${current.reply}\n\n${text}` : text;

      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          if (p.type === 'toolCall' || p.type === 'tool_use') {
            const toolName = String(p.name || p.toolName || 'tool');
            const rawCallId = p.id ?? p.toolCallId ?? p.callId;
            const toolCallId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
            const summary = summarizeToolArgs(toolName, p.arguments ?? p.input);
            current.steps.push({
              kind: classifyToolKind(toolName),
              toolName,
              ...(toolCallId ? { toolCallId } : {}),
              text: summary.label,
              detail: summary.detail,
              ...(summary.diff ? { diff: summary.diff } : {}),
              ...(summary.filePath ? { filePath: summary.filePath } : {}),
              running: false
            });
          }
        }
      }

      if (current.startedAt && entryTs && entryTs > current.startedAt) {
        const dur = entryTs - current.startedAt;
        if (dur <= 30 * 60 * 1000) {
          current.durationMs = Math.max(100, dur);
        }
      }

      const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : '';
      const errMsg = typeof msg.errorMessage === 'string' ? msg.errorMessage : '';
      if (stopReason === 'error' && errMsg) {
        current.reply = current.reply
          ? `${current.reply}\n\n> **模型调用失败**：\`${errMsg}\``
          : `> **模型调用失败**\n>\n> \`${errMsg}\``;
        current.stats = '调用失败';
      } else {
        const parsed = parseRawUsage(msg.usage);
        if (parsed) {
          current.usage = parsed;
          if (parsed.output > 0 && current.durationMs && current.durationMs > 0) {
            current.tps = Number((parsed.output / (current.durationMs / 1000)).toFixed(1));
          }
          current.stats = `${parsed.input} in · ${parsed.output} out${current.tps ? ` · ${current.tps} tok/s` : ''}`;
        }
      }
    } else if (role === 'toolResult' && current && current.steps.length > 0) {
      const rawCallId = msg.toolCallId ?? msg.tool_use_id ?? msg.callId;
      const callId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
      const rawToolName = msg.toolName ?? msg.name;
      const toolName = typeof rawToolName === 'string' && rawToolName.trim() ? rawToolName.trim() : undefined;
      const idx = findMatchingStepIndex(current.steps, callId, toolName, false);
      if (idx >= 0) {
        const targetStep = current.steps[idx]!;
        if (!targetStep.resultApplied) {
          const isErr = Boolean(msg.isError);
          const outSnippet = text.trim().slice(0, 1200);
          targetStep.isError = isErr;
          targetStep.resultApplied = true;
          if (outSnippet) {
            targetStep.detail = targetStep.detail ? `${targetStep.detail}\n\n--- 输出 ---\n${outSnippet}` : outSnippet;
          }
        }
      }
    }
  }
  for (const t of turns) {
    if (t.changedFiles.length === 0 && t.steps.length > 0) t.changedFiles = deriveChangedFilesFromSteps(t.steps);
  }
  return { turns, compactionCount };
}

export function findMatchingStepIndex(
  steps: ChatStep[],
  toolCallId?: string,
  toolName?: string,
  preferRunning = true
): number {
  if (toolCallId) {
    return steps.findIndex((st) => st.toolCallId === toolCallId);
  }
  // Legacy fallback (no toolCallId): only match when target ownership is unambiguous (unique candidate)
  const unresolvedIndices: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]!;
    if (st.resultApplied) continue;
    if (preferRunning && !st.running) continue;
    if (toolName && st.toolName && st.toolName !== toolName) continue;
    unresolvedIndices.push(i);
  }
  if (unresolvedIndices.length === 1) return unresolvedIndices[0]!;
  if (preferRunning && unresolvedIndices.length === 0) {
    const anyUnresolved: number[] = [];
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i]!;
      if (st.resultApplied) continue;
      if (toolName && st.toolName && st.toolName !== toolName) continue;
      anyUnresolved.push(i);
    }
    if (anyUnresolved.length === 1) return anyUnresolved[0]!;
  }
  return -1;
}
