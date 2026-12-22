import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem, liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;

function makeChat(id: string, extra: Partial<ChatItem> = {}): ChatItem {
  return {
    id,
    wsId: 'ws-1',
    group: '今天',
    title: `Chat ${id}`,
    status: 'idle',
    unread: false,
    model: 'Model',
    loaded: true,
    pinned: false,
    archived: false,
    turns: [{ id: 't1', userText: 'hi', steps: [], reply: 'ok', stats: '', changedFiles: [] }],
    queuedMsg: null,
    ...extra
  };
}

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

describe('R04 (Web): safe delete awaits host confirmation, blocks offline persisted deletes, and reports batch partial failures', () => {
  let rpcSpy: { mockRestore(): void } | null = null;
  let connectedSpy: { mockRestore(): void } | null = null;
  let toasts: string[] = [];

  beforeEach(() => {
    toasts = [];
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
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
            makeChat('sess-1', { pinned: true, title: 'Keep Me' }),
            makeChat('pending-draft-1', { title: 'Unsaved Draft' })
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: 'sess-1',
      showToast: (msg: string) => {
        toasts.push(msg);
      }
    });
  });

  afterEach(() => {
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    rpcSpy = null;
    connectedSpy = null;
  });

  it('keeps persisted chat intact when offline, while allowing discarding unsaved pending drafts', async () => {
    connectedSpy?.mockRestore();
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(false);

    const persistedOk = await useAppStore.getState().deleteChat('sess-1');
    expect(persistedOk).toBe(false);
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).toContain('sess-1');
    expect(useAppStore.getState().activeChatId).toBe('sess-1');
    expect(toasts.some((t) => /离线|未连接|无法删除/.test(t))).toBe(true);

    const draftOk = await useAppStore.getState().deleteChat('pending-draft-1');
    expect(draftOk).toBe(true);
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).not.toContain('pending-draft-1');
  });

  it('keeps chat, title, pin, and selection when host RPC rejects or returns unconfirmed deleted:false', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('SESSION_DELETE_FAILED: EACCES'));

    const ok1 = await useAppStore.getState().deleteChat('sess-1');
    expect(ok1).toBe(false);
    const remaining1 = useAppStore.getState().hosts[0]!.chats.find((c) => c.id === 'sess-1');
    expect(remaining1).toMatchObject({ id: 'sess-1', title: 'Keep Me', pinned: true });
    expect(useAppStore.getState().activeChatId).toBe('sess-1');
    expect(toasts[toasts.length - 1]).toMatch(/失败/);

    // Old host returning deleted:false without status:'not_found' must also keep the chat
    rpcSpy.mockRestore();
    rpcSpy = vi
      .spyOn(liveTransport, 'rpc')
      .mockResolvedValueOnce({ ok: true, deleted: false } as never);

    const ok2 = await useAppStore.getState().deleteChat('sess-1');
    expect(ok2).toBe(false);
    expect(useAppStore.getState().hosts[0]!.chats.find((c) => c.id === 'sess-1')).toBeDefined();

    // Explicit idempotent not_found removes stale item with an explicit toast
    rpcSpy.mockRestore();
    rpcSpy = vi
      .spyOn(liveTransport, 'rpc')
      .mockResolvedValueOnce({ ok: true, deleted: false, status: 'not_found', alreadyGone: true } as never);

    const ok3 = await useAppStore.getState().deleteChat('sess-1');
    expect(ok3).toBe(true);
    expect(useAppStore.getState().hosts[0]!.chats.find((c) => c.id === 'sess-1')).toBeUndefined();
    expect(useAppStore.getState().activeChatId).toBeNull();
    expect(toasts[toasts.length - 1]).toMatch(/不存在/);
  });

  it('batch deleteAllArchivedChats keeps failed items for retry and summarizes 2 succeeded + 1 failed', async () => {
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
            makeChat('arch-1', { archived: true }),
            makeChat('arch-2', { archived: true }),
            makeChat('arch-3', { archived: true }),
            makeChat('active-1', { archived: false })
          ]
        }
      ],
      activeChatId: 'active-1'
    });

    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req) => {
      const sid = 'params' in req ? (req.params as { sessionId?: string } | undefined)?.sessionId : undefined;
      if (sid === 'arch-2') {
        return Promise.reject(new Error('SESSION_DELETE_FAILED: EROFS'));
      }
      return Promise.resolve({ ok: true, deleted: true, status: 'deleted' }) as Promise<never>;
    });

    const summary = await useAppStore.getState().deleteAllArchivedChats();
    expect(summary).toMatchObject({ succeeded: 2, failed: 1 });
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).toEqual(['arch-2', 'active-1']);
    expect(toasts[toasts.length - 1]).toMatch(/2.*1.*失败|失败.*1/);

    // Retrying now succeeds for arch-2
    rpcSpy.mockRestore();
    rpcSpy = vi
      .spyOn(liveTransport, 'rpc')
      .mockResolvedValue({ ok: true, deleted: true, status: 'deleted' } as never);
    const retrySummary = await useAppStore.getState().deleteAllArchivedChats();
    expect(retrySummary).toMatchObject({ succeeded: 1, failed: 0 });
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).toEqual(['active-1']);
  });

  it('halts batch deleteAllArchivedChats immediately upon SESSION_READ_ERROR and preserves remaining chats', async () => {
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
            makeChat('arch-1', { archived: true, pinned: true }),
            makeChat('arch-2', { archived: true }),
            makeChat('arch-3', { archived: true })
          ]
        }
      ],
      activeChatId: null
    });

    const attempted: string[] = [];
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req) => {
      const sid = 'params' in req ? (req.params as { sessionId?: string } | undefined)?.sessionId : undefined;
      if (sid) attempted.push(sid);
      return Promise.reject(new Error('SESSION_READ_ERROR: permission denied'));
    });

    const summary = await useAppStore.getState().deleteAllArchivedChats();
    expect(summary).toMatchObject({ succeeded: 0, alreadyGone: 0, failed: 3 });
    // Must stop immediately after first directory read error rather than attempting remaining deletes
    expect(attempted).toEqual(['arch-1']);
    expect(useAppStore.getState().hosts[0]!.chats.map((c) => c.id)).toEqual(['arch-1', 'arch-2', 'arch-3']);
    expect(toasts[toasts.length - 1]).toMatch(/读取异常|中止批量清理/);
  });
});
