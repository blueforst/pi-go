import { appendStreamDelta, evaluateStreamSeq, type StreamDelta } from './liveSession';
import type { ChatItem, HostItem, SessionEventMessage } from './types';

export function streamDelta(event: SessionEventMessage['event']): StreamDelta | null {
  if (event.type === 'message_delta' && typeof event.delta === 'string') return { kind: 'reply', text: event.delta };
  if (event.type !== 'message_update') return null;
  const part = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
  if (typeof part?.delta !== 'string') return null;
  if (part.type === 'text_delta') return { kind: 'reply', text: part.delta };
  if (part.type === 'thinking_delta') return { kind: 'thinking', text: part.delta };
  return null;
}

// Only remember positions, never the chats or their history. A reorder,
// host switch or deletion invalidates a hint by construction.
const positions = new Map<string, number>();
export function streamChatIndex(chats: ChatItem[], id: string): number {
  const hint = positions.get(id);
  if (hint !== undefined && chats[hint]?.id === id) return hint;
  const index = chats.findIndex(c => c.id === id);
  positions.delete(id);
  if (index >= 0) {
    if (positions.size >= 64) positions.delete(positions.keys().next().value!);
    positions.set(id, index);
  }
  return index;
}

export function streamChat(host: HostItem | undefined, id: string): ChatItem | undefined {
  return host?.chats[streamChatIndex(host.chats, id)];
}

interface BufferedDelta {
  hostId: string;
  sessionId: string;
  turnId?: string;
  streamId?: string;
  maxSeq: number;
  firstTokenAt: number;
  reply: string;
  thinking: string;
}

function target(chat: ChatItem) {
  return chat.awaitingRemoteTurn || chat.hasNewerTurns ? undefined : chat.turns.at(-1)?.id;
}

function applyBatch(host: HostItem, batch: BufferedDelta[]) {
  let chats: ChatItem[] | undefined;
  for (const item of batch) {
    if (host.id !== item.hostId) continue;
    const index = streamChatIndex(host.chats, item.sessionId);
    const chat = host.chats[index];
    if (!chat) continue;
    const cursor = evaluateStreamSeq(chat, item.maxSeq, item.streamId);
    if (!cursor.accept) continue;
    // An abort, replacement or resync can race the scheduled frame. Only
    // append to the turn that was visible when these tokens arrived.
    const last = chat.turns.at(-1);
    const position = item.turnId === undefined ? -1
      : last?.id === item.turnId ? chat.turns.length - 1
      : chat.turns.findIndex(t => t.id === item.turnId);
    let turns = chat.turns;
    if (position >= 0) {
      turns = turns.slice();
      turns[position] = appendStreamDelta(turns[position]!, item.reply, item.thinking, item.firstTokenAt);
    } else if (!Object.keys(cursor.patch).length) {
      continue;
    }
    chats ??= host.chats.slice();
    chats[index] = { ...chat, ...cursor.patch, turns };
  }
  return chats ? { ...host, chats } : host;
}

interface Schedule {
  frame?: number;
  timer?: ReturnType<typeof setTimeout>;
}

type State = { hosts: HostItem[] };

/** One commit per frame, with a backup timer for backgrounded WebViews. */
export function createStreamDeltas(commit: (update: (state: State) => State) => void) {
  const pending = new Map<string, BufferedDelta>();
  let scheduled: Schedule | undefined;

  function cancel() {
    const old = scheduled;
    scheduled = undefined;
    if (old?.frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(old.frame);
    if (old?.timer !== undefined) clearTimeout(old.timer);
  }

  function take(sessionId?: string) {
    const batch: BufferedDelta[] = [];
    for (const [key, item] of pending) {
      if (sessionId && item.sessionId !== sessionId) continue;
      pending.delete(key);
      batch.push(item);
    }
    if (!pending.size && scheduled) cancel();
    return batch;
  }

  function flush(sessionId?: string) {
    if (!pending.size) return;
    const batch = take(sessionId);
    if (batch.length) commit(({ hosts }) => ({ hosts: hosts.map(host => applyBatch(host, batch)) }));
  }

  function schedule() {
    if (scheduled) return;
    const job: Schedule = {};
    scheduled = job;
    const run = () => {
      // Stale callbacks must never drain or cancel a newer frame.
      if (scheduled === job) flush();
    };
    job.timer = setTimeout(run, 32);
    job.frame = requestAnimationFrame(run);
  }

  function enqueue(hostId: string, chat: ChatItem, delta: StreamDelta, seq: number, streamId?: string) {
    const turnId = target(chat);
    const key = JSON.stringify([hostId, chat.id]);
    let item = pending.get(key);
    if (item && (item.turnId !== turnId || (streamId && item.streamId && streamId !== item.streamId))) {
      flush(chat.id);
      item = undefined;
    }
    if (!item) {
      if (!evaluateStreamSeq(chat, seq, streamId).accept) return;
      item = {
        hostId, sessionId: chat.id, turnId, firstTokenAt: Date.now(),
        maxSeq: 0, streamId, reply: '', thinking: ''
      };
      pending.set(key, item);
    } else if (seq > 0 && seq <= item.maxSeq) {
      return;
    }
    item[delta.kind] += delta.text;
    item.maxSeq = Math.max(seq, item.maxSeq);
    item.streamId ??= streamId;
    schedule();
  }

  return { enqueue, flush, clear: (sessionId?: string) => { take(sessionId); } };
}
