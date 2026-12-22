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

describe('R11 (Web): queues extension_ui_request dialogs, sends extensionUi.respond, and closes on ui_request_resolved', () => {
  beforeEach(() => {
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: '',
          workspaces: [],
          chats: []
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      pendingUiRequests: [],
      showToast: () => {}
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('handles extension_ui_request, responds via extensionUi.respond, ignores notify, and dismisses on ui_request_resolved', async () => {
    const calls: unknown[] = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      calls.push(req);
      return { handled: true } as never;
    });

    // Notify arrives as session_event -> must NOT add to pendingUiRequests
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 's1',
      seq: 1,
      event: { type: 'extension_ui_request', id: 'n-1', method: 'notify', message: 'hello' }
    });
    expect(useAppStore.getState().pendingUiRequests).toHaveLength(0);

    // Interactive confirm dialog arrives
    useAppStore.getState().handleLiveHostEvent({
      type: 'extension_ui_request',
      sessionId: 's1',
      requestId: 'q-42',
      kind: 'confirm',
      payload: { title: 'Confirm?', message: 'Run tool?' }
    });
    expect(useAppStore.getState().pendingUiRequests).toHaveLength(1);
    expect(useAppStore.getState().pendingUiRequests[0]?.requestId).toBe('q-42');

    // Second dialog arrives
    useAppStore.getState().handleLiveHostEvent({
      type: 'extension_ui_request',
      sessionId: 's1',
      requestId: 'q-43',
      kind: 'select',
      payload: { title: 'Pick', options: ['A', 'B'] }
    });
    expect(useAppStore.getState().pendingUiRequests).toHaveLength(2);

    // Another peer resolves q-43 -> removed immediately
    useAppStore.getState().handleLiveHostEvent({
      type: 'ui_request_resolved',
      sessionId: 's1',
      requestId: 'q-43'
    });
    expect(useAppStore.getState().pendingUiRequests.map((r) => r.requestId)).toEqual(['q-42']);

    // Local user confirms q-42
    await useAppStore.getState().respondExtensionUi('q-42', { confirmed: true });
    expect(calls).toEqual([
      {
        method: 'extensionUi.respond',
        params: { sessionId: 's1', requestId: 'q-42', confirmed: true, cancelled: false }
      }
    ]);
    expect(useAppStore.getState().pendingUiRequests).toHaveLength(0);
  });

  it('E1: hydrateFromLiveHost restores pending dialogs via extensionUi.list, merges live races, and clears on session_deleted or host switch', async () => {
    let resolveUiList!: (val: unknown) => void;
    const uiListPromise = new Promise((r) => {
      resolveUiList = r;
    });

    vi.spyOn(liveTransport, 'rpc').mockImplementation((req) => {
      if (req.method === 'host.info') {
        return Promise.resolve({
          hostId: 'h1',
          hostName: 'Host 1',
          hostSignPub: 'pub1',
          platform: 'linux'
        }) as Promise<never>;
      }
      if (req.method === 'workspaces.list') {
        return Promise.resolve({ workspaces: [{ id: 'ws-1', name: 'repo', path: '/repo' }] }) as Promise<never>;
      }
      if (req.method === 'providers.list') {
        return Promise.resolve({ providers: [], defaultModel: '' }) as Promise<never>;
      }
      if (req.method === 'devices.list') {
        return Promise.resolve({ devices: [] }) as Promise<never>;
      }
      if (req.method === 'sessions.list') {
        return Promise.resolve({
          sessions: [{ id: 's1', workspaceId: 'ws-1', title: 'Session 1', running: false }]
        }) as Promise<never>;
      }
      if (req.method === 'commands.list') {
        return Promise.resolve({ commands: [] }) as Promise<never>;
      }
      if (req.method === 'plugins.magicContext.getConfig') {
        return Promise.resolve(null) as Promise<never>;
      }
      if (req.method === 'extensionUi.list') {
        return uiListPromise as Promise<never>;
      }
      return Promise.resolve({ handled: true }) as Promise<never>;
    });

    // Simulate disconnect clearing local pendingUiRequests
    useAppStore.setState({ pendingUiRequests: [] });

    // Start reconnect hydration
    const hydrateP = useAppStore.getState().hydrateFromLiveHost('h1', { relayUrl: 'http://relay.local' });

    // While hydrate is in flight: q-resolved is settled by another peer, and q-live arrives live
    useAppStore.getState().handleLiveHostEvent({
      type: 'ui_request_resolved',
      sessionId: 's1',
      requestId: 'q-resolved'
    });
    useAppStore.getState().handleLiveHostEvent({
      type: 'extension_ui_request',
      sessionId: 's1',
      requestId: 'q-live',
      kind: 'input',
      payload: { title: 'Live Input' }
    });

    // Now extensionUi.list responds with q-kept and stale q-resolved
    resolveUiList({
      requests: [
        { sessionId: 's1', requestId: 'q-kept', kind: 'confirm', payload: { title: 'Still Pending?' } },
        { sessionId: 's1', requestId: 'q-resolved', kind: 'confirm', payload: { title: 'Already Answered' } }
      ]
    });
    await hydrateP;

    // q-kept and q-live restored; q-resolved excluded!
    expect(useAppStore.getState().pendingUiRequests.map((r) => r.requestId)).toEqual(['q-kept', 'q-live']);

    // session_deleted removes all dialogs belonging to s1
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 's1',
      seq: 0,
      event: { type: 'session_deleted' }
    });
    expect(useAppStore.getState().pendingUiRequests).toHaveLength(0);

    // Switching hosts clears any dialogs from previous host
    useAppStore.setState((s) => ({
      hosts: [
        ...s.hosts,
        {
          id: 'h2',
          name: 'Host 2',
          status: 'offline',
          shortStatus: '离线',
          detail: '',
          workspaces: [],
          chats: []
        }
      ],
      pendingUiRequests: [{ sessionId: 's1', requestId: 'q-h1', kind: 'confirm', payload: {} }]
    }));
    vi.spyOn(useAppStore.getState(), 'connectSavedHost').mockResolvedValue(undefined);
    useAppStore.getState().selectHost('h2');
    expect(useAppStore.getState().pendingUiRequests).toHaveLength(0);
  });
});
