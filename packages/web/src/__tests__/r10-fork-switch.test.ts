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

describe('R10 (Web): /fork switches activeChatId to new forked session, refreshes list, and handles cancellation', () => {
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
              id: 'sess-old',
              wsId: 'ws-1',
              group: '今天',
              title: 'Original Chat',
              status: 'idle',
              unread: false,
              model: 'Pi RPC',
              loaded: true,
              turns: [{ id: 't1', userText: 'hi', steps: [], reply: 'old reply', stats: '', changedFiles: [] }],
              queuedMsg: null
            }
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: 'sess-old',
      pendingDraftRestore: null,
      showToast: (m: string) => toasts.push(m)
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('switches to newly forked sessionId, loads its history, and routes new events only to the forked session', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      if (req.method === 'sessions.fork') {
        return {
          ok: true,
          cancelled: false,
          sessionId: 'sess-forked',
          oldSessionId: 'sess-old',
          text: 'hi'
        } as never;
      }
      if (req.method === 'sessions.list') {
        return {
          sessions: [
            { id: 'sess-forked', workspaceId: 'ws-1', title: 'Original Chat (Fork)', updatedAt: new Date().toISOString() },
            { id: 'sess-old', workspaceId: 'ws-1', title: 'Original Chat', updatedAt: new Date().toISOString() }
          ]
        } as never;
      }
      if (req.method === 'sessions.get') {
        return { mode: 'snapshot', entries: [] } as never;
      }
      return { ok: true } as never;
    });

    useAppStore.getState().sendMessageOrCommand('/fork entry-42');
    await new Promise((r) => setTimeout(r, 30));

    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.fork',
      params: { sessionId: 'sess-old', entryId: 'entry-42' }
    });
    expect(useAppStore.getState().activeChatId).toBe('sess-forked');
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).toContain('sess-forked');
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).toContain('sess-old');
    expect(useAppStore.getState().pendingDraftRestore?.text).toBe('hi');

    // Events emitted for sess-forked do not touch sess-old
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'sess-forked',
      seq: 1,
      event: { type: 'message_delta', delta: 'new branch delta' }
    });
    const oldChat = useAppStore.getState().hosts[0]!.chats.find((c) => c.id === 'sess-old')!;
    expect(oldChat.turns[0]!.reply).toBe('old reply');
  });

  it.each(['sess-old', '', undefined])('does not claim success for an unconfirmed legacy fork (%s)', async sessionId => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValueOnce({ ok: true, sessionId } as never);
    expect(await useAppStore.getState().forkFromTurn('t1')).toBe(false);
    expect(rpc).toHaveBeenCalledOnce();
    expect(useAppStore.getState()).toMatchObject({ activeChatId: 'sess-old', pendingDraftRestore: null });
    expect(toasts).toEqual([expect.stringContaining('未返回新分支 ID')]);
  });

  it('stays on original session when fork is cancelled', async () => {
    vi.spyOn(liveTransport, 'rpc').mockResolvedValueOnce({
      ok: true,
      cancelled: true,
      sessionId: 'sess-old'
    } as never);

    useAppStore.getState().sendMessageOrCommand('/fork');
    await new Promise((r) => setTimeout(r, 20));

    expect(useAppStore.getState().activeChatId).toBe('sess-old');
    expect(toasts.some((t) => /取消/.test(t))).toBe(true);
  });
});
