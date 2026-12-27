import { describe, expect, it, vi } from 'vitest';
import { createInspectorSelector, createSidebarSelector, selectActiveChat, turnLabel } from '../store/sessionSelectors';
import {
  countTurnSteps,
  DEFAULT_SESSION_PAGE_ENTRIES,
  liveTransport,
  MAX_INACTIVE_CHAT_STEPS,
  MAX_INACTIVE_CHAT_TURNS,
  MAX_LOADED_STEPS_IN_MEMORY,
  useAppStore,
  type AppState,
  type ChatItem,
  type ChatTurn
} from '../store/useAppStore';
import {
  captureVisibleTurnAnchor,
  createTurnObserver,
  historyPrefetchTriggerPx,
  restoreVisibleTurnAnchor
} from '../components/turnVisibility';
import {
  parseMarkdownBlocks,
  parseMarkdownBlocksIncremental,
  type IncrementalMarkdownState
} from '../lib/markdown';

const first: ChatTurn = {
  id: 't',
  userText: 'hi',
  steps: [],
  changedFiles: [],
  reply: '',
  stats: ''
};
const workspace = [{ id: 'w', path: '/ws', name: 'ws', branch: 'main', files: [] }];
function fixture(turns: ChatTurn[], patch: Partial<ChatItem> = {}) {
  const chat: ChatItem = {
    id: 'a',
    wsId: 'w',
    group: 'today',
    title: 'Chat',
    status: 'running',
    unread: false,
    model: 'model',
    queuedMsg: null,
    turns,
    ...patch
  };
  return {
    activeHostId: 'h',
    activeChatId: 'a',
    sidebarSearch: '',
    hosts: [
      {
        id: 'h',
        name: 'Host',
        detail: '',
        shortStatus: '',
        status: 'online',
        workspaces: workspace,
        chats: [chat]
      }
    ]
  } satisfies Pick<AppState, 'hosts' | 'activeHostId' | 'activeChatId' | 'sidebarSearch'>;
}

describe('long session rendering', () => {
  it('labels turns consistently across inspector views after paging in either direction', () => {
    const tail = { turns: [first, first], totalTurns: 102, hasOlderTurns: true };
    expect(turnLabel(tail, 1)).toBe('#102');
    expect(turnLabel({ ...tail, totalTurns: undefined }, 0)).toBe('本页 1');
    expect(turnLabel({ ...tail, hasNewerTurns: true }, 1)).toBe('本页 2');
    expect(turnLabel({ ...tail, hasNewerTurns: true, hasOlderTurns: false }, 1)).toBe('#2');
  });

  it('routes 1000 deltas only to the transcript while keeping tools, usage and search reactive', () => {
    const inspector = createInspectorSelector();
    const sidebar = createSidebarSelector();
    const start = fixture([first]);
    const initialView = inspector(start);
    const initialSidebar = sidebar(start);
    for (let i = 1; i <= 1000; i++) {
      const s = fixture([{ ...first, reply: 'x'.repeat(i), thinking: String(i) }], { lastEventSeq: i });
      expect(selectActiveChat(s)?.turns[0]?.reply.length).toBe(i);
      expect(inspector(s)).toBe(initialView);
      expect(sidebar(s)).toBe(initialSidebar);
    }
    const tool = fixture([{ ...first, steps: [{ kind: 'read', text: 'file' }] }]);
    expect(inspector(tool)?.turns[0]?.steps).toHaveLength(1);
    const done = fixture([{ ...first, usage: { input: 1, output: 2 } }], { status: 'idle' });
    expect(inspector(done)?.turns[0]?.usage?.output).toBe(2);
    expect(sidebar(done)).not.toBe(initialSidebar);
    expect(sidebar(fixture([first], { title: 'renamed' }))[0]?.chats[0]?.title).toBe('renamed');
    const search = { ...start, sidebarSearch: 'older' };
    sidebar(search);
    const loaded = {
      ...fixture([{ ...first, id: 'old', userText: 'older' }, first]),
      sidebarSearch: 'older'
    };
    expect(sidebar(loaded)[0]?.chats[0]?.turns).toHaveLength(2);
    expect(inspector(loaded)?.turns).toHaveLength(2);
  });

  it('uses a single observer, keeps measured space and releases listeners on unmount', () => {
    const disconnect = vi.fn();
    const unobserve = vi.fn();
    let emit!: (entries: unknown[]) => void;
    let instances = 0;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: typeof emit) {
          emit = cb;
          instances++;
        }
        observe = vi.fn();
        unobserve = unobserve;
        disconnect = disconnect;
      }
    );
    vi.stubGlobal('document', { activeElement: null });
    vi.stubGlobal('window', { getSelection: () => null });
    try {
      const observe = createTurnObserver();
      const row = () => ({ closest: () => null, contains: () => false }) as unknown as HTMLElement;
      const a = row(),
        b = row();
      const update = vi.fn();
      const releaseA = observe(a, update)!;
      const releaseB = observe(b, vi.fn())!;
      expect(instances).toBe(1);
      emit([{ target: a, isIntersecting: false, boundingClientRect: { height: 401.5 } }]);
      emit([{ target: a, isIntersecting: true }]);
      expect(update.mock.calls).toEqual([[401.5], [null]]);
      releaseA();
      emit([{ target: a, isIntersecting: true }]);
      expect(update).toHaveBeenCalledTimes(2);
      expect(disconnect).not.toHaveBeenCalled();
      releaseB();
      expect(unobserve).toHaveBeenCalledTimes(2);
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('incrementally parses streaming Markdown with identical AST and stable finalized block references', () => {
    const sample = [
      '### Title Heading',
      '',
      'First paragraph with **bold** and `code`.',
      'Second line of paragraph.',
      '',
      '- item one',
      '- item two',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| v1 | v2 |',
      '| v3 | v4 |',
      '',
      '```ts',
      'const x = 1;',
      'console.log(x);',
      '```',
      '',
      '> quoted line',
      '',
      '1. ordered first',
      '2. ordered second',
      '',
      '---',
      '',
      'Final trailing paragraph.'
    ].join('\n');

    for (const eol of ['\n', '\r\n']) {
      const text = sample.replace(/\n/g, eol);
      let state: IncrementalMarkdownState | null = null;
      let firstHeadingRef: unknown = null;
      for (let len = 1; len <= text.length; len += 1) {
        const prefix = text.slice(0, len);
        state = parseMarkdownBlocksIncremental(state, prefix);
        expect(state.items.map((it) => it.block)).toEqual(parseMarkdownBlocks(prefix));
        if (state.items.length >= 2 && !firstHeadingRef) {
          firstHeadingRef = state.items[0]!.block;
        } else if (firstHeadingRef) {
          // Finalized prefix blocks must keep exact object identity so memoized views skip re-rendering
          expect(state.items[0]!.block).toBe(firstHeadingRef);
        }
      }
    }
  });

  it('evicts loaded history from oversized idle background sessions (by turns OR agent steps) on selectChat', () => {
    const connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    const rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ mode: 'snapshot', entries: [] } as never);
    try {
      const bigTurns = Array.from({ length: MAX_INACTIVE_CHAT_TURNS + 10 }, (_, i) => ({
        ...first,
        id: `big-${i}`,
        userText: `msg ${i}`
      }));
      const heavyStepTurns = Array.from({ length: 12 }, (_, i) => ({
        ...first,
        id: `heavy-${i}`,
        userText: `heavy ${i}`,
        steps: Array.from({ length: Math.ceil((MAX_INACTIVE_CHAT_STEPS + 40) / 12) }, (_, s) => ({
          kind: 'read' as const,
          text: `step ${s}`
        }))
      }));
      const smallTurns = Array.from({ length: 10 }, (_, i) => ({
        ...first,
        id: `small-${i}`,
        userText: `small ${i}`
      }));

      useAppStore.setState({
        connectedHostId: 'h1',
        activeHostId: 'h1',
        activeChatId: 'idle-big',
        hosts: [
          {
            id: 'h1',
            name: 'Host',
            detail: '',
            shortStatus: '',
            status: 'online',
            workspaces: workspace,
            chats: [
              { id: 'idle-big', wsId: 'w', group: 'today', title: 'Big Idle', status: 'idle', unread: false, model: 'm', loaded: true, turns: bigTurns, queuedMsg: null },
              { id: 'idle-heavy-steps', wsId: 'w', group: 'today', title: 'Heavy Steps Idle', status: 'idle', unread: false, model: 'm', loaded: true, turns: heavyStepTurns, queuedMsg: null },
              { id: 'running-big', wsId: 'w', group: 'today', title: 'Big Running', status: 'running', unread: false, model: 'm', loaded: true, turns: bigTurns, queuedMsg: null },
              { id: 'idle-small', wsId: 'w', group: 'today', title: 'Small Idle', status: 'idle', unread: false, model: 'm', loaded: true, turns: smallTurns, queuedMsg: null },
              { id: 'target', wsId: 'w', group: 'today', title: 'Target', status: 'idle', unread: false, model: 'm', loaded: true, turns: [first], queuedMsg: null }
            ]
          }
        ]
      });

      useAppStore.getState().selectChat('target');
      const chats = useAppStore.getState().hosts[0]!.chats;
      const idleBig = chats.find((c) => c.id === 'idle-big')!;
      const idleHeavy = chats.find((c) => c.id === 'idle-heavy-steps')!;
      const runningBig = chats.find((c) => c.id === 'running-big')!;
      const idleSmall = chats.find((c) => c.id === 'idle-small')!;

      expect(idleBig.loaded).toBe(false);
      expect(idleBig.turns).toHaveLength(0);
      expect(idleHeavy.loaded).toBe(false);
      expect(idleHeavy.turns).toHaveLength(0);
      expect(runningBig.loaded).toBe(true);
      expect(runningBig.turns).toHaveLength(MAX_INACTIVE_CHAT_TURNS + 10);
      expect(idleSmall.loaded).toBe(true);
      expect(idleSmall.turns).toHaveLength(10);
    } finally {
      connectedSpy.mockRestore();
      rpcSpy.mockRestore();
    }
  });

  it('reclaims lower turns when scrolling up, protects historical turns from live deltas, and reloads downwards via loadNewerTurns / jumpToLatestTurns', async () => {
    const connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);

    // Build a 36-turn session where each turn has 20 agent steps (= 22 entries: 1 user + 20 toolCalls + 1 final)
    // Total steps = 720 (> MAX_LOADED_STEPS_IN_MEMORY = 480)
    const STEPS_PER_TURN = 20;
    const ENTRIES_PER_TURN = STEPS_PER_TURN + 2;
    const TOTAL_TURNS = 36;
    const makeTurnEntries = (turnIdx: number) => {
      const out: Array<Record<string, unknown>> = [
        { type: 'message', id: `u-${turnIdx}`, message: { role: 'user', content: `Turn ${turnIdx}` } }
      ];
      for (let s = 0; s < STEPS_PER_TURN; s++) {
        out.push({
          type: 'message',
          id: `tc-${turnIdx}-${s}`,
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: `c-${turnIdx}-${s}`, name: 'read', arguments: { path: `f${s}.ts` } }]
          }
        });
      }
      out.push({ type: 'message', id: `a-${turnIdx}`, message: { role: 'assistant', content: `Reply ${turnIdx}` } });
      return out;
    };

    const totalEntries = TOTAL_TURNS * ENTRIES_PER_TURN;
    const buildPage = (startTurn: number, endTurn: number) => {
      const entries: Array<Record<string, unknown>> = [];
      const turnRanges: Array<{ start: number; end: number }> = [];
      for (let t = startTurn; t < endTurn; t++) {
        entries.push(...makeTurnEntries(t));
        turnRanges.push({ start: t * ENTRIES_PER_TURN, end: (t + 1) * ENTRIES_PER_TURN });
      }
      const startEntryIndex = startTurn * ENTRIES_PER_TURN;
      const endEntryIndex = endTurn * ENTRIES_PER_TURN;
      return {
        mode: 'snapshot',
        entries,
        totalEntries,
        startEntryIndex,
        endEntryIndex,
        hasMore: startEntryIndex > 0,
        hasNewer: endEntryIndex < totalEntries,
        turnRanges,
        totalTurns: TOTAL_TURNS,
        totalCompactions: 0,
        running: false
      };
    };

    const rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method !== 'sessions.get') return Promise.resolve({ ok: true }) as Promise<never>;
      const maxEntries = Number(req.params?.maxEntries ?? DEFAULT_SESSION_PAGE_ENTRIES);
      const turnsPerPage = Math.max(1, Math.floor(maxEntries / ENTRIES_PER_TURN));
      if (typeof req.params?.afterEntryIndex === 'number') {
        const startTurn = Math.floor(req.params.afterEntryIndex / ENTRIES_PER_TURN);
        const endTurn = Math.min(TOTAL_TURNS, startTurn + turnsPerPage);
        return Promise.resolve(buildPage(startTurn, endTurn)) as Promise<never>;
      }
      const endTurn =
        typeof req.params?.beforeEntryIndex === 'number'
          ? Math.floor(req.params.beforeEntryIndex / ENTRIES_PER_TURN)
          : TOTAL_TURNS;
      const startTurn = Math.max(0, endTurn - turnsPerPage);
      return Promise.resolve(buildPage(startTurn, endTurn)) as Promise<never>;
    });

    try {
      useAppStore.setState({
        connectedHostId: 'h1',
        activeHostId: 'h1',
        activeChatId: null,
        hosts: [
          {
            id: 'h1',
            name: 'Host',
            detail: '',
            shortStatus: '',
            status: 'online',
            workspaces: workspace,
            chats: [
              {
                id: 's-heavy',
                wsId: 'w',
                group: 'today',
                title: 'Heavy Agent',
                status: 'running',
                unread: false,
                model: 'm',
                loaded: false,
                turns: [],
                queuedMsg: null
              }
            ]
          }
        ]
      });

      useAppStore.getState().selectChat('s-heavy');
      await new Promise((r) => setTimeout(r, 15));

      let chat = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat.loaded).toBe(true);
      expect(chat.hasOlderTurns).toBe(true);
      expect(chat.hasNewerTurns).toBe(false);
      expect(chat.turns.at(-1)?.userText).toBe(`Turn ${TOTAL_TURNS - 1}`);

      // Scroll up repeatedly until reaching the top — bottom turns must be reclaimed to bound step memory
      for (let i = 0; i < 6; i++) {
        if (!useAppStore.getState().hosts[0]!.chats[0]!.hasOlderTurns) break;
        await useAppStore.getState().loadOlderTurns('s-heavy');
      }
      chat = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat.hasOlderTurns).toBe(false);
      expect(chat.turns[0]?.userText).toBe('Turn 0');
      expect(chat.hasNewerTurns).toBe(true);
      expect(typeof chat.newestEntryIndex).toBe('number');
      expect(countTurnSteps(chat.turns)).toBeLessThanOrEqual(MAX_LOADED_STEPS_IN_MEMORY);

      // Live streaming deltas while hasNewerTurns === true must NOT corrupt the historical bottom turn
      const historicalTailId = chat.turns.at(-1)!.id;
      const historicalTailReply = chat.turns.at(-1)!.reply;
      useAppStore.setState((s) => ({
        hosts: s.hosts.map((h) => ({
          ...h,
          chats: h.chats.map((c) => (c.id === 's-heavy' ? { ...c, status: 'running' as const } : c))
        }))
      }));
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 's-heavy',
        seq: 1,
        event: { type: 'message_delta', delta: 'SHOULD_NOT_APPEND' }
      });
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 's-heavy',
        seq: 2,
        event: { type: 'agent_end', messages: [] }
      });
      chat = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat.turns.at(-1)!.id).toBe(historicalTailId);
      expect(chat.turns.at(-1)!.reply).toBe(historicalTailReply);
      expect(chat.status).toBe('idle');

      // Scroll back down via loadNewerTurns — should reclaim top turns and reach live tail cleanly
      for (let i = 0; i < 6; i++) {
        if (!useAppStore.getState().hosts[0]!.chats[0]!.hasNewerTurns) break;
        await useAppStore.getState().loadNewerTurns('s-heavy');
      }
      chat = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat.hasNewerTurns).toBe(false);
      expect(chat.newestEntryIndex).toBeUndefined();
      expect(chat.hasOlderTurns).toBe(true);
      expect(chat.turns.at(-1)?.userText).toBe(`Turn ${TOTAL_TURNS - 1}`);
      expect(countTurnSteps(chat.turns)).toBeLessThanOrEqual(MAX_LOADED_STEPS_IN_MEMORY);

      // Scroll up again to reclaim bottom, then jumpToLatestTurns directly restores live tail
      for (let i = 0; i < 4; i++) {
        if (useAppStore.getState().hosts[0]!.chats[0]!.hasNewerTurns) break;
        await useAppStore.getState().loadOlderTurns('s-heavy');
      }
      expect(useAppStore.getState().hosts[0]!.chats[0]!.hasNewerTurns).toBe(true);
      await useAppStore.getState().jumpToLatestTurns('s-heavy');
      chat = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat.hasNewerTurns).toBe(false);
      expect(chat.turns.at(-1)?.userText).toBe(`Turn ${TOTAL_TURNS - 1}`);
    } finally {
      connectedSpy.mockRestore();
      rpcSpy.mockRestore();
    }
  });

  it('computes 2-viewport prefetch distance and preserves visible turn anchor across prepends and top trims', () => {
    expect(historyPrefetchTriggerPx(0)).toBe(240);
    expect(historyPrefetchTriggerPx(800)).toBe(1600);

    // Mock a scroll container with turn rows at known document offsets
    let scrollTop = 500;
    let rows = [
      { id: 't-1', top: 0, height: 300 },
      { id: 't-2', top: 300, height: 300 },
      { id: 't-3', top: 600, height: 300 }
    ];
    const makeScroller = () =>
      ({
        get scrollTop() {
          return scrollTop;
        },
        set scrollTop(v: number) {
          scrollTop = v;
        },
        getBoundingClientRect: () => ({ top: 100 }),
        querySelectorAll: () =>
          rows.map((r) => ({
            getAttribute: (k: string) => (k === 'data-turn-id' ? r.id : null),
            getBoundingClientRect: () => ({
              top: 100 + r.top - scrollTop,
              bottom: 100 + r.top + r.height - scrollTop
            })
          }))
      }) as unknown as HTMLElement;

    const scroller = makeScroller();
    // At scrollTop=500, t-2 spans [300..600], so viewportTop = -200, bottom = 100 > 0 -> first visible row is t-2
    const anchor = captureVisibleTurnAnchor(scroller);
    expect(anchor).toEqual({ turnId: 't-2', viewportTop: -200 });

    // Prepend 2 turns (600px) above AND reclaim t-3 from bottom -> t-2 moves from doc top 300 to 900
    rows = [
      { id: 't-p1', top: 0, height: 300 },
      { id: 't-p2', top: 300, height: 300 },
      { id: 't-1', top: 600, height: 300 },
      { id: 't-2', top: 900, height: 300 }
    ];
    expect(restoreVisibleTurnAnchor(scroller, anchor!)).toBe(true);
    expect(scrollTop).toBe(1100); // shifted by exact +600px despite bottom reclaim!

    // Now reclaim top 2 turns (-600px) while appending newer turns below -> t-2 moves back to doc top 300
    rows = [
      { id: 't-1', top: 0, height: 300 },
      { id: 't-2', top: 300, height: 300 },
      { id: 't-3', top: 600, height: 300 }
    ];
    expect(restoreVisibleTurnAnchor(scroller, anchor!)).toBe(true);
    expect(scrollTop).toBe(500); // shifted by exact -600px!
  });
});

