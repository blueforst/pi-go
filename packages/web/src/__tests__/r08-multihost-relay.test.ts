import type { TransportCallbacks } from '../lib/transport';
import { generateIdentityKeyPair } from '@pi-go/protocol';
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
    storageBag.set('pigo_device_identity_v1', JSON.stringify(generateIdentityKeyPair()));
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

  it('keeps a verified connection during presence refreshes and nonfatal Relay notices', async () => {
    const toast = vi.fn();
    let callbacks!: TransportCallbacks;
    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async params => { callbacks = params.callbacks; });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(liveTransport, 'targetHostId', 'get').mockReturnValue('host-a');
    await useAppStore.getState().connectSavedHost('host-a');
    useAppStore.setState({
      connectedHostId: 'host-a', showToast: toast,
      hosts: useAppStore.getState().hosts.map(h => h.id === 'host-a' ? { ...h, status: 'online', shortStatus: '已连接' } : h)
    });
    callbacks.onPresence?.(['host-a']);
    expect(useAppStore.getState().hosts[0]?.status).toBe('online');
    callbacks.onError?.('Relay notice');
    expect(useAppStore.getState().connectedHostId).toBe('host-a');
    expect(toast).toHaveBeenCalledWith('Relay notice');
  });

  it('releases connection-owned busy flags immediately on disconnect and ignores stale close events', async () => {
    let callbacks!: TransportCallbacks;
    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async params => { callbacks = params.callbacks; });
    await useAppStore.getState().connectSavedHost('host-a');
    const first = callbacks;
    useAppStore.setState({
      connectedHostId: 'host-a', hostPiLoading: true, hostPiUpdating: true, diskUsageLoading: true,
      piSettingsLoading: true, piSettingsSaving: true, providerSaving: true, hostFleetSyncSaving: true
    });
    first.onDisconnected?.('offline', false);
    expect(useAppStore.getState()).toMatchObject({
      connectedHostId: null, hostPiLoading: false, hostPiUpdating: false, diskUsageLoading: false,
      piSettingsLoading: false, piSettingsSaving: false, providerSaving: false, hostFleetSyncSaving: false
    });
    await useAppStore.getState().connectSavedHost('host-b');
    useAppStore.setState({ activeHostId: 'host-b', connectedHostId: 'host-b', piSettingsSaving: true });
    first.onDisconnected?.('stale', false);
    expect(useAppStore.getState()).toMatchObject({ connectedHostId: 'host-b', piSettingsSaving: true });
  });

  it('reports a device identity failure without leaving a Host stuck in connecting', async () => {
    const toast = vi.fn();
    useAppStore.setState({ showToast: toast });
    const { platformBridge } = await import('../lib/runtime');
    vi.spyOn(platformBridge, 'getOrCreateIdentity').mockRejectedValue(new Error('identity unavailable'));
    const connect = vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockResolvedValue(undefined);
    await useAppStore.getState().connectSavedHost('host-a');
    expect(connect).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('identity unavailable'));
    expect(useAppStore.getState().hosts[0]?.status).toBe('offline');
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
      if (req.method === 'providers.list') return { providers: [], warnings: ['请修复 models.json'] } as never;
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
    expect(useAppStore.getState().providerWarnings).toEqual(['请修复 models.json']);
    expect(useAppStore.getState().connectedHostId).toBe('host-a');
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

  it('saves a new relay only after successful hydration and never migrates another host', async () => {
    const updated = 'https://remote.example.com';
    const saved = () => JSON.parse(storageBag.get('pigo_paired_hosts_v1')!) as Array<{ hostId: string; relayUrl: string }>;
    const urls = () => Object.fromEntries(saved().map(h => [h.hostId, h.relayUrl]));
    let initial = true;
    vi.useFakeTimers();
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async (params) => {
      expect(params.relayUrl).toBe(updated);
      expect(params.watchedHostIds).toEqual(['host-a']);
      params.callbacks.onConnected?.('host-a', 'pub-a');
    });
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async req => {
      if (req.method === 'host.info') return { hostId: 'host-a', hostName: 'A', hostSignPub: 'pub-a' } as never;
      if (req.method === 'sessions.list' && initial) {
        initial = false;
        throw new Error('Transient read failure');
      }
      return { sessions: [], workspaces: [], providers: [], commands: [], devices: [] } as never;
    });
    try {
      await useAppStore.getState().connectSavedHost('host-a', updated);
      await vi.advanceTimersByTimeAsync(0);
      expect(urls()['host-a']).toBe('https://relay-a.example.com');
      await vi.advanceTimersByTimeAsync(1100);
      expect(urls()).toEqual({ 'host-a': updated, 'host-b': 'https://relay-b.example.com' });
      expect(useAppStore.getState().connectedHostId).toBe('host-a');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['cancel', 'failure'] as const)('restores the original host once on %s and ignores a late approval', async outcome => {
    useAppStore.setState({ connectedHostId: 'host-a' });
    const onError = vi.fn();
    const onPaired = vi.fn();
    const restore = vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockResolvedValue(undefined);
    const disconnect = vi.spyOn(liveTransport, 'disconnect').mockImplementation(() => {});
    const attempt = new AbortController();
    let callbacks!: Parameters<typeof liveTransport.pair>[0]['callbacks'];
    vi.spyOn(liveTransport, 'pair').mockImplementation(async p => { callbacks = p.callbacks; });
    await useAppStore.getState().pairHost({
      relayUrl: 'https://relay-c.test', expectedHostSignPub: 'test-pin', credentialHash: 'a'.repeat(64), signal: attempt.signal, onError, onPaired
    });
    expect(useAppStore.getState().connectedHostId).toBeNull();
    if (outcome === 'cancel') attempt.abort();
    else {
      callbacks.onDisconnected?.('配对码已过期', false);
      callbacks.onError?.('配对码已过期');
    }
    attempt.abort();
    callbacks.onConnected?.('host-c', 'pub-c');
    await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
    expect(restore.mock.calls[0]![0].hostId).toBe('host-a');
    expect(disconnect).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0);
    expect(onPaired).not.toHaveBeenCalled();
    expect(storageBag.get('pigo_paired_hosts_v1')).not.toContain('host-c');
  });

  it('does not enroll a fresh identity while reconnecting to a saved host', async () => {
    storageBag.delete('pigo_device_identity_v1');
    const toast = vi.fn();
    useAppStore.setState({ showToast: toast });
    const connect = vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockResolvedValue(undefined);
    await useAppStore.getState().connectSavedHost('host-a');
    expect(storageBag.has('pigo_device_identity_v1')).toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('本机缺少'));
    expect(useAppStore.getState().hosts[0]!.status).toBe('offline');
  });

  it('keeps a working connection and the one-time link if the device record becomes unreadable', async () => {
    storageBag.set('pigo_device_identity_v1', '{broken');
    const prior = storageBag.get('pigo_paired_hosts_v1');
    useAppStore.setState({ connectedHostId: 'host-a' });
    const pair = vi.spyOn(liveTransport, 'pair').mockResolvedValue(undefined);
    const disconnect = vi.spyOn(liveTransport, 'disconnect').mockImplementation(() => {});
    await expect(useAppStore.getState().pairHost({
      relayUrl: 'https://relay-c.test', expectedHostSignPub: 'test-pin', credentialHash: 'a'.repeat(64)
    })).rejects.toThrow('设备身份数据异常');
    expect(pair).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(useAppStore.getState().connectedHostId).toBe('host-a');
    expect(storageBag.get('pigo_paired_hosts_v1')).toBe(prior);
    expect(storageBag.get('pigo_device_identity_v1')).toBe('{broken');
  });

  it('leaves the working connection intact when cancelled before identity lookup completes', async () => {
    const attempt = new AbortController();
    useAppStore.setState({ connectedHostId: 'host-a' });
    const pair = vi.spyOn(liveTransport, 'pair').mockResolvedValue(undefined);
    const pending = useAppStore.getState().pairHost({
      relayUrl: 'https://relay-c.test', expectedHostSignPub: 'test-pin', credentialHash: 'a'.repeat(64), signal: attempt.signal
    });
    attempt.abort();
    await pending;
    expect(pair).not.toHaveBeenCalled();
    expect(useAppStore.getState().connectedHostId).toBe('host-a');
  });

  it('keeps the binding even when the app closes before first hydration finishes', async () => {
    const hydrate = vi.spyOn(useAppStore.getState(), 'hydrateFromLiveHost').mockResolvedValue(undefined);
    vi.spyOn(liveTransport, 'pair').mockImplementation(async params => {
      params.callbacks.onConnected?.('host-c', 'pub-c');
    });
    const attempt = new AbortController();
    const disconnect = vi.spyOn(liveTransport, 'disconnect').mockImplementation(() => {});
    await useAppStore.getState().pairHost({
      relayUrl: 'https://relay-c.test', expectedHostSignPub: 'test-pin', credentialHash: 'a'.repeat(64), signal: attempt.signal
    });
    attempt.abort();
    expect(disconnect).not.toHaveBeenCalled();
    expect(hydrate).toHaveBeenCalledOnce();
    expect(JSON.parse(storageBag.get('pigo_paired_hosts_v1')!)[0]).toMatchObject({
      hostId: 'host-c', hostSignPub: 'pub-c', relayUrl: 'https://relay-c.test'
    });
  });
});
