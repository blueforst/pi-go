import { describe, expect, it } from 'vitest';
import { createMobileBridge, parsePairingUri } from '../bridge.js';

describe('@pi-go/mobile bridge', () => {
  it('accepts complete Host links with their pin and Relay prefix, never standalone codes', async () => {
    const { generateIdentityKeyPair, createPairingLink } = await import('@pi-go/protocol');
    const key = generateIdentityKeyPair();
    const link = createPairingLink({
      hostId: key.id, hostSignPub: key.publicKey, hostName: 'Laptop',
      localPort: 7788, relayUrl: 'wss://pi.example.com/pi-go'
    });
    expect(parsePairingUri(link.pairLink)).toMatchObject({
      relayUrl: 'https://pi.example.com/pi-go', hostId: key.id,
      expectedHostSignPub: key.publicKey, credentialHash: link.credentialHash
    });
    expect(parsePairingUri('https://pi.example.com/#pair=abcd-efgh')).toBeNull();
    expect(parsePairingUri('7K4M9P2Q')).toBeNull();
    expect(parsePairingUri('not a link')).toBeNull();
  });

  it('creates a Capacitor PlatformBridge descriptor', () => {
    const bridge = createMobileBridge({ deviceName: 'iPhone 16 Pro' });
    expect(bridge.kind).toBe('mobile-capacitor');
    expect(bridge.deviceName).toBe('iPhone 16 Pro');
  });

  it('downloads signed Web OTA bundles from Relay and enforces minNativeVersion APK fallback', async () => {
    const { generateIdentityKeyPair, sha256Hex, signUpdateManifest, utf8ToBytes } = await import('@pi-go/protocol');
    const signer = generateIdentityKeyPair();
    const zipBytes = utf8ToBytes('web-ota-zip');
    const apkBytes = utf8ToBytes('android-apk');

    const otaManifest = signUpdateManifest(
      {
        schemaVersion: 1,
        target: 'mobile',
        version: '0.2.0',
        buildId: 'mob-2',
        publishedAt: '2026-12-23T12:00:00.000Z',
        minNativeVersion: '0.1.0',
        artifact: {
          url: '/updates/mobile/web-0.2.0.zip',
          sha256: sha256Hex(zipBytes),
          size: zipBytes.byteLength
        },
        platforms: {
          'android-apk': {
            url: '/updates/mobile/pi-go-0.2.0.apk',
            sha256: sha256Hex(apkBytes),
            size: apkBytes.byteLength
          }
        }
      },
      signer
    );

    const calls: string[] = [];
    const plugin = {
      async download(opts: { url: string; version: string }) {
        calls.push(`download:${opts.url}`);
        return { id: 'bundle-0.2.0', version: opts.version };
      },
      async set(opts: { id: string }) {
        calls.push(`set:${opts.id}`);
      },
      async notifyAppReady() {
        calls.push('ready');
      }
    };

    const bridge = createMobileBridge({
      deviceName: 'Pixel 9',
      updater: {
        nativeVersion: '0.1.0',
        webVersion: '0.1.0',
        mobilePlatform: 'android',
        trustedPublicKeys: [signer.publicKey],
        plugin,
        fetchImpl: (async () => new Response(JSON.stringify(otaManifest), { status: 200 })) as unknown as typeof fetch
      }
    });

    await bridge.notifyAppReady();
    const info = await bridge.checkAppUpdate('https://43.133.239.138/pi-go');
    expect(info?.available).toBe(true);
    expect(info?.mode).toBe('web-ota');
    expect(info?.requiresNativeUpgrade).toBe(false);

    await bridge.downloadAppUpdate(info!);
    await bridge.installAppUpdateAndRestart(info!);
    expect(calls).toEqual([
      'ready',
      'download:https://43.133.239.138/pi-go/updates/mobile/web-0.2.0.zip',
      'set:bundle-0.2.0'
    ]);

    // When minNativeVersion exceeds shell version -> requiresNativeUpgrade + Android APK URL
    const nativeManifest = signUpdateManifest(
      {
        ...otaManifest.payload,
        version: '0.3.0',
        buildId: 'mob-3',
        minNativeVersion: '0.3.0'
      },
      signer
    );
    const oldShellBridge = createMobileBridge({
      updater: {
        nativeVersion: '0.1.0',
        webVersion: '0.2.0',
        mobilePlatform: 'android',
        trustedPublicKeys: [signer.publicKey],
        plugin,
        fetchImpl: (async () => new Response(JSON.stringify(nativeManifest), { status: 200 })) as unknown as typeof fetch
      }
    });
    const nativeReq = await oldShellBridge.checkAppUpdate('https://43.133.239.138/pi-go');
    expect(nativeReq?.requiresNativeUpgrade).toBe(true);
    expect(nativeReq?.mode).toBe('native');
    expect(nativeReq?.downloadUrl).toBe('https://43.133.239.138/pi-go/updates/mobile/pi-go-0.2.0.apk');
  });
});
