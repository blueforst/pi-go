import { bytesToBase64Url, utf8ToBytes, type InstallProgress } from '@pi-go/protocol';
import { parsePairingLink } from '../lib/pairingLink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientSocketAddress, isLocalHostRoute, relayAddress } from '../lib/connectionAddress';
import { workspaceName, workspacePathKey } from '../lib/workspacePath';
import { detectPlatformBridge, initNativeBridge } from '../lib/platform';
import { runClientUpdateCheck } from '../lib/updater';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Desktop routing', () => {
  it('retains the pinned host identity and normalizes the linked Relay before pairing', () => {
    const link = (payload: unknown) => '#pair=' + bytesToBase64Url(utf8ToBytes(JSON.stringify(payload)));
    const relay = 'https://old.example';
    const hint = { v: 1, code: 'abcd2345', hostSignPub: 'pin', relayUrl: 'wss://relay.test/sub/ws/host/' };
    expect(parsePairingLink(link(hint), relay)).toEqual({
      code: 'ABCD-2345', relayUrl: 'https://relay.test/sub', expectedHostSignPub: 'pin'
    });
    expect(parsePairingLink(link({ code: 'ABCD2345' }), relay)).toEqual({ code: 'ABCD-2345', relayUrl: relay });
    for (const bad of [{ relayUrl: 'https://name:secret@relay.test' }, { hostSignPub: [] }, { v: 2 }, { code: 'bad' }]) {
      expect(parsePairingLink(link({ ...hint, ...bad }), relay)).toBeNull();
    }
    expect(parsePairingLink('#pair=bad', relay)).toBeNull();
  });

  it('keeps reverse proxy prefixes and permits a real loopback Relay', () => {
    expect(relayAddress('  wss://Relay.example/pigo/ws/host/ ')).toBe('https://relay.example/pigo');
    expect(clientSocketAddress('https://relay.example/pigo/ws/client')).toBe('wss://relay.example/pigo/ws/client');
    expect(clientSocketAddress('http://127.0.0.1:6688')).toBe('ws://127.0.0.1:6688/ws/client');
    expect(clientSocketAddress('ws://127.0.0.1:7788/ws/direct')).toBe('ws://127.0.0.1:7788/ws/direct');
  });

  it('does not interpret the app origin, credentials, or remote direct endpoints as a Relay', () => {
    for (const raw of [
      'http://tauri.localhost/', 'http://127.0.0.1:0', 'https://ipc.localhost', 'file:///C:/pi-go', 'https://user:pass@relay.example',
      'https://relay.example?token=secret', 'https://relay.example/#fragment',
      'ws://other.example:7788/ws/direct', 'ws://127.0.0.1:0/ws/direct', 'ws://127.0.0.1:65536/ws/direct'
    ]) {
      expect(isLocalHostRoute(raw)).toBe(false);
      expect(relayAddress(raw)).toBe('');
      expect(() => clientSocketAddress(raw)).toThrow();
    }
  });

  it('boots Tauri with no Relay and asks the shell for local pairing only when requested', async () => {
    const result = { directUrl: 'ws://127.0.0.1:7788/ws/direct', hostSignPub: 'pub', code: 'ABCD-2345' };
    const invoke = vi.fn(async () => result);
    vi.stubGlobal('window', {
      location: { protocol: 'http:', href: 'http://tauri.localhost/' }, __TAURI_INTERNALS__: { invoke }
    });
    const getItem = vi.fn().mockReturnValue('http://tauri.localhost');
    vi.stubGlobal('localStorage', { getItem });
    initNativeBridge();
    const bridge = detectPlatformBridge();
    expect(bridge.defaultRelayUrl()).toBe('');
    const fetchImpl = vi.fn();
    const state = await runClientUpdateCheck({ bridge, relayUrl: '', fetchImpl, onStatus: vi.fn() });
    expect(state.phase).toBe('idle');
    expect(invoke).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await bridge.pairLocalHost?.()).toEqual(result);
    expect(invoke).toHaveBeenCalledWith('pair_local_host');
    getItem.mockReturnValue('wss://relay.example/pi-go/ws/client');
    expect(bridge.defaultRelayUrl()).toBe('https://relay.example/pi-go');
  });

  it('validates the Windows artifact and sends its size and checksum to native code', async () => {
    const invoke = vi.fn(async () => 'windows-x86_64');
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { invoke } });
    const source = 'https://relay.example/desk';
    const entry = { url: '/updates/desktop/setup.exe', size: 42, sha256: 'a'.repeat(64), minRuntimeVersion: '0.1.0' };
    const payload = {
      schemaVersion: 1, target: 'desktop', version: '0.2.0', buildId: 'win-test',
      publishedAt: '2026-12-26T07:00:00Z', platforms: { 'windows-x86_64': entry }
    };
    const fetchManifest = vi.fn(async () => Response.json({ payload, trust: 'relay' }));
    vi.stubGlobal('fetch', fetchManifest);
    const bridge = detectPlatformBridge();
    const update = await bridge.checkAppUpdate!(source);
    const url = source + entry.url;
    expect(fetchManifest).toHaveBeenCalledWith(source + '/updates/desktop/manifest.json', { cache: 'no-store' });
    expect(update).toMatchObject({ available: true, downloadUrl: url, size: entry.size, platformKey: 'windows-x86_64' });
    await bridge.downloadAppUpdate!(update!);
    expect(invoke).toHaveBeenCalledWith('download_app_update', {
      version: payload.version, url, expectedSha256: entry.sha256, expectedSize: entry.size
    });
    entry.minRuntimeVersion = '99.0.0';
    expect(await bridge.checkAppUpdate!(source)).toBeNull();
    entry.size = 0.5;
    await expect(bridge.checkAppUpdate!(source)).rejects.toThrow('桌面端更新清单无效');
    entry.size = 42;
    entry.sha256 = 'invalid';
    await expect(bridge.checkAppUpdate!(source)).rejects.toThrow('桌面端更新清单无效');
  });

  it.each([
    { relayUrl: '', running: false, probes: 0, connections: 0 },
    { relayUrl: 'https://relay.example', running: true, probes: 0, connections: 1 },
    { relayUrl: 'ws://127.0.0.1:7788/ws/direct', running: false, probes: 0, connections: 0 },
    { relayUrl: 'ws://127.0.0.1:7788/ws/direct', running: true, probes: 1, connections: 1 }
  ])('only probes desktop tools when restoring a live local connection $relayUrl $running', async ({
    relayUrl, running, probes, connections
  }) => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const saved = { hostId: 'pc', hostName: 'PC', hostSignPub: 'pinned-key', relayUrl };
    const getDesktopEnvStatus = vi.fn().mockResolvedValue({ hostRunning: running });
    const connectSavedHost = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'pigo_paired_hosts_v1' && relayUrl ? JSON.stringify([saved]) : null
    });
    vi.stubGlobal('window', {
      location: { hash: '' },
      __PIGO_NATIVE_BRIDGE__: {
        kind: 'desktop-tauri', getDesktopEnvStatus, localHostStatus: async () => ({ running })
      }
    });
    useAppStore.setState({ checkClientUpdate: vi.fn(), connectSavedHost, desktopEnv: null });
    try {
      await useAppStore.getState().bootstrapConnection();
      expect(getDesktopEnvStatus).toHaveBeenCalledTimes(probes);
      expect(connectSavedHost).toHaveBeenCalledTimes(connections);
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('waits for the managed Host, then reconnects the saved port without switching away from another route', async () => {
    const { liveTransport, useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const route = 'ws://127.0.0.1:8912/ws/direct';
    const saved = { hostId: 'my-pc', hostName: 'PC', hostSignPub: 'pinned-key', relayUrl: route };
    const localHostStatus = vi.fn().mockResolvedValue({ running: false });
    const startLocalHost = vi.fn(async (_relay: unknown, port: number) => ({
      running: true, directUrl: 'http://127.0.0.1:' + port, managedByDesktop: true
    }));
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'pigo_paired_hosts_v1' ? JSON.stringify([saved]) : null
    });
    vi.stubGlobal('window', {
      location: { hash: '' },
      __PIGO_NATIVE_BRIDGE__: {
        kind: 'desktop-tauri', localHostStatus, startLocalHost,
        stopLocalHost: vi.fn().mockResolvedValue({ running: false }),
        getOrCreateIdentity: vi.fn().mockResolvedValue({ id: 'this-client' })
      }
    });
    const connect = vi.spyOn(liveTransport, 'connectTrustedViaRelay').mockResolvedValue(undefined);
    const disconnect = vi.spyOn(liveTransport, 'disconnect').mockImplementation(() => {});
    const active = vi.spyOn(liveTransport, 'activeRelayUrl', 'get').mockReturnValue('');
    useAppStore.setState({ showToast: vi.fn(), relayUrl: '' });
    try {
      const actions = useAppStore.getState();
      await actions.bootstrapConnection();
      expect(localHostStatus).toHaveBeenCalledOnce();
      expect(connect).not.toHaveBeenCalled();
      expect(useAppStore.getState().hosts[0]?.status).toBe('offline');
      await actions.startDesktopLocalHost({ port: 7788 });
      expect(connect).not.toHaveBeenCalled();
      await actions.startDesktopLocalHost({ port: 8912 });
      expect(connect).toHaveBeenCalledWith(expect.objectContaining({
        relayUrl: route, hostId: saved.hostId, expectedHostSignPub: saved.hostSignPub
      }));
      active.mockReturnValue(route);
      await actions.stopDesktopLocalHost();
      expect(disconnect).toHaveBeenCalledOnce();
      active.mockReturnValue('https://relay.example');
      await actions.startDesktopLocalHost({ port: 8912 });
      await actions.stopDesktopLocalHost();
      expect(connect).toHaveBeenCalledOnce();
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('shows local tools before npm responds and discards a registry result after Host startup', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const local = {
      hostInstalled: true, hostRunning: false, piInstalled: true, piPackage: '@earendil-works/pi-coding-agent',
      piVersion: '1.12.0', npmInstalled: true, piUpdateAvailable: false
    };
    let finish!: (version: string) => void;
    const registry = new Promise<string>(resolve => { finish = resolve; });
    const bridge = {
      kind: 'desktop-tauri',
      getDesktopEnvStatus: vi.fn().mockResolvedValueOnce(local).mockResolvedValue({ ...local, hostRunning: true }),
      getDesktopPiLatestVersion: vi.fn(() => registry),
      startLocalHost: vi.fn().mockResolvedValue({ running: true })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ desktopEnv: null, showToast: vi.fn() });
    const actions = useAppStore.getState();
    const startup = actions.fetchDesktopEnvStatus({ silent: true });
    const settings = actions.fetchDesktopEnvStatus({ silent: true, checkLatest: true });
    try {
      await vi.waitFor(() => expect(bridge.getDesktopPiLatestVersion).toHaveBeenCalledWith(local.piPackage));
      expect(bridge.getDesktopEnvStatus).toHaveBeenCalledOnce();
      expect(bridge.getDesktopEnvStatus).toHaveBeenCalledWith(expect.objectContaining({ checkLatest: false }));
      expect(useAppStore.getState().desktopEnv).toEqual(local);
      expect(useAppStore.getState().desktopEnvLoading).toBe(true);
      await actions.startDesktopLocalHost();
      finish('1.13.0');
      expect(await settings).toBeNull();
      expect(useAppStore.getState().desktopEnv).toEqual({ ...local, hostRunning: true });
      expect(useAppStore.getState().desktopEnvLoading).toBe(false);
    } finally {
      finish('1.13.0');
      await Promise.allSettled([startup, settings]);
      useAppStore.setState(initial, true);
    }
  });

  it('does not require the registry to finish a Pi install or inspect a new account', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const local = {
      piInstalled: true, piPackage: '@earendil-works/pi-coding-agent',
      piVersion: '1.12.0', npmInstalled: true, piUpdateAvailable: false
    };
    const bridge = {
      kind: 'desktop-tauri',
      getDesktopEnvStatus: vi.fn().mockResolvedValueOnce({ npmInstalled: true, piInstalled: false }).mockResolvedValue(local),
      getDesktopPiLatestVersion: vi.fn().mockResolvedValueOnce('1.13.0').mockRejectedValue(new Error('offline')),
      installOrUpdateLocalPi: vi.fn().mockResolvedValue({ ok: true, output: 'ok' })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ desktopEnv: null, showToast: vi.fn() });
    const actions = useAppStore.getState();
    try {
      await actions.fetchDesktopEnvStatus({ silent: true, checkLatest: true });
      await actions.installOrUpdateDesktopPi();
      expect(bridge.getDesktopPiLatestVersion).not.toHaveBeenCalled();
      expect(bridge.getDesktopEnvStatus.mock.calls.every(([options]) => !options.checkLatest)).toBe(true);
      expect(useAppStore.getState().desktopEnv).toEqual(local);
      expect(await actions.fetchDesktopEnvStatus({ checkLatest: true })).toMatchObject({
        piLatestVersion: '1.13.0', piUpdateAvailable: true
      });
      expect(await actions.fetchDesktopEnvStatus({ checkLatest: true })).toMatchObject(local);
      expect(useAppStore.getState().desktopEnvLoading).toBe(false);
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('refreshes installed prerequisites after a failed Pi install and ignores late progress', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    let emit!: (value: string) => void;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const bridge = {
      kind: 'desktop-tauri',
      installOrUpdateLocalPi: async (_options: unknown, progress: (value: string) => void) => {
        emit = progress;
        progress('正在验证 Node.js 和 npm');
        await pending;
        return { ok: false, error: 'npm 源不可用', output: '已配置 Node.js，npm 源不可用' };
      },
      getDesktopEnvStatus: vi.fn().mockResolvedValueOnce({ dependenciesReady: false })
        .mockResolvedValue({ dependenciesReady: true, nodeManaged: true, piInstalled: false })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ showToast: vi.fn() });
    try {
      await useAppStore.getState().fetchDesktopEnvStatus();
      const attempt = useAppStore.getState().installOrUpdateDesktopPi();
      expect(useAppStore.getState().desktopInstallProgress).toBe('正在验证 Node.js 和 npm');
      release();
      expect((await attempt)?.ok).toBe(false);
      emit('过期消息');
      expect(useAppStore.getState().desktopInstallProgress).toBe('');
      expect(useAppStore.getState().desktopEnv?.nodeManaged).toBe(true);
      expect(useAppStore.getState().desktopInstallLog).toContain('npm 源不可用');
      expect(bridge.getDesktopEnvStatus).toHaveBeenCalledTimes(2);
      expect(bridge.getDesktopEnvStatus).toHaveBeenLastCalledWith(expect.objectContaining({ checkLatest: false }));
    } finally {
      release();
      useAppStore.setState(initial, true);
    }
  });

  it('keeps cancellation tied to the active install until its cleanup completes', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const cancel = vi.fn().mockRejectedValueOnce(new Error('IPC failed')).mockResolvedValue(true);
    let release!: () => void;
    let report!: InstallProgress;
    const bridge = {
      kind: 'desktop-tauri',
      installLocalHost: async (_options: unknown, progress: InstallProgress) => {
        report = progress;
        progress('正在下载 Host', cancel);
        await new Promise<void>(resolve => { release = resolve; });
        return { ok: false, error: '安装已取消' };
      },
      getDesktopEnvStatus: async () => ({ dependenciesReady: true, canCancelInstall: true })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    const get = useAppStore.getState;
    useAppStore.setState({ showToast: vi.fn() });
    try {
      await get().fetchDesktopEnvStatus();
      const install = get().installDesktopLocalHost();
      const stale = get().desktopInstallCancel!;
      await stale();
      expect(get().desktopInstallProgress).toBe('正在下载 Host');
      await get().desktopInstallCancel!();
      stale();
      report('正在解压 Host', cancel);
      expect(get().desktopInstallCancel).toBeNull();
      expect(get().desktopInstallProgress).toBe('正在取消安装…');
      expect(await get().installDesktopLocalHost()).toBeNull();
      release();
      expect((await install)?.ok).toBe(false);
      expect(get().desktopRuntimeTask).toBeNull();
      expect(get().desktopInstallLog).toBe('安装已取消');
      const retry = get().installDesktopLocalHost();
      stale();
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(get().desktopInstallProgress).toBe('正在下载 Host');
      release();
      await retry;
    } finally {
      release?.();
      useAppStore.setState(initial, true);
    }
  });

  it('repairs only missing dependencies and refreshes after both failed and successful repairs', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const env = { hostInstalled: true, piInstalled: true, dependenciesReady: false };
    const bridge = {
      kind: 'desktop-tauri',
      installLocalHost: vi.fn(),
      installOrUpdateLocalPi: vi.fn(),
      repairLocalDependencies: vi.fn()
        .mockResolvedValueOnce({ ok: false, error: 'Git 下载失败', output: '已沿用 Node，Git 下载失败' })
        .mockResolvedValue({ ok: true, output: '已自动配置 Git 和 Bash' }),
      getDesktopEnvStatus: vi.fn().mockResolvedValueOnce(env)
        .mockResolvedValueOnce({ ...env, canRepairDependencies: true })
        .mockResolvedValueOnce({ ...env, canRepairDependencies: true })
        .mockResolvedValue({ ...env, canRepairDependencies: true, dependenciesReady: true })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ showToast: vi.fn() });
    try {
      const actions = useAppStore.getState();
      await actions.fetchDesktopEnvStatus();
      expect(await actions.repairDesktopDependencies()).toBeNull();
      expect(bridge.repairLocalDependencies).not.toHaveBeenCalled();
      await actions.fetchDesktopEnvStatus();
      const first = actions.repairDesktopDependencies();
      expect(useAppStore.getState().desktopRuntimeTask).toBe('dependencies');
      const conflicting = [actions.installDesktopLocalHost(), actions.installOrUpdateDesktopPi()];
      expect((await first)?.ok).toBe(false);
      expect(await Promise.all(conflicting)).toEqual([null, null]);
      expect(useAppStore.getState().desktopInstallLog).toContain('Git 下载失败');
      expect((await actions.repairDesktopDependencies())?.ok).toBe(true);
      expect(useAppStore.getState().desktopEnv?.dependenciesReady).toBe(true);
      expect(useAppStore.getState().desktopRuntimeTask).toBeNull();
      expect(bridge.installLocalHost).not.toHaveBeenCalled();
      expect(bridge.installOrUpdateLocalPi).not.toHaveBeenCalled();
      expect(bridge.repairLocalDependencies).toHaveBeenCalledTimes(2);
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('serializes Host/Pi changes and keeps pending refresh tied to the completed command', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    let complete!: () => void;
    const installed = new Promise<void>(resolve => { complete = resolve; });
    let probe!: () => void;
    const refresh = new Promise<void>(resolve => { probe = resolve; });
    const bridge = {
      kind: 'desktop-tauri',
      startLocalHost: vi.fn().mockResolvedValue({ running: true }),
      stopLocalHost: vi.fn().mockResolvedValue({ running: false }),
      installLocalHost: vi.fn().mockResolvedValue({ ok: false, error: 'other action' }),
      installOrUpdateLocalPi: vi.fn(async () => {
        await installed;
        return { ok: true, output: 'Installed Pi' };
      }),
      getDesktopEnvStatus: vi.fn(async () => {
        await refresh;
        return { hostRunning: false, piInstalled: true };
      })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ showToast: vi.fn() });
    const pending: Promise<unknown>[] = [];
    try {
      const actions = useAppStore.getState();
      const first = actions.installOrUpdateDesktopPi();
      const duplicate = actions.installOrUpdateDesktopPi();
      const start = actions.startDesktopLocalHost();
      const stop = actions.stopDesktopLocalHost();
      const overwrite = actions.installDesktopLocalHost();
      pending.push(first, duplicate, start, stop, overwrite);
      expect(useAppStore.getState().desktopRuntimeTask).toBe('pi');
      const staleProbe = actions.fetchDesktopEnvStatus();
      expect(bridge.getDesktopEnvStatus).not.toHaveBeenCalled();
      expect(await staleProbe).toBeNull();
      expect(bridge.installOrUpdateLocalPi).toHaveBeenCalledOnce();
      expect(bridge.installLocalHost).not.toHaveBeenCalled();
      expect(bridge.startLocalHost).not.toHaveBeenCalled();
      expect(bridge.stopLocalHost).not.toHaveBeenCalled();
      complete();
      await vi.waitFor(() => expect(bridge.getDesktopEnvStatus).toHaveBeenCalledOnce());
      expect(useAppStore.getState().desktopRuntimeTask).toBe('pi');
      probe();
      await Promise.all(pending);
      expect(useAppStore.getState().desktopInstallLog).toBe('Installed Pi');
      expect(useAppStore.getState().desktopRuntimeTask).toBeNull();
      expect(useAppStore.getState().desktopEnv?.piInstalled).toBe(true);
    } finally {
      complete();
      probe();
      await Promise.allSettled(pending);
      useAppStore.setState(initial, true);
    }
  });

  it('does not disconnect the current client when the native stop leaves the Host running', async () => {
    const { useAppStore, liveTransport } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const bridge = {
      kind: 'desktop-tauri',
      stopLocalHost: vi.fn().mockResolvedValue({ running: true, directUrl: 'http://127.0.0.1:7788' }),
      getDesktopEnvStatus: vi.fn().mockResolvedValue({ hostRunning: true })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    vi.spyOn(liveTransport, 'activeRelayUrl', 'get').mockReturnValue('ws://127.0.0.1:7788/ws/direct');
    const disconnect = vi.spyOn(liveTransport, 'disconnect').mockImplementation(() => {});
    const showToast = vi.fn();
    useAppStore.setState({ showToast, desktopEnv: null });
    try {
      await useAppStore.getState().stopDesktopLocalHost();
      expect(disconnect).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('未能停止'));
      expect(useAppStore.getState().desktopRuntimeTask).toBeNull();
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('keeps a launch diagnosis on the Host card until retry and distinguishes a reconnect failure', async () => {
    const { useAppStore, liveTransport } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const message = 'Host 的 devices.json 格式异常，请保留原件并检查内容或从备份恢复';
    const bridge = {
      kind: 'desktop-tauri',
      getDesktopEnvStatus: vi.fn().mockResolvedValue({ hostInstalled: true, hostRunning: false }),
      startLocalHost: vi.fn().mockRejectedValueOnce(message)
        .mockResolvedValueOnce({ running: true, directUrl: 'http://127.0.0.1:7788' })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    const connectSavedHost = vi.fn().mockRejectedValue(new Error('not connected'));
    vi.spyOn(liveTransport, 'activeRelayUrl', 'get').mockReturnValue('');
    const showToast = vi.fn();
    useAppStore.setState({
      activeHostId: 'pc', hosts: [{ id: 'pc', relayUrl: 'ws://127.0.0.1:7788/ws/direct' } as typeof initial.hosts[number]],
      showToast, connectSavedHost, desktopInstallLog: 'Installed'
    });
    try {
      const actions = useAppStore.getState();
      await actions.fetchDesktopEnvStatus();
      await actions.startDesktopLocalHost();
      expect(useAppStore.getState().desktopHostStartError).toBe(message);
      expect(useAppStore.getState().desktopInstallLog).toBe('Installed');
      expect(connectSavedHost).not.toHaveBeenCalled();
      const retry = actions.startDesktopLocalHost();
      expect(useAppStore.getState().desktopHostStartError).toBe('');
      await retry;
      expect(connectSavedHost).toHaveBeenCalledOnce();
      expect(showToast).toHaveBeenLastCalledWith(expect.stringContaining('自动重连失败'));
      expect(useAppStore.getState().desktopHostStartError).toBe('');
      expect(useAppStore.getState().desktopEnv?.hostRunning).toBe(true);
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('uses native start and stop results without rechecking installed tools or dropping version info', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const bridge = {
      kind: 'desktop-tauri',
      startLocalHost: vi.fn().mockResolvedValue({ running: true, pid: 123, directUrl: 'http://127.0.0.1:8899' }),
      stopLocalHost: vi.fn().mockResolvedValue({ running: false }),
      getDesktopEnvStatus: vi.fn().mockResolvedValue({
        hostRunning: false, hostInstalled: true, piVersion: '1.12.0', piLatestVersion: '1.13.0', piUpdateAvailable: true
      })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ showToast: vi.fn() });
    try {
      const actions = useAppStore.getState();
      await actions.fetchDesktopEnvStatus();
      await actions.startDesktopLocalHost();
      expect(useAppStore.getState().desktopEnv).toMatchObject({
        hostRunning: true, hostPid: 123, hostDirectUrl: 'http://127.0.0.1:8899'
      });
      await actions.stopDesktopLocalHost();
      expect(useAppStore.getState().desktopEnv).toMatchObject({
        hostRunning: false, piVersion: '1.12.0', piLatestVersion: '1.13.0', piUpdateAvailable: true
      });
      expect(bridge.getDesktopEnvStatus).toHaveBeenCalledOnce();
      expect(useAppStore.getState().desktopEnv?.hostDirectUrl).toBeUndefined();
      expect(useAppStore.getState().desktopRuntimeTask).toBeNull();
      expect(useAppStore.getState().desktopEnvLoading).toBe(false);
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('only pauses retries for a confirmed local exit on the same disconnected attempt', async () => {
    const { liveTransport, useAppStore } = await import('../store/useAppStore');
    const initial = useAppStore.getState();
    const direct = 'ws://127.0.0.1:8912/ws/direct';
    const route = vi.spyOn(liveTransport, 'activeRelayUrl', 'get').mockReturnValue(direct);
    const state = vi.spyOn(liveTransport, 'state', 'get').mockReturnValue('disconnected');
    const disconnect = vi.spyOn(liveTransport, 'disconnect').mockImplementation(() => {});
    const localHostStatus = vi.fn().mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ running: true }).mockResolvedValue({ running: false });
    const bridge = {
      kind: 'desktop-tauri', localHostStatus,
      getDesktopEnvStatus: vi.fn().mockResolvedValue({
        hostRunning: true, hostPid: 12, hostDirectUrl: 'http://127.0.0.1:8912', piVersion: '1.12.0'
      }),
      startLocalHost: vi.fn().mockResolvedValue({ running: true, pid: 13, directUrl: 'http://127.0.0.1:8912' })
    };
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: bridge });
    useAppStore.setState({ showToast: vi.fn(), hosts: [], activeHostId: '' });
    try {
      const actions = useAppStore.getState();
      const check = () => actions.checkDesktopHostExit(() => true);
      await actions.fetchDesktopEnvStatus();
      await check(); // native status unavailable
      await check(); // process still running
      await actions.checkDesktopHostExit(() => false); // manual reconnect
      const switched = check();
      route.mockReturnValue('http://127.0.0.1:8912');
      await switched;
      await check(); // local Relay
      expect(localHostStatus).toHaveBeenCalledTimes(4);
      route.mockReturnValue(direct);
      const recovered = check();
      state.mockReturnValue('ready');
      await recovered;
      state.mockReturnValue('disconnected');
      const stale = check();
      await actions.startDesktopLocalHost();
      await stale;
      expect(disconnect).not.toHaveBeenCalled();
      expect(useAppStore.getState().desktopEnv?.hostPid).toBe(13);
      await check();
      expect(disconnect).toHaveBeenCalledWith('本机 Host 已停止', { notify: false });
      expect(useAppStore.getState().desktopEnv).toMatchObject({ hostRunning: false, piVersion: '1.12.0' });
      expect(useAppStore.getState().desktopEnv?.hostPid).toBeUndefined();
      expect(bridge.getDesktopEnvStatus).toHaveBeenCalledOnce();
    } finally {
      useAppStore.setState(initial, true);
    }
  });

  it('ignores an outdated environment probe that finishes after startup', async () => {
    const { useAppStore } = await import('../store/useAppStore');
    let finish!: (result: { hostRunning: boolean }) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const getDesktopEnvStatus = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce({ hostRunning: true });
    vi.stubGlobal('window', { __PIGO_NATIVE_BRIDGE__: { kind: 'desktop-tauri', getDesktopEnvStatus } });
    const stale = useAppStore.getState().fetchDesktopEnvStatus({ silent: true });
    await useAppStore.getState().fetchDesktopEnvStatus({ silent: true });
    finish({ hostRunning: false });
    expect(await stale).toBeNull();
    expect(useAppStore.getState().desktopEnvLoading).toBe(false);
    expect(useAppStore.getState().desktopEnv?.hostRunning).toBe(true);
  });
});

describe('Workspace paths use the remote operating system', () => {
  it('understands Windows drives and UNC shares from any client', () => {
    expect(workspaceName('C:\\中文\\One & Two\\')).toBe('One & Two');
    expect(workspaceName('C:\\')).toBe('C:');
    expect(workspaceName('\\\\Server\\Team\\project')).toBe('project');
    expect(workspacePathKey('C:\\项目\\Foo\\')).toBe(workspacePathKey('c:/项目/foo'));
    expect(workspacePathKey('\\\\SERVER\\USER\\Repo\\')).toBe('//server/user/repo');
  });

  it('keeps POSIX case, literal backslashes and the root', () => {
    expect(workspaceName('/Users/dev/a\\b')).toBe('a\\b');
    expect(workspacePathKey('/home/Repo/')).toBe('/home/Repo');
    expect(workspacePathKey('/')).toBe('/');
  });
});
