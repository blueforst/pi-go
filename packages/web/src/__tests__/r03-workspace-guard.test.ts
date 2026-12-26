import { selectWorkspace } from '../store/sessionSelectors';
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

describe('R03 (Web): blocks creating a session without a valid workspace and opens picker', () => {
  let rpcSpy: { mockRestore(): void } | null = null;
  let connectedSpy: { mockRestore(): void } | null = null;

  beforeEach(() => {
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 0 个工作区',
          workspaces: [],
          chats: []
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: null,
      blankWsId: '',
      activeSheet: null,
      showToast: () => {}
    });
  });

  afterEach(() => {
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    rpcSpy = null;
    connectedSpy = null;
  });

  it('refuses to call sessions.create when host has no workspaces and opens workspace picker', () => {
    const calls: unknown[] = [];
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req) => {
      calls.push(req);
      return Promise.resolve({ sessionId: 'should-not-happen' }) as Promise<never>;
    });

    const dispatched = useAppStore.getState().sendMessageOrCommand('hello without workspace');
    expect(dispatched).toBe(false);
    expect(calls).toHaveLength(0);
    expect(useAppStore.getState().hosts[0]!.chats).toHaveLength(0);
    expect(useAppStore.getState().activeSheet).toBe('picker');
  });

  it('rejects stale removed blankWsId without falling back to workspaces[0], and uses selected 2nd workspace when valid', () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req) => {
      calls.push(req as { method: string; params?: Record<string, unknown> });
      return new Promise(() => {}) as Promise<never>;
    });

    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 2 个工作区',
          workspaces: [
            { id: 'ws-1', name: 'first', path: '/tmp/ws1', branch: 'main', files: [] },
            { id: 'ws-2', name: 'second', path: '/tmp/ws2', branch: 'main', files: [] }
          ],
          chats: []
        }
      ],
      blankWsId: 'ws-removed'
    });

    const blocked = useAppStore.getState().sendMessageOrCommand('stale ws');
    expect(blocked).toBe(false);
    expect(calls).toHaveLength(0);
    expect(useAppStore.getState().activeSheet).toBe('picker');

    useAppStore.setState({ blankWsId: 'ws-2', activeSheet: null });
    const ok = useAppStore.getState().sendMessageOrCommand('use second workspace');
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'sessions.create',
      params: { workspaceId: 'ws-2', prompt: 'use second workspace' }
    });
  });

  it('deduplicates addWorkspaceToActiveHost calls, updates host detail, and preserves activeChatId by default', async () => {
    const toasts: string[] = [];
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 1 个工作区',
          workspaces: [{ id: 'ws-1', name: 'workspace', path: '/workspace', branch: 'main', files: [] }],
          chats: [
            {
              id: 'chat-1',
              wsId: 'ws-1',
              group: '今天',
              title: 'Existing chat',
              model: 'Pi RPC',
              status: 'idle',
              unread: false,
              queuedMsg: null,
              turns: []
            }
          ]
        }
      ],
      activeChatId: 'chat-1',
      blankWsId: 'ws-1',
      showToast: (msg: string) => toasts.push(msg)
    });

    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      const r = req as { method: string; params?: { path?: string; name?: string } };
      if (r.method === 'workspaces.add' && r.params?.path?.replace(/\/+$/, '') === '/workspace') {
        return {
          workspace: { id: 'ws-1', name: 'workspace', path: '/workspace' },
          created: false
        } as never;
      }
      if (r.method === 'workspaces.add' && r.params?.path === '/workspace/api') {
        return {
          workspace: { id: 'ws-2', name: r.params.name || 'api', path: '/workspace/api' },
          created: true
        } as never;
      }
      return {} as never;
    });

    // Repeated add of existing directory must NOT duplicate workspaces or kick user out of active chat
    await useAppStore.getState().addWorkspaceToActiveHost('workspace', '/workspace/');
    let st = useAppStore.getState();
    expect(st.hosts[0]!.workspaces).toHaveLength(1);
    expect(st.activeChatId).toBe('chat-1');
    expect(toasts.at(-1)).toContain('已存在');

    // Adding a brand new directory appends once, updates host detail, and opens blank chat when requested
    await useAppStore.getState().addWorkspaceToActiveHost('api', '/workspace/api', { openBlankChat: true });
    st = useAppStore.getState();
    expect(st.hosts[0]!.workspaces).toHaveLength(2);
    expect(st.hosts[0]!.detail).toContain('2 个工作区');
    expect(st.blankWsId).toBe('ws-2');
    expect(st.activeChatId).toBeNull();
    expect(toasts.at(-1)).toContain('已添加');

    // Even if server omits `created: false`, client still deduplicates by id/path
    await useAppStore.getState().addWorkspaceToActiveHost('api', '/workspace/api');
    expect(useAppStore.getState().hosts[0]!.workspaces).toHaveLength(2);
  });

  it('supports startNewChatInWorkspace, renameWorkspace, and removeWorkspace with filter/blankWsId cleanup', async () => {
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 2 个工作区',
          workspaces: [
            { id: 'ws-1', name: 'first', path: '/tmp/ws1', branch: 'main', files: [] },
            { id: 'ws-2', name: 'second', path: '/tmp/ws2', branch: 'main', files: [] }
          ],
          chats: []
        }
      ],
      activeChatId: 'chat-existing',
      blankWsId: 'ws-2',
      sidebarWorkspaceId: 'ws-2',
      settingsOpen: true
    });

    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      const r = req as { method: string; params?: { id?: string; name?: string } };
      if (r.method === 'workspaces.rename') {
        return { workspace: { id: r.params?.id, name: r.params?.name, path: '/tmp/ws1' } } as never;
      }
      if (r.method === 'workspaces.remove') {
        return { removed: true } as never;
      }
      return {} as never;
    });

    useAppStore.getState().startNewChatInWorkspace('ws-1');
    let st = useAppStore.getState();
    expect(st.activeChatId).toBeNull();
    expect(st.blankWsId).toBe('ws-1');
    expect(st.settingsOpen).toBe(false);

    const renamedOk = await useAppStore.getState().renameWorkspace('ws-1', 'Core Repo');
    expect(renamedOk).toBe(true);
    expect(useAppStore.getState().hosts[0]!.workspaces[0]!.name).toBe('Core Repo');

    useAppStore.setState({ blankWsId: 'ws-2', sidebarWorkspaceId: 'ws-2' });
    const removedOk = await useAppStore.getState().removeWorkspace('ws-2');
    expect(removedOk).toBe(true);
    st = useAppStore.getState();
    expect(st.hosts[0]!.workspaces).toHaveLength(1);
    expect(st.hosts[0]!.detail).toContain('1 个工作区');
    expect(st.sidebarWorkspaceId).toBeNull();
    expect(st.blankWsId).toBe('ws-1');
  });

  it('discards directory results and disk usage that belong to the previous Host', async () => {
    const workspace = { id: 'shared', name: 'second', path: '/repo', branch: 'main', files: [] };
    const nextHost = { ...useAppStore.getState().hosts[0]!, id: 'h2', workspaces: [workspace] };
    const toast = vi.fn();
    useAppStore.setState({ showToast: toast });
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(async req => {
      await done;
      if (req.method === 'workspaces.add') return { workspace: { ...workspace, id: 'other', path: '/other' } };
      if (req.method === 'workspaces.rename') return { workspace: { ...workspace, name: 'renamed' } };
      if (req.method === 'workspaces.remove') return { removed: true };
      return { totalBytes: 8000, categories: [] };
    });
    const state = useAppStore.getState();
    const pending = [
      state.addWorkspaceToActiveHost('added', '/other'),
      state.renameWorkspace('shared', 'renamed'),
      state.removeWorkspace('old'),
      state.fetchDiskUsage()
    ];
    useAppStore.setState({
      activeHostId: 'h2', connectedHostId: 'h2', hosts: [nextHost], blankWsId: 'shared',
      activeSheet: 'pair', diskUsage: null, diskUsageLoading: true
    });
    finish();
    expect(await Promise.all(pending)).toEqual([null, false, false, null]);
    const after = useAppStore.getState();
    expect(after.hosts[0]).toBe(nextHost);
    expect(after.blankWsId).toBe('shared');
    expect(after.activeSheet).toBe('pair');
    expect(after.diskUsage).toBeNull();
    expect(after.diskUsageLoading).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });

  it('does not close an unrelated sheet or change a new chat selection when adding a workspace completes late', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({
      workspace: { id: 'new', name: 'new', path: '/new' }
    });
    useAppStore.setState({ activeSheet: 'picker' });
    const add = useAppStore.getState().addWorkspaceToActiveHost('new', '/new', { openBlankChat: true });
    useAppStore.setState({ activeSheet: 'pair', activeChatId: 'different', blankWsId: 'other' });
    await add;
    const after = useAppStore.getState();
    expect(after.hosts[0]?.workspaces[0]?.id).toBe('new');
    expect(after.activeChatId).toBe('different');
    expect(after.blankWsId).toBe('other');
    expect(after.activeSheet).toBe('pair');
  });
});

it('does not redirect a missing workspace to an unrelated directory', () => {
  const workspaces = ['alpha', 'beta'].map(id => ({ id, name: id, path: '/' + id, branch: 'main', files: [] }));
  expect(selectWorkspace({ workspaces }, '')).toBe(workspaces[0]);
  expect(selectWorkspace({ workspaces }, 'beta')).toBe(workspaces[1]);
  expect(selectWorkspace({ workspaces }, 'missing')).toBeNull();
  expect(selectWorkspace(null, 'beta')).toBeNull();
});
