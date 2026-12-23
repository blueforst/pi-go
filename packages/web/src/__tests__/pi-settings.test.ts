import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PI_RUNTIME_PROFILE, type PiSettingsState } from '@pi-go/protocol';
import type { liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;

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
    expect(toasts.at(-1)).toContain('运行中会话');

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
});
