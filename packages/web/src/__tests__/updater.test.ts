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
