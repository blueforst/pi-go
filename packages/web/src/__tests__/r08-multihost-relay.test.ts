import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;
const storageBag = new Map<string, string>();

beforeAll(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => storageBag.get(k) ?? null,
      setItem: (k: string, v: string) => storageBag.set(k, String(v)),
      removeItem: (k: string) => storageBag.delete(k)
    }
  });
  const mod = await import('../store/useAppStore');
  liveTransport = mod.liveTransport;
  useAppStore = mod.useAppStore;
});

describe('R08: multi-host Relay URL isolation and stale hydration guard', () => {
  beforeEach(() => {
    storageBag.clear();
    storageBag.set(
      'pigo_paired_hosts_v1',
      JSON.stringify([
        { hostId: 'host-a', hostName: 'Host A', hostSignPub: 'pub-a', relayUrl: 'https://relay-a.example.com' },
        { hostId: 'host-b', hostName: 'Host B', hostSignPub: 'pub-b', relayUrl: 'https://relay-b.example.com' }
      ])
    );
    useAppStore.setState({
      relayUrl: 'https://relay-b.example.com',
      hosts: [
        {
          id: 'host-a',
          name: 'Host A',
          hostSignPub: 'pub-a',
          relayUrl: 'https://relay-a.example.com',
          status: 'offline',
          shortStatus: '离线',
          detail: '',
          workspaces: [],
          chats: []
        },
        {
          id: 'host-b',
          name: 'Host B',
          hostSignPub: 'pub-b',
          relayUrl: 'https://relay-b.example.com',
          status: 'offline',
          shortStatus: '离线',
          detail: '',
          workspaces: [],
          chats: []
        }
      ],
      activeHostId: 'host-a',
      connectedHostId: null,
      showToast: () => {}
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists each host actual client-reachable Relay URL rather than overwriting with global relayUrl or container internal URL', async () => {
    const connectRelayUrls: string[] = [];
    let onConnCb: ((hid: string) => void) | undefined;

    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async (params) => {
      connectRelayUrls.push(params.relayUrl);
      onConnCb = params.callbacks.onConnected;
    });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      if (req.method === 'host.info') {
        return {
          hostId: 'host-a',
          hostName: 'Host A',
          hostSignPub: 'pub-a',
          platform: 'linux',
          relayUrl: 'ws://relay:8787' // container-internal URL that must NEVER be persisted
        } as never;
      }
      if (req.method === 'workspaces.list') return { workspaces: [] } as never;
      if (req.method === 'providers.list') return { providers: [] } as never;
      if (req.method === 'devices.list') return { devices: [] } as never;
      if (req.method === 'sessions.list') return { sessions: [] } as never;
      if (req.method === 'commands.list') return { commands: [] } as never;
      return null as never;
    });

    await useAppStore.getState().connectSavedHost('host-a');
    expect(connectRelayUrls).toEqual(['https://relay-a.example.com']);
    onConnCb?.('host-a');
    await new Promise((r) => setTimeout(r, 20));

    const saved = JSON.parse(storageBag.get('pigo_paired_hosts_v1') || '[]') as Array<{
      hostId: string;
      relayUrl: string;
    }>;
    const recA = saved.find((h) => h.hostId === 'host-a');
    const recB = saved.find((h) => h.hostId === 'host-b');
    expect(recA?.relayUrl).toBe('https://relay-a.example.com');
    expect(recB?.relayUrl).toBe('https://relay-b.example.com');
    expect(useAppStore.getState().hosts.find((h) => h.id === 'host-a')?.relayUrl).toBe('https://relay-a.example.com');
  });

  it('ignores late hydration from previous host after switching hosts A -> B', async () => {
    const callbacksByHost = new Map<string, (hid: string) => void>();
    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async (params) => {
      if (params.callbacks.onConnected) {
        callbacksByHost.set(params.hostId, params.callbacks.onConnected);
      }
    });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);

    let resolveHostAInfo!: (val: unknown) => void;
    let callPhase: 'a' | 'b' = 'a';
    vi.spyOn(liveTransport, 'rpc').mockImplementation((req) => {
      if (req.method === 'host.info') {
        if (callPhase === 'a') {
          return new Promise<unknown>((resolve) => {
            resolveHostAInfo = resolve;
          }) as Promise<never>;
        }
        return Promise.resolve({
          hostId: 'host-b',
          hostName: 'Host B',
          hostSignPub: 'pub-b',
          platform: 'linux'
        }) as Promise<never>;
      }
      if (req.method === 'workspaces.list') return Promise.resolve({ workspaces: [] }) as Promise<never>;
      if (req.method === 'providers.list') return Promise.resolve({ providers: [] }) as Promise<never>;
      if (req.method === 'devices.list') return Promise.resolve({ devices: [] }) as Promise<never>;
      if (req.method === 'sessions.list') return Promise.resolve({ sessions: [] }) as Promise<never>;
      if (req.method === 'commands.list') return Promise.resolve({ commands: [] }) as Promise<never>;
      return Promise.resolve(null) as Promise<never>;
    });

    // Connect A and trigger hydration (still pending on host.info)
    await useAppStore.getState().connectSavedHost('host-a');
    callbacksByHost.get('host-a')?.('host-a');

    // Switch to B and complete hydration immediately
    callPhase = 'b';
    await useAppStore.getState().connectSavedHost('host-b');
    callbacksByHost.get('host-b')?.('host-b');
    await new Promise((r) => setTimeout(r, 20));
    expect(useAppStore.getState().activeHostId).toBe('host-b');
    expect(useAppStore.getState().connectedHostId).toBe('host-b');

    // Now Host A's delayed host.info finally resolves -> MUST NOT hijack activeHostId or overwrite relayUrl
    resolveHostAInfo({
      hostId: 'host-a',
      hostName: 'Host A',
      hostSignPub: 'pub-a',
      platform: 'linux'
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(useAppStore.getState().activeHostId).toBe('host-b');
    expect(useAppStore.getState().connectedHostId).toBe('host-b');
    const saved = JSON.parse(storageBag.get('pigo_paired_hosts_v1') || '[]') as Array<{
      hostId: string;
      relayUrl: string;
    }>;
    expect(saved.find((h) => h.hostId === 'host-a')?.relayUrl).toBe('https://relay-a.example.com');
    expect(saved.find((h) => h.hostId === 'host-b')?.relayUrl).toBe('https://relay-b.example.com');
  });
});
