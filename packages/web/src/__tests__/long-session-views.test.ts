import { describe, expect, it, vi } from 'vitest';
import { createInspectorSelector, createSidebarSelector, selectActiveChat } from '../store/sessionSelectors';
import type { AppState, ChatItem, ChatTurn } from '../store/useAppStore';
import { createTurnObserver } from '../components/turnVisibility';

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
});
