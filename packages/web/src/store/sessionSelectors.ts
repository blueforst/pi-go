import type { AppState, ChatItem, HostItem } from './types';

export function isPendingChatId(id?: string | null): boolean {
  return Boolean(id && id.startsWith('pending-'));
}

// A history window in the middle of a chat only has message cursors.
// Give page-relative positions until we know either end of the conversation.
export function turnLabel(chat: Pick<ChatItem, 'turns' | 'totalTurns' | 'hasNewerTurns' | 'hasOlderTurns'> | null, index: number) {
  if (!chat?.hasOlderTurns) return '#' + (index + 1);
  if (chat.hasNewerTurns || chat.totalTurns === undefined) return '本页 ' + (index + 1);
  return '#' + (Math.max(0, chat.totalTurns - chat.turns.length) + index + 1);
}

type SessionState = Pick<AppState, 'hosts' | 'activeHostId' | 'activeChatId' | 'sidebarSearch'>;

// Keep high-frequency reply/thinking changes local to the conversation pane.
export function selectActiveHost({ activeHostId, hosts }: Pick<AppState, 'activeHostId' | 'hosts'>) {
  // A saved selection can disappear before the next presence snapshot. In
  // that gap, never display or edit a different Host's data under its name.
  return (activeHostId ? hosts.find(h => h.id === activeHostId) : hosts[0]) ?? null;
}

export function selectHostInfo(s: SessionState) {
  const host = selectActiveHost(s);
  if (!host) return null;
  const { id, name, status, shortStatus, detail, relayUrl, workspaces } = host;
  return { id, name, status, shortStatus, detail, relayUrl, workspaces };
}

// Only fall back to the first workspace when there was no explicit choice.
// A removed workspace must not redirect file or branch actions elsewhere.
export function selectWorkspace(host: Pick<HostItem, 'workspaces'> | null | undefined, selectedId?: string) {
  if (!host) return null;
  return (selectedId ? host.workspaces.find(w => w.id === selectedId) : host.workspaces[0]) ?? null;
}

export function selectActiveChat(s: SessionState) {
  return selectActiveHost(s)?.chats.find((c) => c.id === s.activeChatId) ?? null;
}

// The inspector consumes usage, tools, files and timing, never reply text.
// History loads replace the turn objects. A delta changes only the last turn.
export function createInspectorSelector() {
  let previous: ChatItem | null = null;
  let hostId = '';
  return (s: SessionState) => {
    const next = selectActiveChat(s);
    if (
      hostId === s.activeHostId &&
      previous &&
      next &&
      previous.id === next.id &&
      previous.title === next.title &&
      previous.model === next.model &&
      previous.wsId === next.wsId &&
      previous.status === next.status &&
      previous.compactionCount === next.compactionCount &&
      previous.totalTurns === next.totalTurns &&
      previous.hasNewerTurns === next.hasNewerTurns &&
      previous.hasOlderTurns === next.hasOlderTurns &&
      previous.turns.length === next.turns.length
    ) {
      const a = previous.turns.at(-1);
      const b = next.turns.at(-1);
      if (
        a === b ||
        (a &&
          b &&
          a.id === b.id &&
          a.userText === b.userText &&
          a.steps === b.steps &&
          a.changedFiles === b.changedFiles &&
          a.usage === b.usage &&
          a.durationMs === b.durationMs &&
          a.startedAt === b.startedAt &&
          a.tps === b.tps)
      ) {
        return previous;
      }
    }
    hostId = s.activeHostId;
    previous = next;
    return next;
  };
}

// Compare only changed objects. Building a concatenated key for every title
// on every token allocates a large string, even when no label changed.
export function createSidebarSelector() {
  let prev: HostItem[] = [];
  let searching = false;
  return (s: SessionState) => {
    const search = !!s.sidebarSearch.trim();
    if (
      search === searching &&
      prev.length === s.hosts.length &&
      prev.every((h, i) => {
        const next = s.hosts[i]!;
        if (h === next) return true;
        if (
          h.id !== next.id ||
          h.name !== next.name ||
          h.detail !== next.detail ||
          h.shortStatus !== next.shortStatus ||
          h.relayUrl !== next.relayUrl ||
          h.status !== next.status ||
          h.workspaces !== next.workspaces ||
          h.chats.length !== next.chats.length
        )
          return false;
        return h.chats.every((c, j) => {
          const n = next.chats[j]!;
          return (
            c === n ||
            (c.id === n.id &&
              c.wsId === n.wsId &&
              c.group === n.group &&
              c.title === n.title &&
              c.status === n.status &&
              c.unread === n.unread &&
              c.pinned === n.pinned &&
              c.archived === n.archived &&
              c.loaded === n.loaded &&
              (!search ||
                (c.turns.length === n.turns.length && c.turns.at(-1)?.userText === n.turns.at(-1)?.userText)))
          );
        });
      })
    )
      return prev;
    searching = search;
    prev = s.hosts;
    return prev;
  };
}
