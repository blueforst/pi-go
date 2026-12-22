import { generateIdentityKeyPair, type IdentityKeyPair } from '@pi-go/protocol';

export type PlatformKind = 'web' | 'desktop-tauri' | 'mobile-capacitor';
export const DEFAULT_HOST_LISTEN_PORT = 7788;

export interface LocalHostStatus {
  running: boolean;
  managedByDesktop: boolean;
  pid?: number;
  directUrl?: string;
}

export interface PlatformBridge {
  readonly kind: PlatformKind;
  readonly deviceName: string;
  getOrCreateIdentity(): Promise<IdentityKeyPair>;
  pickLocalDirectory?: () => Promise<string | null>;
  scanQrCode?: () => Promise<string | null>;
  hapticTap?: () => void;
  startLocalHost?: (relayUrl?: string, port?: number) => Promise<LocalHostStatus>;
  stopLocalHost?: () => Promise<LocalHostStatus>;
  localHostStatus?: () => Promise<LocalHostStatus>;
  defaultRelayUrl(): string;
}

const IDENTITY_STORAGE_KEY = 'pigo_device_identity_v1';

interface TauriInternalsLike {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsLike;
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    __PIGO_NATIVE_BRIDGE__?: Partial<PlatformBridge>;
  }
}

function getWindow(): Window | undefined {
  return typeof window !== 'undefined' ? window : undefined;
}

/**
 * Bootstraps the native bridge when running inside Tauri v2 or Capacitor shells
 * if the host shell has not already injected `window.__PIGO_NATIVE_BRIDGE__`.
 * Safe no-op in plain browsers and Node/test environments.
 */
export function initNativeBridge(): void {
  const win = getWindow();
  if (!win || win.__PIGO_NATIVE_BRIDGE__) return;

  const tauriInvoke = win.__TAURI_INTERNALS__?.invoke;
  if (typeof tauriInvoke === 'function') {
    win.__PIGO_NATIVE_BRIDGE__ = {
      kind: 'desktop-tauri',
      deviceName: 'Pi-Go Desktop',
      pickLocalDirectory: () => tauriInvoke<string | null>('pick_local_directory'),
      startLocalHost: (relayUrl?: string, port?: number) =>
        tauriInvoke<LocalHostStatus>('start_local_host', {
          relayUrl: relayUrl ?? null,
          ...(typeof port === 'number' ? { port } : {})
        }),
      stopLocalHost: () => tauriInvoke<LocalHostStatus>('stop_local_host'),
      localHostStatus: () => tauriInvoke<LocalHostStatus>('local_host_status')
    };
    return;
  }

  if (win.Capacitor?.isNativePlatform?.()) {
    const plat = win.Capacitor.getPlatform?.() || 'Mobile';
    win.__PIGO_NATIVE_BRIDGE__ = {
      kind: 'mobile-capacitor',
      deviceName: `Pi-Go ${plat}`
    };
  }
}

/**
 * Returns a live/lazy PlatformBridge proxy that dynamically checks
 * `window.__PIGO_NATIVE_BRIDGE__`, Tauri, and Capacitor on access/invocation,
 * so native bridges injected after module import are picked up automatically.
 */
export function detectPlatformBridge(): PlatformBridge {
  const resolveNative = (): Partial<PlatformBridge> | undefined => {
    initNativeBridge();
    return getWindow()?.__PIGO_NATIVE_BRIDGE__;
  };

  return {
    get kind(): PlatformKind {
      const win = getWindow();
      const native = resolveNative();
      if (native?.kind) return native.kind;
      if (win?.__TAURI_INTERNALS__) return 'desktop-tauri';
      if (win?.Capacitor?.isNativePlatform?.()) return 'mobile-capacitor';
      return 'web';
    },

    get deviceName(): string {
      const win = getWindow();
      const native = resolveNative();
      if (native?.deviceName) return native.deviceName;
      if (win?.__TAURI_INTERNALS__) return 'Pi-Go Desktop';
      if (win?.Capacitor?.isNativePlatform?.()) return `Pi-Go ${win.Capacitor.getPlatform?.() || 'Mobile'}`;
      return 'Pi-Go Web';
    },

    async getOrCreateIdentity(): Promise<IdentityKeyPair> {
      const native = resolveNative();
      if (native?.getOrCreateIdentity) return native.getOrCreateIdentity();
      try {
        const raw = localStorage.getItem(IDENTITY_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as IdentityKeyPair;
          if (parsed.publicKey && parsed.privateKey && parsed.id) return parsed;
        }
      } catch {
        // ignore storage error
      }
      const created = generateIdentityKeyPair();
      try {
        localStorage.setItem(IDENTITY_STORAGE_KEY, JSON.stringify(created));
      } catch {
        // ignore quota error
      }
      return created;
    },

    get pickLocalDirectory(): (() => Promise<string | null>) | undefined {
      return resolveNative()?.pickLocalDirectory;
    },

    get scanQrCode(): (() => Promise<string | null>) | undefined {
      return resolveNative()?.scanQrCode;
    },

    get hapticTap(): (() => void) | undefined {
      return resolveNative()?.hapticTap;
    },

    get startLocalHost(): ((relayUrl?: string, port?: number) => Promise<LocalHostStatus>) | undefined {
      return resolveNative()?.startLocalHost;
    },

    get stopLocalHost(): (() => Promise<LocalHostStatus>) | undefined {
      return resolveNative()?.stopLocalHost;
    },

    get localHostStatus(): (() => Promise<LocalHostStatus>) | undefined {
      return resolveNative()?.localHostStatus;
    },

    defaultRelayUrl(): string {
      const native = resolveNative();
      if (native?.defaultRelayUrl) return native.defaultRelayUrl();
      try {
        const saved = localStorage.getItem('pigo_relay_url');
        if (saved) return saved;
      } catch {
        // ignore storage error
      }
      const win = getWindow();
      if (win && win.location?.protocol?.startsWith('http')) {
        const dirUrl = new URL('./', win.location.href).href.replace(/\/+$/, '');
        return dirUrl;
      }
      return 'https://pi.yourdomain.com';
    }
  };
}
