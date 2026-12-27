import { isPendingChatId } from './sessionSelectors';
import type { ChatItem, ChatTurn } from './types';

export const MAX_LOADED_TURNS_IN_MEMORY = 120;
export const MAX_LOADED_STEPS_IN_MEMORY = 480;
export const MAX_INACTIVE_CHAT_TURNS = 120;
export const MAX_INACTIVE_CHAT_STEPS = 400;
export const MAX_INACTIVE_CHATS = 8;
export const MAX_INACTIVE_CHARS = 8 * 1024 * 1024;

export function turnStepWeight(turn: Pick<ChatTurn, 'steps'>): number {
  return Math.max(1, turn.steps.length);
}

export function countTurnSteps(turns: ReadonlyArray<Pick<ChatTurn, 'steps'>>): number {
  let total = 0;
  for (const t of turns) total += turnStepWeight(t);
  return total;
}

// Measure string lengths, not serialized bytes. No string flattening, UTF-8
// conversions or allocations proportional to the tool output are needed.
export function turnChars(turn: ChatTurn): number {
  let chars = turn.userText.length + turn.reply.length + (turn.thinking?.length ?? 0);
  for (const step of turn.steps) {
    chars += step.text.length + (step.diff?.length ?? 0) + (step.detail?.length ?? 0);
  }
  return chars;
}

// Only call for the connected host. Leave local drafts, queued prompts,
// in-flight dialogs and running sessions intact, regardless of size.
export function trimInactiveHistories(
  chats: ChatItem[],
  activeId: string | null,
  dialogs: ReadonlyArray<{ sessionId: string }>
): ChatItem[] {
  const candidates = chats.filter(c =>
    c.loaded && c.id !== activeId && c.status === 'idle' &&
    !c.createFailed && !isPendingChatId(c.id) && !c.queuedMsg &&
    !c.loadingOlderTurns && !c.loadingNewerTurns && !dialogs.some(d => d.sessionId === c.id)
  );
  candidates.sort((a, b) => (b.historyAccess ?? 0) - (a.historyAccess ?? 0));
  let count = 0;
  let remainingChars = MAX_INACTIVE_CHARS;
  const evict = new Set<ChatItem>();
  for (const chat of candidates) {
    if (count < MAX_INACTIVE_CHATS && chat.turns.length <= MAX_INACTIVE_CHAT_TURNS &&
        countTurnSteps(chat.turns) <= MAX_INACTIVE_CHAT_STEPS) {
      let chars = 0;
      for (const turn of chat.turns) chars += turnChars(turn);
      if (chars <= remainingChars) {
        remainingChars -= chars;
        count++;
        continue;
      }
    }
    evict.add(chat);
  }
  if (!evict.size) return chats;
  return chats.map(c => !evict.has(c) ? c : {
    ...c,
    loaded: false,
    turns: [],
    historyAccess: undefined,
    historyRequest: undefined,
    hasOlderTurns: undefined,
    oldestEntryIndex: undefined,
    loadingOlderTurns: false,
    hasNewerTurns: undefined,
    newestEntryIndex: undefined,
    nextHistoryTurn: undefined,
    loadingNewerTurns: false
  });
}

export const MAX_LOADED_CHARS = 12 * 1024 * 1024;

export type { HistoryRequest } from './types';

export interface HistoryDelta {
  mode: 'delta';
  events: Array<{ seq: number; streamId?: string; event: Record<string, unknown> }>;
  running?: boolean;
  streamId?: string;
  maxSeq?: number;
}

export interface HistorySnapshot {
  mode?: 'snapshot';
  entries: Array<Record<string, unknown>>;
  startEntryIndex?: number;
  endEntryIndex?: number;
  hasMore?: boolean;
  hasNewer?: boolean;
  turnRanges?: Array<{ start: number; end: number; userEntryId?: string }>;
  totalTurns?: number;
  totalCompactions?: number;
  model?: string;
  thinkingLevel?: string;
  maxSeq?: number;
  streamId?: string;
  running?: boolean;
}

/** Keep the loaded page and one overlapping turn for scroll anchoring. */
function pageWindow(turns: ChatTurn[], minimum: number, older: boolean) {
  let steps = 0;
  let chars = 0;
  for (let n = 0; n < turns.length; n++) {
    const turn = turns[older ? n : turns.length - 1 - n]!;
    steps += turnStepWeight(turn);
    chars += turnChars(turn);
    if (n < minimum || (n < MAX_LOADED_TURNS_IN_MEMORY && steps <= MAX_LOADED_STEPS_IN_MEMORY && chars <= MAX_LOADED_CHARS)) {
      continue;
    }
    const boundary = older ? n : turns.length - n;
    const cursor = turns[boundary]?.entryStart ?? turns[boundary - 1]?.entryEnd;
    // Never discard a turn without a cursor for reloading it.
    if (cursor === undefined || cursor <= 0) break;
    return { turns: older ? turns.slice(0, boundary) : turns.slice(boundary), cursor };
  }
  return { turns, cursor: undefined };
}

export function mergeHistoryPage(
  chat: ChatItem, incoming: ChatTurn[], older: boolean, start: number, end: number, res: HistorySnapshot
): Partial<ChatItem> {
  const ids = new Set(chat.turns.map(t => t.id));
  const added = incoming.filter(t => !ids.has(t.id));
  const combined = older ? [...added, ...chat.turns] : [...chat.turns, ...added];
  const { turns, cursor } = added.length
    ? pageWindow(combined, added.length + (chat.turns.length ? 1 : 0), older)
    : { turns: chat.turns, cursor: undefined };
  if (older) {
    return {
      turns,
      hasOlderTurns: Boolean(res.hasMore && start > 0),
      oldestEntryIndex: start,
      ...(cursor !== undefined ? { hasNewerTurns: true, newestEntryIndex: cursor, nextHistoryTurn: undefined } : {})
    };
  }
  const hasNewerTurns = Boolean(res.hasNewer && end > (chat.newestEntryIndex ?? -1));
  return {
    turns,
    hasNewerTurns,
    newestEntryIndex: hasNewerTurns ? end : undefined,
    nextHistoryTurn: undefined,
    ...(cursor !== undefined ? { hasOlderTurns: true, oldestEntryIndex: cursor } : {})
  };
}

/** High and low water marks prevent one host request per completed message. */
export function liveTailSize(turns: ChatTurn[]): number {
  let steps = 0;
  let chars = 0;
  let keep = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!;
    steps += turnStepWeight(turn);
    chars += turnChars(turn);
    if (steps <= 320 && chars <= 8 * 1024 * 1024 && keep < 60) keep++;
    if (steps > MAX_LOADED_STEPS_IN_MEMORY || chars > MAX_LOADED_CHARS) return Math.max(1, keep);
  }
  return turns.length > MAX_LOADED_TURNS_IN_MEMORY ? Math.max(1, keep) : turns.length;
}
