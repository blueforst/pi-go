import { describe, expect, it, vi } from 'vitest';
import { createDesktopBridge, DEFAULT_LOCAL_HOST_PORT } from '../bridge.js';

describe('@pi-go/desktop bridge', () => {
  it('forwards local host lifecycle, custom port, and directory picker commands to Tauri IPC with default port 7788', async () => {
    expect(DEFAULT_LOCAL_HOST_PORT).toBe(7788);
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'pick_local_directory') return '/Users/dev/workspace/pi-go';
      if (cmd === 'start_local_host') {
        const port = typeof args?.port === 'number' ? args.port : DEFAULT_LOCAL_HOST_PORT;
        return { running: true, managedByDesktop: true, pid: 4242, directUrl: `http://127.0.0.1:${port}` };
      }
      if (cmd === 'local_host_status') return { running: true, managedByDesktop: true, pid: 4242, directUrl: 'http://127.0.0.1:7788' };
      if (cmd === 'stop_local_host') return { running: false, managedByDesktop: false };
      return null;
    });

    const bridge = createDesktopBridge(invoke as never, 'MacBook Pro');
    expect(bridge.kind).toBe('desktop-tauri');
    expect(bridge.deviceName).toBe('MacBook Pro');
    expect(await bridge.pickLocalDirectory()).toBe('/Users/dev/workspace/pi-go');

    const started = await bridge.startLocalHost('https://pi.example.com');
    expect(started.running).toBe(true);
    expect(started.directUrl).toBe('http://127.0.0.1:7788');
    expect(invoke).toHaveBeenCalledWith('start_local_host', { relayUrl: 'https://pi.example.com' });

    const custom = await bridge.startLocalHost('https://pi.example.com', 7899);
    expect(custom.directUrl).toBe('http://127.0.0.1:7899');
    expect(invoke).toHaveBeenCalledWith('start_local_host', { relayUrl: 'https://pi.example.com', port: 7899 });

    const stopped = await bridge.stopLocalHost();
    expect(stopped.running).toBe(false);
  });

  it('checks signed desktop updates from Relay, downloads via Tauri IPC, and installs on click', async () => {
    const { generateIdentityKeyPair, sha256Hex, signUpdateManifest, utf8ToBytes } = await import('@pi-go/protocol');
    const signer = generateIdentityKeyPair();
    const pkg = utf8ToBytes('dmg-content');
    const manifest = signUpdateManifest(
      {
        schemaVersion: 1,
        target: 'desktop',
        version: '0.2.0',
        buildId: 'desk-2',
        publishedAt: '2026-12-23T12:00:00.000Z',
        notes: 'New desktop release',
        platforms: {
          'darwin-aarch64': {
            url: '/updates/desktop/Pi-Go-0.2.0.dmg',
            sha256: sha256Hex(pkg),
            size: pkg.byteLength
          }
        }
      },
      signer
    );

    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'desktop_update_target') return 'darwin-aarch64';
      if (cmd === 'download_app_update') return '/tmp/pi-go-updates/0.2.0/Pi-Go-0.2.0.dmg';
      if (cmd === 'install_app_update_and_restart') return undefined;
      return null;
    });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(manifest), { status: 200 }));

    const bridge = createDesktopBridge(invoke as never, {
      deviceName: 'MacBook',
      appVersion: '0.1.0',
      trustedPublicKeys: [signer.publicKey],
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    const info = await bridge.checkAppUpdate('https://43.133.239.138/pi-go');
    expect(info?.available).toBe(true);
    expect(info?.downloadUrl).toBe('https://43.133.239.138/pi-go/updates/desktop/Pi-Go-0.2.0.dmg');

    const progress: number[] = [];
    await bridge.downloadAppUpdate(info!, (p) => progress.push(p));
    expect(progress).toEqual([10, 100]);
    expect(invoke).toHaveBeenCalledWith('download_app_update', {
      version: '0.2.0',
      url: 'https://43.133.239.138/pi-go/updates/desktop/Pi-Go-0.2.0.dmg',
      expectedSha256: sha256Hex(pkg)
    });

    await bridge.installAppUpdateAndRestart();
    expect(invoke).toHaveBeenCalledWith('install_app_update_and_restart');
  });
});
