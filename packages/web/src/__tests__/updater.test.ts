import { describe, expect, it, vi } from 'vitest';
import type { PlatformBridge } from '../lib/platform';
import {
  applyReadyClientUpdate,
  createInitialClientUpdateStatus,
  runClientUpdateCheck,
  type ClientUpdateStatus
} from '../lib/updater';

function makeBridge(overrides: Partial<PlatformBridge> = {}): PlatformBridge {
  return {
    kind: 'web',
    deviceName: 'Test Browser',
    appVersion: '0.1.0',
    async getOrCreateIdentity() {
      return { id: 'dev-1', publicKey: 'pub', privateKey: 'priv' };
    },
    defaultRelayUrl: () => 'https://43.133.239.138/pi-go',
    ...overrides
  };
}

describe('@pi-go/web client self-updater', () => {
  it('rejects malformed metadata before it reaches the update card', async () => {
    for (const invalid of [{ notes: { text: 'new' } }, { buildId: [] }, { version: 42 }, { version: ' ' }]) {
      const result = await runClientUpdateCheck({
        bridge: makeBridge(), relayUrl: 'https://relay.test', onStatus: vi.fn(),
        fetchImpl: async () => Response.json({ version: '2.0.0', buildId: 'web', ...invalid })
      });
      expect(result).toMatchObject({ phase: 'error', failureStage: 'check', notes: undefined });
    }
  });

  it('leaves a stalled Web check and allows the next check to succeed', async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const params = {
        relayUrl: 'https://relay.test/pi-go',
        bridge: makeBridge(),
        onStatus: vi.fn(),
        fetchImpl: vi.fn<typeof fetch>()
          .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
          .mockResolvedValueOnce(Response.json({ version: '2.0.0', buildId: 'new' }))
      };
      const check = runClientUpdateCheck(params);
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(check).resolves.toMatchObject({ phase: 'error', failureStage: 'check' });
      expect(cancel).toHaveBeenCalledOnce();
      await expect(runClientUpdateCheck(params)).resolves.toMatchObject({ phase: 'ready', availableBuildId: 'new' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloads a Web build without removing other apps’ offline storage on the same origin', async () => {
    const reload = vi.fn();
    const caches = { keys: vi.fn().mockResolvedValue(['other-app']), delete: vi.fn() };
    vi.stubGlobal('window', { location: { reload }, caches });
    try {
      await applyReadyClientUpdate({
        status: { ...createInitialClientUpdateStatus('web'), phase: 'ready' },
        bridge: makeBridge(), onStatus: vi.fn()
      });
      expect(reload).toHaveBeenCalledOnce();
      expect(caches.delete).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('detects newer Web /version.json across subpath Relay URLs and marks ready for reload', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify({ version: '0.1.0', buildId: 'sha-new', builtAt: '2026-12-23T12:00:00.000Z' }),
        { status: 200 }
      );
    });

    const patches: Array<Partial<ClientUpdateStatus>> = [];
    const result = await runClientUpdateCheck({
      relayUrl: 'https://43.133.239.138/pi-go/',
      bridge: makeBridge({ kind: 'web' }),
      currentVersion: '0.1.0',
      currentBuildId: 'sha-old',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onStatus: (p) => patches.push(p)
    });

    expect(seenUrls).toEqual(['https://43.133.239.138/pi-go/version.json']);
    expect(result.phase).toBe('ready');
    expect(result.availableVersion).toBe('0.1.0');
    expect(result.availableBuildId).toBe('sha-new');
    expect(patches.map((p) => p.phase).filter(Boolean)).toEqual(['checking', 'ready']);
  });

  it('auto-downloads Desktop updates in background and calls installAppUpdateAndRestart on click', async () => {
    const phases: string[] = [];
    const downloadAppUpdate = vi.fn(async (_info, onProgress?: (pct: number) => void) => {
      onProgress?.(40);
      onProgress?.(100);
    });
    const installAppUpdateAndRestart = vi.fn(async () => undefined);
    const bridge = makeBridge({
      kind: 'desktop-tauri',
      checkAppUpdate: async () => ({
        available: true,
        version: '0.2.0',
        buildId: 'desk-2',
        notes: 'Desktop perf boost',
        mode: 'native',
        downloadUrl: 'https://43.133.239.138/pi-go/updates/desktop/Pi-Go-0.2.0.dmg',
        sha256: 'a'.repeat(64)
      }),
      downloadAppUpdate,
      installAppUpdateAndRestart
    });

    const status = await runClientUpdateCheck({
      relayUrl: 'https://43.133.239.138/pi-go',
      bridge,
      onStatus: (p) => {
        if (p.phase) phases.push(p.phase);
      }
    });

    expect(phases).toEqual(['checking', 'downloading', 'ready']);
    expect(downloadAppUpdate).toHaveBeenCalledTimes(1);
    expect(status.progressPct).toBe(100);

    const applyPhases: string[] = [];
    await applyReadyClientUpdate({
      status,
      bridge,
      onStatus: (p) => {
        if (p.phase) applyPhases.push(p.phase);
      }
    });
    expect(applyPhases).toEqual(['installing']);
    expect(installAppUpdateAndRestart).toHaveBeenCalledTimes(1);
  });

  it('identifies the failed step, keeps the relevant build and clears stale state on the next check', async () => {
    const relayUrl = 'https://relay.example/test';
    const bridge = makeBridge({
      kind: 'desktop-tauri',
      checkAppUpdate: async () => ({
        available: true, version: '0.1.0', buildId: 'next', notes: 'build notes', mode: 'native', size: 42
      }),
      downloadAppUpdate: async (_, progress) => {
        progress?.(40);
        throw new Error('network timeout');
      }
    });
    const state = createInitialClientUpdateStatus('desktop-tauri');
    const onStatus = (patch: Partial<ClientUpdateStatus>) => { Object.assign(state, patch); };
    const failed = await runClientUpdateCheck({ relayUrl, bridge, onStatus });
    expect(failed).toEqual(state);
    expect(failed).toMatchObject({
      phase: 'error', failureStage: 'download', progressPct: 40, lastError: 'network timeout',
      availableBuildId: 'next', notes: 'build notes', nativeInfo: { size: 42 }
    });
    bridge.checkAppUpdate = async () => { throw new Error('manifest timeout'); };
    await runClientUpdateCheck({ relayUrl, bridge, onStatus });
    expect(state).toMatchObject({
      phase: 'error', failureStage: 'check', lastError: 'manifest timeout',
      nativeInfo: undefined, availableBuildId: undefined, notes: undefined, progressPct: undefined
    });
    bridge.installAppUpdateAndRestart = async () => { throw new Error('installer missing'); };
    await expect(applyReadyClientUpdate({ status: { ...state, phase: 'ready' }, bridge, onStatus })).rejects.toThrow();
    expect(state).toMatchObject({ phase: 'error', failureStage: 'install', lastError: 'installer missing' });
  });

  it('surfaces native_required on Mobile when minNativeVersion exceeds shell without trying OTA download', async () => {
    const downloadAppUpdate = vi.fn();
    const bridge = makeBridge({
      kind: 'mobile-capacitor',
      checkAppUpdate: async () => ({
        available: true,
        version: '0.3.0',
        mode: 'native',
        minNativeVersion: '0.3.0',
        requiresNativeUpgrade: true,
        downloadUrl: 'https://43.133.239.138/pi-go/updates/mobile/pi-go-0.3.0.apk'
      }),
      downloadAppUpdate
    });

    const initial = createInitialClientUpdateStatus('mobile-capacitor');
    expect(initial.platform).toBe('mobile-capacitor');

    const status = await runClientUpdateCheck({
      relayUrl: 'https://43.133.239.138/pi-go',
      bridge,
      onStatus: () => {}
    });

    expect(status.phase).toBe('native_required');
    expect(status.downloadUrl).toBe('https://43.133.239.138/pi-go/updates/mobile/pi-go-0.3.0.apk');
    expect(downloadAppUpdate).not.toHaveBeenCalled();
  });
});
