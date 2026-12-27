import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateIdentityKeyPair } from '@pi-go/protocol';
import type { DiscoveredRelayHost, HostRpcMessage } from '@pi-go/protocol';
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

describe('Web Relay auto-discovery & fleet trusted-device sync controls', () => {
  const toasts: string[] = [];

  beforeEach(() => {
    storageBag.clear();
    storageBag.set('pigo_device_identity_v1', JSON.stringify(generateIdentityKeyPair()));
    toasts.length = 0;
    storageBag.set(
      'pigo_paired_hosts_v1',
      JSON.stringify([
        { hostId: 'host-a', hostName: 'Host A', hostSignPub: 'pub-a', relayUrl: 'https://relay.example.com' }
      ])
    );
    useAppStore.setState({
      relayUrl: 'https://relay.example.com',
      hosts: [
        {
          id: 'host-a',
          name: 'Host A',
          hostSignPub: 'pub-a',
          relayUrl: 'https://relay.example.com',
          status: 'offline',
          shortStatus: '离线',
          detail: '',
          workspaces: [],
          chats: []
        }
      ],
      activeHostId: 'host-a',
      connectedHostId: null,
      trustedDevices: [],
      hostFleetDeviceSync: true,
      relayFleetSyncEnabled: true,
      hostFleetSyncSaving: false,
      showToast: (msg: string) => {
        toasts.push(msg);
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('auto-discovers sibling hosts from presence_snapshot & live host_presence, persists them, and connects on 1-click switch', async () => {
    let onPresenceCb: ((onlineIds: string[], hosts?: DiscoveredRelayHost[]) => void) | undefined;
    let onHostPresenceCb: ((hid: string, online: boolean, host?: DiscoveredRelayHost) => void) | undefined;
    const connectedCalls: Array<{ hostId: string; hostSignPub: string; relayUrl: string }> = [];

    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async (params) => {
      connectedCalls.push({
        hostId: params.hostId,
        hostSignPub: params.expectedHostSignPub,
        relayUrl: params.relayUrl
      });
      onPresenceCb = params.callbacks.onPresence;
      onHostPresenceCb = params.callbacks.onHostPresence;
    });

    await useAppStore.getState().connectSavedHost('host-a');

    // 1. Relay returns presence_snapshot with Host A + auto-discovered Host B
    onPresenceCb?.(
      ['host-a', 'host-b'],
      [
        { hostId: 'host-a', hostName: 'Host A', hostSignPub: 'pub-a', platform: 'linux' },
        { hostId: 'host-b', hostName: 'Mac Studio', hostSignPub: 'pub-b', platform: 'darwin' }
      ]
    );

    const hostB = useAppStore.getState().hosts.find((h) => h.id === 'host-b');
    expect(hostB).toMatchObject({
      id: 'host-b',
      name: 'Mac Studio',
      hostSignPub: 'pub-b',
      relayUrl: 'https://relay.example.com',
      status: 'online',
      shortStatus: '同 Relay 自动发现 · 在线'
    });
    expect(toasts).toContain('已自动发现同 Relay 主机「Mac Studio」');

    // Persisted in localStorage with hostSignPub & client-reachable relayUrl
    const saved = JSON.parse(storageBag.get('pigo_paired_hosts_v1') || '[]') as Array<{
      hostId: string;
      hostName: string;
      hostSignPub: string;
      relayUrl: string;
    }>;
    expect(saved[0]?.hostId).toBe('host-a');
    expect(saved.find((h) => h.hostId === 'host-b')).toEqual({
      hostId: 'host-b',
      hostName: 'Mac Studio',
      hostSignPub: 'pub-b',
      relayUrl: 'https://relay.example.com'
    });

    // 2. Live host_presence adds Host C when it boots later, then marks it offline on disconnect
    onHostPresenceCb?.('host-c', true, {
      hostId: 'host-c',
      hostName: 'GPU Box',
      hostSignPub: 'pub-c',
      platform: 'linux'
    });
    expect(useAppStore.getState().hosts.find((h) => h.id === 'host-c')?.status).toBe('online');
    expect(toasts).toContain('已自动发现同 Relay 主机「GPU Box」');

    onHostPresenceCb?.('host-c', false);
    expect(useAppStore.getState().hosts.find((h) => h.id === 'host-c')?.status).toBe('offline');

    // 3. 1-click switch to auto-discovered Host B connects using its hostSignPub & relayUrl
    useAppStore.getState().selectHost('host-b');
    await new Promise((r) => setTimeout(r, 10));
    expect(connectedCalls[connectedCalls.length - 1]).toEqual({
      hostId: 'host-b',
      hostSignPub: 'pub-b',
      relayUrl: 'https://relay.example.com'
    });
  });

  it('preserves pinned identities and local routes across discovery events', async () => {
    const local = { hostId: 'local', hostName: 'PC', hostSignPub: 'pc-key', relayUrl: 'ws://127.0.0.1:7788/ws/direct' };
    const saved = JSON.parse(storageBag.get('pigo_paired_hosts_v1')!);
    storageBag.set('pigo_paired_hosts_v1', JSON.stringify([...saved, local]));
    const remote = useAppStore.getState().hosts[0]!;
    const pc = { ...remote, id: local.hostId, hostSignPub: local.hostSignPub, name: 'PC', relayUrl: local.relayUrl };
    useAppStore.setState({ hosts: [remote, pc] });
    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async ({ callbacks }) => {
      callbacks.onPresence?.(['host-a', 'local'], [
        { hostId: 'host-a', hostSignPub: 'different-key', hostName: 'Wrong host' },
        { hostId: 'local', hostSignPub: 'pc-key', hostName: 'Other route' }
      ]);
      callbacks.onHostPresence?.('local', true, { hostId: 'local', hostName: 'Other route', hostSignPub: 'pc-key' });
    });
    await useAppStore.getState().connectSavedHost('host-a');
    expect(useAppStore.getState().hosts[0]).toMatchObject({ name: 'Host A', hostSignPub: 'pub-a' });
    expect(useAppStore.getState().hosts[1]).toEqual(pc);
    expect(JSON.parse(storageBag.get('pigo_paired_hosts_v1')!)).toEqual([...saved, local]);
  });

  it('leaves the active connection intact on invalid pairing input', async () => {
    const start = vi.spyOn(liveTransport, 'pair');
    useAppStore.setState({ connectedHostId: 'host-a' });
    const pair = useAppStore.getState().pairHost;
    await expect(pair({ relayUrl: 'https://relay.example.com', expectedHostSignPub: 'test-pin', credentialHash: 'bad' })).rejects.toThrow('配对链接');
    await expect(pair({ relayUrl: 'http://tauri.localhost', expectedHostSignPub: 'test-pin', credentialHash: 'a'.repeat(64) })).rejects.toThrow('Relay 地址');
    expect(start).not.toHaveBeenCalled();
    expect(useAppStore.getState().connectedHostId).toBe('host-a');
  });

  it('discovers sibling hosts immediately after pairing with one host via a link', async () => {
    let onPresenceCb: ((onlineIds: string[], hosts?: DiscoveredRelayHost[]) => void) | undefined;
    let onConnectedCb: ((hid: string, hostSignPub: string) => void) | undefined;

    vi.spyOn(liveTransport, 'pair').mockImplementation(async (params) => {
      onPresenceCb = params.callbacks.onPresence;
      onConnectedCb = params.callbacks.onConnected;
    });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      if (req.method === 'host.info') {
        return { hostId: 'host-a', hostName: 'Host A', hostSignPub: 'pub-a', platform: 'linux' } as never;
      }
      if (req.method === 'workspaces.list') return { workspaces: [] } as never;
      if (req.method === 'providers.list') return { providers: [] } as never;
      if (req.method === 'devices.list') {
        return { devices: [], fleetDeviceSync: true, relayFleetSyncEnabled: true } as never;
      }
      if (req.method === 'sessions.list') return { sessions: [] } as never;
      if (req.method === 'commands.list') return { commands: [] } as never;
      return null as never;
    });

    await useAppStore.getState().pairHost({
      relayUrl: 'https://relay.example.com',
      expectedHostSignPub: 'test-pin', credentialHash: 'a'.repeat(64)
    });
    onConnectedCb?.('host-a', 'pub-a');
    onPresenceCb?.(
      ['host-a', 'host-sibling'],
      [
        { hostId: 'host-a', hostName: 'Host A', hostSignPub: 'pub-a' },
        { hostId: 'host-sibling', hostName: 'Sibling Linux', hostSignPub: 'pub-sib' }
      ]
    );

    const sib = useAppStore.getState().hosts.find((h) => h.id === 'host-sibling');
    expect(sib).toMatchObject({
      id: 'host-sibling',
      name: 'Sibling Linux',
      hostSignPub: 'pub-sib',
      relayUrl: 'https://relay.example.com',
      status: 'online'
    });
    expect(toasts).toContain('已自动发现同 Relay 主机「Sibling Linux」');
  });

  it('does not remove a device before confirmation, across a failure or on a different host', async () => {
    const device = { id: 'phone', publicKey: 'pub', name: 'Phone', platform: 'web', addedAt: new Date().toISOString() };
    useAppStore.setState({ connectedHostId: 'host-a', trustedDevices: [device] });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('disk full'));
    const request = useAppStore.getState().revokeDevice(device.id);
    expect(useAppStore.getState().trustedDevices).toEqual([device]);
    expect(await request).toBe(false);
    expect(useAppStore.getState().trustedDevices).toEqual([device]);
    expect(toasts.at(-1)).toContain('disk full');
    let finish!: () => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ revoked: true, devices: [] });
    }));
    const late = useAppStore.getState().revokeDevice(device.id);
    useAppStore.setState({ activeHostId: 'host-b', connectedHostId: 'host-b' });
    finish();
    expect(await late).toBe(false);
    expect(useAppStore.getState().trustedDevices).toEqual([device]);
    expect(toasts).toHaveLength(1);
    rpc.mockResolvedValueOnce({ revoked: true, devices: [], relayConnected: false });
    expect(await useAppStore.getState().revokeDevice(device.id)).toBe(true);
    expect(useAppStore.getState().trustedDevices).toEqual([]);
    expect(toasts.at(-1)).not.toContain('已同步');
  });

  it('ignores old fleet updates while another host is loading', async () => {
    useAppStore.setState({ connectedHostId: 'host-a', hostFleetDeviceSync: true });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ fleetDeviceSync: false, devices: [] });
    const pending = useAppStore.getState().setHostFleetDeviceSync(false);
    useAppStore.setState({ activeHostId: 'host-b', connectedHostId: 'host-b' });
    expect(await pending).toBe(false);
    expect(useAppStore.getState().hostFleetDeviceSync).toBe(true);
    expect(toasts).toEqual([]);
  });

  it('toggles per-host fleet device sync via RPC and applies live devices_updated events', async () => {
    let onEventCb: ((msg: HostRpcMessage) => void) | undefined;
    vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockImplementation(async (params) => {
      onEventCb = params.callbacks.onEvent;
    });
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    const rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      if (req.method === 'devices.setFleetSync') {
        const enabled = Boolean((req.params as { enabled?: boolean })?.enabled);
        return { fleetDeviceSync: enabled, relayFleetSyncEnabled: true } as never;
      }
      return null as never;
    });

    await useAppStore.getState().connectSavedHost('host-a');
    useAppStore.setState({ connectedHostId: 'host-a' });

    const ok = await useAppStore.getState().setHostFleetDeviceSync(false);
    expect(ok).toBe(true);
    expect(rpcSpy).toHaveBeenCalledWith({ method: 'devices.setFleetSync', params: { enabled: false } });
    expect(useAppStore.getState().hostFleetDeviceSync).toBe(false);

    // Live devices_updated event from Host updates trustedDevices + sync flags
    onEventCb?.({
      type: 'devices_updated',
      devices: [
        {
          id: 'dev-1',
          name: 'iPad Safari',
          platform: 'web',
          publicKey: 'abcdef1234567890',
          addedAt: new Date().toISOString()
        }
      ],
      fleetDeviceSync: true,
      relayFleetSyncEnabled: false
    });

    expect(useAppStore.getState().trustedDevices).toHaveLength(1);
    expect(useAppStore.getState().trustedDevices[0]?.name).toBe('iPad Safari');
    expect(useAppStore.getState().hostFleetDeviceSync).toBe(true);
    expect(useAppStore.getState().relayFleetSyncEnabled).toBe(false);
  });
});
