import { generateIdentityKeyPair, type IdentityKeyPair } from '@pi-go/protocol';

export type PlatformKind = 'web' | 'desktop-tauri' | 'mobile-capacitor';

export interface PlatformBridge {
  readonly kind: PlatformKind;
  readonly deviceName: string;
  getOrCreateIdentity(): Promise<IdentityKeyPair>;
  pickLocalDirectory?: () => Promise<string | null>;
  scanQrCode?: () => Promise<string | null>;
  hapticTap?: () => void;
  defaultRelayUrl(): string;
}

const IDENTITY_STORAGE_KEY = 'pigo_device_identity_v1';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    __PIGO_NATIVE_BRIDGE__?: Partial<PlatformBridge>;
  }
}

export function detectPlatformBridge(): PlatformBridge {
  const isTauri = typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
  const isCap = typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.());
  const native = typeof window !== 'undefined' ? window.__PIGO_NATIVE_BRIDGE__ : undefined;

  const kind: PlatformKind = isTauri ? 'desktop-tauri' : isCap ? 'mobile-capacitor' : 'web';
  const deviceName =
    native?.deviceName ||
    (isTauri ? 'Pi-Go Desktop' : isCap ? `Pi-Go ${window.Capacitor?.getPlatform?.() || 'Mobile'}` : 'Pi-Go Web');

  return {
    kind,
    deviceName,
    async getOrCreateIdentity(): Promise<IdentityKeyPair> {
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
    pickLocalDirectory: native?.pickLocalDirectory,
    scanQrCode: native?.scanQrCode,
    hapticTap: native?.hapticTap,
    defaultRelayUrl(): string {
      if (native?.defaultRelayUrl) return native.defaultRelayUrl();
      const saved = localStorage.getItem('pigo_relay_url');
      if (saved) return saved;
      if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
        const dirUrl = new URL('./', window.location.href).href.replace(/\/+$/, '');
        return dirUrl;
      }
      return 'https://pi.yourdomain.com';
    }
  };
}
