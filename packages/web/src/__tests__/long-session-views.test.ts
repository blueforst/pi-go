import { describe, expect, it, vi } from 'vitest';
import { createInspectorSelector, createSidebarSelector, selectActiveChat } from '../store/sessionSelectors';
import {
  liveTransport,
  MAX_INACTIVE_CHAT_TURNS,
  useAppStore,
  type AppState,
  type ChatItem,
  type ChatTurn
} from '../store/useAppStore';
import { createTurnObserver } from '../components/turnVisibility';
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

  it('evicts loaded history from oversized idle background sessions on selectChat while keeping running and small chats', () => {
    const connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    const rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ mode: 'snapshot', entries: [] } as never);
    try {
      const bigTurns = Array.from({ length: MAX_INACTIVE_CHAT_TURNS + 10 }, (_, i) => ({
        ...first,
        id: `big-${i}`,
        userText: `msg ${i}`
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
      const runningBig = chats.find((c) => c.id === 'running-big')!;
      const idleSmall = chats.find((c) => c.id === 'idle-small')!;

      expect(idleBig.loaded).toBe(false);
      expect(idleBig.turns).toHaveLength(0);
      expect(runningBig.loaded).toBe(true);
      expect(runningBig.turns).toHaveLength(MAX_INACTIVE_CHAT_TURNS + 10);
      expect(idleSmall.loaded).toBe(true);
      expect(idleSmall.turns).toHaveLength(10);
    } finally {
      connectedSpy.mockRestore();
      rpcSpy.mockRestore();
    }
  });
});
