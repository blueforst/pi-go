import { isTerminalSessionEvent } from '@pi-go/protocol';
import { deriveChangedFilesFromSteps } from '../lib/toolSteps';
import { classifyToolKind, extractTextContent, findMatchingStepIndex, summarizeToolArgs } from './sessionEntries';
import { appendTurnUsage, settledTurnUsage, turnStats } from './turnUsage';
import type { ChatItem, ChatTurn, SessionEventMessage } from './types';

export const MAX_SEEN_STREAM_IDS = 16;
let liveTurnSeq = 0;

export function newLiveTurnId() {
  return `t-${Date.now().toString(36)}-live-${++liveTurnSeq}`;
}

type StreamCursor = Pick<ChatItem, 'lastEventSeq' | 'lastEventStreamId' | 'seenStreamIds'>;
export type StreamDelta = { kind: 'reply' | 'thinking'; text: string };

export function evaluateStreamSeq(
  chat: StreamCursor,
  evSeq: number,
  evStreamId?: string
):
  | { accept: false }
  | {
      accept: true;
      patch: Partial<StreamCursor>;
    } {
  const cleanStreamId = typeof evStreamId === 'string' && evStreamId.trim() ? evStreamId.trim() : undefined;
  const curStreamId = chat.lastEventStreamId;
  const seen = chat.seenStreamIds ?? [];

  if (cleanStreamId) {
    // Reject late events from an already-superseded worker stream instance
    if (seen.includes(cleanStreamId)) {
      return { accept: false };
    }
    if (!curStreamId) {
      // A named worker starts its own sequence, independent of a legacy stream.
      return {
        accept: true,
        patch: {
          lastEventStreamId: cleanStreamId,
          ...(evSeq > 0 ? { lastEventSeq: evSeq } : {})
        }
      };
    }
    if (cleanStreamId !== curStreamId) {
      // New worker stream instance (e.g. respawned after pool eviction or Host restart)
      const nextSeen = [...seen, curStreamId].slice(-MAX_SEEN_STREAM_IDS);
      return {
        accept: true,
        patch: {
          lastEventStreamId: cleanStreamId,
          seenStreamIds: nextSeen,
          lastEventSeq: evSeq > 0 ? evSeq : 0
        }
      };
    }
  }

  // Same stream (or legacy unstreamed events): deduplicate strictly by seq > 0
  if (evSeq > 0 && typeof chat.lastEventSeq === 'number' && evSeq <= chat.lastEventSeq) {
    return { accept: false };
  }
  return {
    accept: true,
    patch: evSeq > 0 ? { lastEventSeq: Math.max(chat.lastEventSeq ?? 0, evSeq) } : {}
  };
}

export function appendStreamDelta(last: ChatTurn, reply: string, thinking: string, firstTokenAt: number): ChatTurn {
  const hasRunningStep = reply.length > 0 && last.steps.some(st => st.running);
  return {
    ...last,
    firstTokenAt: last.firstTokenAt ?? firstTokenAt,
    ...(hasRunningStep ? { steps: last.steps.map(st => st.running ? { ...st, running: false } : st) } : {}),
    ...(reply ? { reply: last.reply + reply } : {}),
    ...(thinking ? { thinking: (last.thinking || '') + thinking } : {})
  };
}

/** Apply one accepted event to the visible history window. Connection,
 * replay and pending user actions remain the responsibility of the store. */
export function applyLiveEvent(
  c: ChatItem, ev: SessionEventMessage['event'], nextSeqPatch: Partial<StreamCursor>, active: boolean,
  delta: StreamDelta | null, readingHistory: boolean
): ChatItem {
  const evType = ev.type;
  if (evType === 'agent_start' && c.status !== 'running') {
    // Local prompts already set status to running. A different device can
    // keep sending while we read, so hold this page and page forward on demand.
    const end = c.turns.at(-1)?.entryEnd;
    const holdPage = readingHistory && c.loaded && c.turns.length && !c.hasNewerTurns &&
      c.historyRequest?.kind !== 'latest' && (end !== undefined || c.totalTurns !== undefined);
    return { ...c, ...nextSeqPatch, status: 'running', awaitingRemoteTurn: true,
      unread: c.unread || !active,
      ...(holdPage ? {
        hasNewerTurns: true, newestEntryIndex: end,
        nextHistoryTurn: end === undefined ? c.totalTurns! + 1 : undefined
      } : {})
    };
  }
  const msg = evType === 'message_start' ? ev.message as Record<string, unknown> | undefined : undefined;
  if (msg?.role === 'user' && c.loaded && !c.hasNewerTurns && c.status === 'running') {
    const text = extractTextContent(msg.content).text;
    const tail = c.turns.at(-1);
    // Local prompts already own a turn. A queued prompt may arrive
    // within the same agent run, after the preceding reply.
    if (text && (c.awaitingRemoteTurn || tail?.reply || tail?.steps.length ||
        (c.queuedMsg === text && tail?.userText !== text))) {
      const turn: ChatTurn = {
        id: newLiveTurnId(), userText: text,
        steps: [], reply: '', stats: '', startedAt: Date.now(), changedFiles: []
      };
      return { ...c, ...nextSeqPatch, awaitingRemoteTurn: undefined,
        queuedMsg: c.queuedMsg === text ? null : c.queuedMsg,
        totalTurns: c.totalTurns === undefined ? undefined : c.totalTurns + 1,
        turns: [...c.turns, turn] };
    }
  }
  // When lower turns are reclaimed while reading history, c.turns.at(-1) is an
  // older historical turn — keep status/compaction/seq accurate without mutating it.
  if (c.awaitingRemoteTurn || c.hasNewerTurns || !c.turns.length) {
    if (isTerminalSessionEvent(ev)) {
      return { ...c, ...nextSeqPatch, status: 'idle', queuedMsg: null };
    }
    if (evType === 'auto_compaction_end' && !ev.aborted) {
      return { ...c, ...nextSeqPatch, compactionCount: (c.compactionCount ?? 0) + 1 };
    }
    return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
  }
  const last = c.turns.at(-1)!;
  const turns = c.turns.slice();

  if (msg?.role === 'assistant' && c.status === 'running') {
    turns[turns.length - 1] = {
      ...last,
      streamingStart: { reply: last.reply.length, thinking: last.thinking?.length ?? 0 },
      pendingModelError: undefined
    };
    return { ...c, ...nextSeqPatch, turns };
  }

  if (delta) {
    turns[turns.length - 1] = appendStreamDelta(
      last, delta.kind === 'reply' ? delta.text : '', delta.kind === 'thinking' ? delta.text : '', Date.now()
    );
    return { ...c, ...nextSeqPatch, turns };
  }

  if (evType === 'message_end') {
    const ended = ev.message as Record<string, unknown> | undefined;
    if (ended?.role === 'assistant') {
      const usage = appendTurnUsage(last.usage, ended.usage);
      const start = last.streamingStart;
      // Some providers finish an assistant message without emitting text deltas.
      const missing = start && last.reply.length === start.reply ? extractTextContent(ended.content).text : '';
      if (usage !== last.usage || missing) {
        turns[turns.length - 1] = {
          ...last, usage,
          // Queued prompts can start another turn before agent_end is emitted.
          ...(usage && usage !== last.usage ? turnStats(usage) : {}),
          ...(missing ? { reply: last.reply + missing } : {})
        };
        return { ...c, ...nextSeqPatch, turns };
      }
    }
  }

  if (evType === 'tool_execution_start') {
    const toolName = String(ev.toolName || ev.name || 'tool');
    const rawCallId = ev.toolCallId ?? ev.callId ?? ev.id;
    const toolCallId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
    const summary = summarizeToolArgs(toolName, ev.args ?? ev.arguments ?? ev.input);
    if (toolCallId && last.steps.some((st) => st.toolCallId === toolCallId)) {
      return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
    }
    turns[turns.length - 1] = {
      ...last,
      steps: [
        ...last.steps,
        {
          kind: classifyToolKind(toolName),
          toolName,
          ...(toolCallId ? { toolCallId } : {}),
          text: summary.label,
          detail: summary.detail,
          ...(summary.diff ? { diff: summary.diff } : {}),
          ...(summary.filePath ? { filePath: summary.filePath } : {}),
          running: true,
          startedAt: Date.now()
        }
      ]
    };
    return { ...c, ...nextSeqPatch, turns };
  }

  if (evType === 'tool_execution_end') {
    const isError = Boolean(ev.isError);
    const rawCallId = ev.toolCallId ?? ev.callId ?? ev.id;
    const toolCallId = typeof rawCallId === 'string' && rawCallId.trim() ? rawCallId.trim() : undefined;
    const toolName =
      typeof ev.toolName === 'string'
        ? ev.toolName
        : typeof ev.name === 'string'
          ? ev.name
          : undefined;
    const rawRes = ev.result;
    let outText = '';
    if (typeof rawRes === 'string') outText = rawRes;
    else if (rawRes && typeof rawRes === 'object') {
      const resObj = rawRes as { content?: unknown };
      outText = resObj.content ? extractTextContent(resObj.content).text : JSON.stringify(rawRes, null, 2);
    }
    const trimmedOut = outText.trim().slice(0, 1200);
    const nextSteps = [...last.steps];
    const idx = findMatchingStepIndex(nextSteps, toolCallId, toolName, true);
    if (idx >= 0) {
      const prev = nextSteps[idx]!;
      if (prev.resultApplied) {
        return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
      }
      nextSteps[idx] = {
        ...prev,
        running: false,
        resultApplied: true,
        isError,
        ...(prev.startedAt ? { durationMs: Math.max(1, Date.now() - prev.startedAt) } : {}),
        ...(trimmedOut
          ? { detail: prev.detail ? `${prev.detail}\n\n--- 输出 ---\n${trimmedOut}` : trimmedOut }
          : {})
      };
    }
    turns[turns.length - 1] = {
      ...last,
      steps: nextSteps,
      changedFiles: deriveChangedFilesFromSteps(nextSteps)
    };
    return { ...c, ...nextSeqPatch, turns };
  }

  if (evType === 'agent_error') {
    const errText = String(ev.error || 'Pi 进程执行出错');
    turns[turns.length - 1] = {
      ...last,
      steps: last.steps.map((st) => ({ ...st, running: false })),
      reply: last.reply ? `${last.reply}\n\n> **错误**：\`${errText}\`` : `> **宿主机 Pi 错误**\n>\n> \`${errText}\``,
      stats: '执行出错'
    };
    return { ...c, ...nextSeqPatch, status: 'idle', queuedMsg: null, turns };
  }

  if ((evType === 'agent_end' || evType === 'auto_compaction_end') && ev.willRetry === true && !ev.aborted) {
    // Discard only the interrupted assistant message. Earlier text
    // and completed tools in this turn belong to the successful run.
    const start = last.streamingStart;
    const usage = Array.isArray(ev.messages) ? settledTurnUsage(last.usage, ev.messages) : last.usage;
    turns[turns.length - 1] = {
      ...last, usage, streamingStart: undefined, pendingModelError: undefined,
      ...(start ? {
        reply: last.reply.slice(0, start.reply),
        thinking: last.thinking?.slice(0, start.thinking) || undefined
      } : {})
    };
    return {
      ...c, ...nextSeqPatch, status: 'running', turns,
      ...(evType === 'auto_compaction_end' ? { compactionCount: (c.compactionCount ?? 0) + 1 } : {})
    };
  }
  if (evType === 'agent_end' || isTerminalSessionEvent(ev)) {
    const msgs = Array.isArray(ev.messages) ? (ev.messages as Array<Record<string, unknown>>) : [];
    const settled = isTerminalSessionEvent(ev);
    const lastAsst = [...msgs].reverse().find((m) => m?.role === 'assistant');
    const errMsg = lastAsst?.stopReason === 'error' && typeof lastAsst.errorMessage === 'string'
      ? lastAsst.errorMessage
      : evType === 'auto_retry_end' && typeof ev.finalError === 'string' ? ev.finalError
      : evType === 'agent_settled' && !ev.aborted ? last.pendingModelError : undefined;
    const parsedUsage = settledTurnUsage(last.usage, msgs);
    const originTs = last.firstTokenAt ?? last.startedAt;
    const durationMs = originTs ? Math.max(100, Date.now() - originTs) : undefined;
    const metrics = parsedUsage ? turnStats(parsedUsage, durationMs) : undefined;
    let reply = last.reply;
    let stats = last.stats;

    if (errMsg && settled && last.stats !== '调用失败') {
      reply = reply ? `${reply}\n\n> **模型调用失败**：\`${errMsg}\`` : `> **模型调用失败**\n>\n> \`${errMsg}\``;
      stats = '调用失败';
    } else if (metrics && last.stats !== '调用失败') {
      stats = metrics.stats;
    }

    turns[turns.length - 1] = {
      ...last,
      streamingStart: settled ? undefined : last.streamingStart,
      pendingModelError: settled ? undefined : errMsg,
      steps: last.steps.map((st) => ({ ...st, running: false })),
      reply,
      stats,
      ...(parsedUsage ? { usage: parsedUsage } : {}),
      ...(durationMs ? { durationMs } : {}),
      ...(metrics ? { tps: metrics.tps } : {})
    };
    return {
      ...c, ...nextSeqPatch, turns,
      ...(settled ? { status: 'idle' as const, queuedMsg: null } : {})
    };
  }

  if (evType === 'auto_compaction_end' && !ev.aborted) {
    return { ...c, ...nextSeqPatch, compactionCount: (c.compactionCount ?? 0) + 1 };
  }

  return Object.keys(nextSeqPatch).length > 0 ? { ...c, ...nextSeqPatch } : c;
}
