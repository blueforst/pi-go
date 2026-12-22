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
});
