import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PI_RUNTIME_PROFILE, type PiSettingsState } from '@pi-go/protocol';
import type { liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;

const configA = {
  installed: true, configPath: 'a', enabled: false, historianModel: 'old', dreamerModel: '',
  dreamerEnabled: false, executeThresholdPct: 65
};
const configB = { ...configA, configPath: 'b', historianModel: 'updated' };

function deferred() {
  let resolve!: (data: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

function makeState(overrides: Partial<PiSettingsState> = {}): PiSettingsState {
  return {
    hostId: 'h1',
    hostName: 'Host 1',
    platform: 'linux',
    relaySynced: true,
    globalConfigured: true,
    globalDefaults: {
      profile: { ...DEFAULT_PI_RUNTIME_PROFILE },
      revision: 1,
      updatedAt: '2026-12-23T00:00:00.000Z',
      updatedByHostId: 'h1',
      updatedByHostName: 'Host 1'
    },
    overrideEnabled: false,
    hostOverride: null,
    effective: { ...DEFAULT_PI_RUNTIME_PROFILE },
    magicContextInstalled: false,
    ...overrides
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

describe('Web Store: Pi runtime settings fetch, global sync, per-host override, and live push', () => {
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
          detail: 'linux · 1 个工作区',
          workspaces: [],
          chats: []
        },
        {
          id: 'h2',
          name: 'Host 2',
          status: 'online',
          shortStatus: '在线',
          detail: 'darwin · 1 个工作区',
          workspaces: [],
          chats: []
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      piSettings: null,
      magicContextConfig: null,
      piSettingsLoading: false,
      piSettingsSaving: false,
      showToast: () => {}
    });
  });

  afterEach(() => {
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    rpcSpy = null;
    connectedSpy = null;
  });

  it('provisions search tools only on an explicit save for the running desktop Host', async () => {
    const initial = useAppStore.getState();
    const previous = makeState();
    const enabled = makeState({ effective: { ...DEFAULT_PI_RUNTIME_PROFILE, enabledTools: ['read', 'grep'] } });
    const env = {
      canRepairDependencies: true, canSetupSearchTools: true, dependenciesReady: true,
      hostRunning: true, hostDirectUrl: 'http://127.0.0.1:17835'
    };
    const repair = vi.fn().mockResolvedValue({ ok: true, output: 'configured' });
    const route = vi.spyOn(liveTransport, 'activeRelayUrl', 'get');
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: {
      kind: 'desktop-tauri', repairLocalDependencies: repair, getDesktopEnvStatus: async () => env
    } });
    const result = (state: PiSettingsState) => ({
      state, syncedToRelay: false, activeRunningWorkers: 0, recycledIdleWorkers: 0
    });
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue(result(enabled));
    rpcSpy = rpc;
    const save = async () => {
      useAppStore.setState({ piSettings: previous });
      await initial.updateGlobalPiSettings(enabled.effective);
    };
    try {
      await initial.fetchDesktopEnvStatus();
      for (const url of ['https://relay.test', 'http://127.0.0.1:17835', 'ws://127.0.0.1:7788/ws/direct']) {
        route.mockReturnValue(url);
        await save();
      }
      route.mockReturnValue('ws://127.0.0.1:17835/ws/direct');
      useAppStore.setState({ piSettings: previous });
      initial.handleLiveHostEvent({ type: 'pi_settings_updated', state: enabled });
      await initial.updateGlobalPiSettings(enabled.effective);
      rpc.mockResolvedValueOnce(result({ ...enabled, overrideEnabled: true }));
      await save();
      rpc.mockImplementationOnce(async () => {
        initial.handleLiveHostEvent({ type: 'pi_settings_updated', state: makeState() });
        return result(enabled);
      });
      await save();
      expect(repair).not.toHaveBeenCalled();
      await save();
      expect(repair).toHaveBeenCalledTimes(1);
      expect(repair).toHaveBeenCalledWith(expect.any(Function), { port: 17835, offline: false });
      await vi.waitFor(() => expect(useAppStore.getState().desktopRuntimeTask).toBeNull());
      const offline = { ...enabled.effective, offline: true };
      rpc.mockResolvedValueOnce(result(makeState({ effective: offline, overrideEnabled: true })));
      useAppStore.setState({ piSettings: previous });
      await initial.updateHostPiOverride(true, offline);
      expect(repair).toHaveBeenLastCalledWith(expect.any(Function), { port: 17835, offline: true });
      await vi.waitFor(() => expect(useAppStore.getState().desktopRuntimeTask).toBeNull());
    } finally {
      route.mockRestore();
      vi.unstubAllGlobals();
      useAppStore.setState(initial, true);
    }
  });

  it('fetches, updates global defaults, toggles host override, and applies pi_settings_updated events', async () => {
    const toasts: string[] = [];
    useAppStore.setState({ showToast: (m: string) => toasts.push(m) });

    const initialState = makeState();
    const globalUpdatedProfile = {
      ...DEFAULT_PI_RUNTIME_PROFILE,
      enabledTools: ['read', 'grep'] as typeof DEFAULT_PI_RUNTIME_PROFILE.enabledTools
    };
    const hostOverrideProfile = {
      ...DEFAULT_PI_RUNTIME_PROFILE,
      toolsEnabled: false
    };

    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      const r = req as { method: string; params?: Record<string, unknown> };
      if (r.method === 'piSettings.get') {
        return initialState as never;
      }
      if (r.method === 'piSettings.updateGlobal') {
        return {
          state: makeState({
            globalDefaults: {
              ...initialState.globalDefaults,
              revision: 2,
              profile: globalUpdatedProfile
            },
            effective: globalUpdatedProfile
          }),
          recycledIdleWorkers: 1,
          activeRunningWorkers: 0,
          syncedToRelay: true
        } as never;
      }
      if (r.method === 'piSettings.updateHostOverride') {
        return {
          state: makeState({
            overrideEnabled: Boolean(r.params?.overrideEnabled),
            hostOverride: hostOverrideProfile,
            effective: r.params?.overrideEnabled ? hostOverrideProfile : globalUpdatedProfile
          }),
          recycledIdleWorkers: 0,
          activeRunningWorkers: 1,
          syncedToRelay: false
        } as never;
      }
      return {} as never;
    });

    await useAppStore.getState().fetchPiSettings();
    expect(useAppStore.getState().piSettings?.hostId).toBe('h1');

    await useAppStore.getState().updateGlobalPiSettings(globalUpdatedProfile);
    expect(useAppStore.getState().piSettings?.effective.enabledTools).toEqual(['read', 'grep']);
    expect(toasts.at(-1)).toContain('同步至所有宿主机');

    await useAppStore.getState().updateHostPiOverride(true, hostOverrideProfile);
    expect(useAppStore.getState().piSettings?.overrideEnabled).toBe(true);
    expect(useAppStore.getState().piSettings?.effective.toolsEnabled).toBe(false);
    expect(toasts.at(-1)).toContain('下次使用时加载新配置');

    // Live push from Host updates state directly
    const pushed = makeState({
      globalDefaults: {
        ...initialState.globalDefaults,
        revision: 3,
        profile: { ...DEFAULT_PI_RUNTIME_PROFILE, cacheWarming: 'off' }
      }
    });
    useAppStore.getState().handleLiveHostEvent({ type: 'pi_settings_updated', state: pushed });
    expect(useAppStore.getState().piSettings?.globalDefaults.revision).toBe(3);
    expect(useAppStore.getState().piSettings?.globalDefaults.profile.cacheWarming).toBe('off');
  });

  it('ignores settings reads and writes that finish after switching hosts', async () => {
    const toast = vi.fn();
    useAppStore.setState({ showToast: toast });
    const pending = deferred();
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(() => pending.promise);
    const state = useAppStore.getState();
    const read = state.fetchPiSettings();
    const save = state.updateGlobalPiSettings(DEFAULT_PI_RUNTIME_PROFILE);
    const plugin = state.updateMagicContextConfig({ enabled: false });
    const next = makeState({ hostId: 'h2' });
    useAppStore.setState({ activeHostId: 'h2', connectedHostId: 'h2', piSettings: next, magicContextConfig: configB });
    pending.resolve({ ...configA, ...makeState(), state: makeState() });
    expect(await Promise.all([read, save, plugin])).toEqual([null, null, null]);
    expect(useAppStore.getState().piSettings).toBe(next);
    expect(useAppStore.getState().magicContextConfig).toBe(configB);
    expect(toast).not.toHaveBeenCalled();
  });

  it('does not let a late refresh replace a newer live push or a saved plugin config', async () => {
    const oldPi = deferred();
    const oldPlugin = deferred();
    rpcSpy = vi.spyOn(liveTransport, 'rpc')
      .mockReturnValueOnce(oldPi.promise)
      .mockReturnValueOnce(oldPlugin.promise)
      .mockResolvedValueOnce(configB);
    const state = useAppStore.getState();
    const readPi = state.fetchPiSettings();
    const readPlugin = state.fetchMagicContextConfig();
    const pushed = makeState({ overrideEnabled: true });
    state.handleLiveHostEvent({ type: 'pi_settings_updated', state: pushed });
    await state.updateMagicContextConfig({ historianModel: configB.historianModel });
    oldPi.resolve(makeState());
    oldPlugin.resolve(configA);
    await Promise.all([readPi, readPlugin]);
    expect(useAppStore.getState().piSettings).toBe(pushed);
    expect(useAppStore.getState().magicContextConfig).toBe(configB);
    expect(useAppStore.getState().piSettingsLoading).toBe(false);
    state.handleLiveHostEvent({ type: 'pi_settings_updated', state: makeState({ hostId: 'h2' }) });
    expect(useAppStore.getState().piSettings).toBe(pushed);
  });

  it('serializes saves per settings section and allows an explicit retry after failure', async () => {
    const pi = deferred();
    const plugin = deferred();
    const rpc = vi.spyOn(liveTransport, 'rpc')
      .mockReturnValueOnce(pi.promise)
      .mockReturnValueOnce(plugin.promise)
      .mockResolvedValueOnce({ state: makeState() });
    rpcSpy = rpc;
    const state = useAppStore.getState();
    const writes = [
      state.updateGlobalPiSettings(DEFAULT_PI_RUNTIME_PROFILE),
      state.updateMagicContextConfig({ enabled: false }),
      state.updateHostPiOverride(true, DEFAULT_PI_RUNTIME_PROFILE),
      state.updateMagicContextConfig({ enabled: true })
    ];
    pi.reject(new Error('Interrupted'));
    plugin.resolve(configA);
    const results = await Promise.all(writes);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(results).toEqual([null, configA, null, null]);
    expect(useAppStore.getState().piSettingsSaving).toBe(false);
    expect(await state.updateGlobalPiSettings(DEFAULT_PI_RUNTIME_PROFILE)).toBeTruthy();
  });

  it('keeps live device and Pi settings changes received during a slow session listing', async () => {
    const sessions = deferred();
    const state = useAppStore.getState();
    const pushed = makeState({ overrideEnabled: true });
    const old = { publicKey: 'old', name: 'Old phone', platform: 'web', id: 'phone', addedAt: '2026-01-01' };
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(async req => {
      if (req.method === 'host.info') return { hostId: 'h1', hostName: 'First', hostSignPub: 'pub-1' };
      if (req.method === 'piSettings.get') return makeState();
      if (req.method === 'sessions.list') return sessions.promise;
      if (req.method === 'devices.list') return { devices: [old], fleetDeviceSync: true };
      return { workspaces: [], providers: [], commands: [], requests: [] };
    });
    const load = state.hydrateFromLiveHost('h1', { relayUrl: 'https://relay.invalid' });
    await Promise.resolve();
    state.handleLiveHostEvent({ type: 'pi_settings_updated', state: pushed });
    state.handleLiveHostEvent({ type: 'devices_updated', devices: [], fleetDeviceSync: false, relayFleetSyncEnabled: true });
    sessions.resolve({ sessions: [] });
    await load;
    expect(useAppStore.getState().piSettings).toBe(pushed);
    expect(useAppStore.getState().trustedDevices).toEqual([]);
    expect(useAppStore.getState().hostFleetDeviceSync).toBe(false);
  });
});
