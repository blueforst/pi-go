import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;

beforeAll(async () => {
  if (typeof globalThis.localStorage === 'undefined') {
    const bag = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => bag.get(k) ?? null,
        setItem: (k: string, v: string) => bag.set(k, String(v)),
        removeItem: (k: string) => bag.delete(k)
      }
    });
  }
  const mod = await import('../store/useAppStore');
  liveTransport = mod.liveTransport;
  useAppStore = mod.useAppStore;
});

describe('Web Store: rewindTurn (recall & edit / regenerate) and forkFromTurn', () => {
  let toasts: string[] = [];

  beforeEach(() => {
    toasts = [];
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 1 个工作区',
          workspaces: [{ id: 'ws-1', name: 'repo', path: '/tmp/repo', branch: 'main', files: [] }],
          chats: [
            {
              id: 'sess-1',
              wsId: 'ws-1',
              group: '今天',
              title: 'Demo Chat',
              status: 'running',
              unread: false,
              model: 'Pi RPC',
              loaded: true,
              turns: [
                {
                  id: 't-u1',
                  userEntryId: 'u1',
                  userText: 'first message',
                  steps: [],
                  reply: 'first reply',
                  stats: '',
                  changedFiles: []
                },
                {
                  id: 't-live-2',
                  userText: 'second message with typo',
                  steps: [],
                  reply: 'partial reply…',
                  stats: '',
                  changedFiles: []
                }
              ],
              queuedMsg: null
            }
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: 'sess-1',
      pendingDraftRestore: null,
      showToast: (m: string) => toasts.push(m)
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recalls a live latest turn by userIndexFromEnd + expectedText, removes it, and restores composer draft with focus', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      return {
        ok: true,
        rewound: true,
        inMemoryOnly: false,
        text: 'second message with typo',
        remainingEntries: 3,
        remainingTurns: 1
      } as never;
    });

    const res = await useAppStore.getState().rewindTurn('t-live-2');
    expect(res).toEqual({ ok: true, text: 'second message with typo' });
    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.rewind',
      params: {
        sessionId: 'sess-1',
        userIndexFromEnd: 0,
        expectedText: 'second message with typo'
      }
    });

    const chat = useAppStore.getState().hosts[0]!.chats[0]!;
    expect(chat.status).toBe('idle');
    expect(chat.turns.map((t) => t.id)).toEqual(['t-u1']);
    expect(useAppStore.getState().pendingDraftRestore).toMatchObject({
      text: 'second message with typo',
      force: true,
      focus: true
    });
  });

  it('rewinds by exact userEntryId and immediately resends when resendText is provided (regenerate)', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      if (req.method === 'sessions.rewind') {
        return {
          ok: true,
          rewound: true,
          text: 'first message',
          remainingEntries: 1,
          remainingTurns: 0
        } as never;
      }
      return { ok: true } as never;
    });

    const res = await useAppStore.getState().rewindTurn('t-u1', { resendText: 'first message' });
    expect(res.ok).toBe(true);
    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.rewind',
      params: { sessionId: 'sess-1', entryId: 'u1', expectedText: 'first message' }
    });
    expect(rpcCalls[1]).toMatchObject({
      method: 'sessions.prompt',
      params: { sessionId: 'sess-1', text: 'first message' }
    });
    expect(useAppStore.getState().pendingDraftRestore).toBeNull();
    const chat = useAppStore.getState().hosts[0]!.chats[0]!;
    expect(chat.turns).toHaveLength(1);
    expect(chat.turns[0]!.userText).toBe('first message');
  });

  it('forks from a specific turn using its exact userEntryId and restores text to composer', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      if (req.method === 'sessions.fork') {
        return {
          ok: true,
          cancelled: false,
          sessionId: 'sess-fork-u1',
          oldSessionId: 'sess-1',
          text: 'first message'
        } as never;
      }
      if (req.method === 'sessions.list') {
        return { sessions: [] } as never;
      }
      if (req.method === 'sessions.get') {
        return { mode: 'snapshot', entries: [] } as never;
      }
      return { ok: true } as never;
    });

    const ok = await useAppStore.getState().forkFromTurn('t-u1');
    expect(ok).toBe(true);
    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.fork',
      params: { sessionId: 'sess-1', entryId: 'u1' }
    });
    expect(useAppStore.getState().activeChatId).toBe('sess-fork-u1');
    expect(useAppStore.getState().pendingDraftRestore).toMatchObject({
      text: 'first message',
      force: true,
      focus: true
    });
  });
});
