import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HOST_LISTEN_PORT, detectPlatformBridge, initNativeBridge } from '../lib/platform';

describe('R14: lazy native bridge detection, Tauri auto-bootstrap, and plain Web fallback', () => {
  const origWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWindow });
    }
    vi.restoreAllMocks();
  });

  it('works cleanly in plain Web without any native bridge and exposes unified default port 7788', () => {
    expect(DEFAULT_HOST_LISTEN_PORT).toBe(7788);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: { location: { protocol: 'https:', href: 'https://relay.example.com/pi-go/' } }
    });

    const bridge = detectPlatformBridge();
    expect(bridge.kind).toBe('web');
    expect(bridge.deviceName).toBe('Pi-Go Web');
    expect(bridge.pickLocalDirectory).toBeUndefined();
    expect(bridge.defaultRelayUrl()).toBe('https://relay.example.com/pi-go');
  });

  it('picks up a native bridge injected AFTER detectPlatformBridge() was called (lazy lookup)', async () => {
    const fakeWin: Record<string, unknown> = {
      location: { protocol: 'https:', href: 'https://relay.example.com/' }
    };
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });

    // Created BEFORE native bridge injection (just like module-level platformBridge in useAppStore)
    const bridge = detectPlatformBridge();
    expect(bridge.kind).toBe('web');

    // Shell injects native bridge later
    fakeWin.__PIGO_NATIVE_BRIDGE__ = {
      kind: 'mobile-capacitor',
      deviceName: 'iPhone 16',
      scanQrCode: async () => 'ABCD-EFGH'
    };

    expect(bridge.kind).toBe('mobile-capacitor');
    expect(bridge.deviceName).toBe('iPhone 16');
    expect(await bridge.scanQrCode?.()).toBe('ABCD-EFGH');
  });

  it('auto-bootstraps Tauri native bridge from __TAURI_INTERNALS__.invoke on initNativeBridge()', async () => {
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'pick_local_directory') return null; // fallback case
      if (cmd === 'start_local_host') {
        const port = typeof args?.port === 'number' ? args.port : 7788;
        return { running: true, managedByDesktop: true, pid: 1001, directUrl: `http://127.0.0.1:${port}` };
      }
      return null;
    });
    const fakeWin: Record<string, unknown> = {
      __TAURI_INTERNALS__: { invoke }
    };
    Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });

    initNativeBridge();
    const bridge = detectPlatformBridge();
    expect(bridge.kind).toBe('desktop-tauri');
    expect(await bridge.pickLocalDirectory?.()).toBeNull();
    const started = await bridge.startLocalHost?.('https://relay.example.com', 7890);
    expect(started?.directUrl).toBe('http://127.0.0.1:7890');
    expect(invoke).toHaveBeenCalledWith('start_local_host', {
      relayUrl: 'https://relay.example.com',
      port: 7890
    });
  });
});
