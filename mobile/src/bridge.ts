import type { IdentityKeyPair } from '@pi-go/protocol';
import {
  createMobileRelayUpdater,
  type MobileRelayUpdaterOptions,
  type MobileUpdateInfo
} from './updater.js';

export * from './updater.js';

export interface ParsedPairingLink {
  relayUrl?: string;
  code?: string;
  directUrl?: string;
  hostId?: string;
  hostPubKey?: string;
}

export interface MobileBridgeAdapters {
  deviceName?: string;
  scanQrCode?: () => Promise<string | null>;
  hapticTap?: () => void;
  getOrCreateIdentity?: () => Promise<IdentityKeyPair>;
  defaultRelayUrl?: () => string;
  updater?: MobileRelayUpdaterOptions;
}

export interface MobileNativeBridge {
  readonly kind: 'mobile-capacitor';
  readonly deviceName: string;
  getOrCreateIdentity?: () => Promise<IdentityKeyPair>;
  scanQrCode?: () => Promise<string | null>;
  hapticTap?: () => void;
  defaultRelayUrl?: () => string;
  checkAppUpdate: (relayUrl: string) => Promise<MobileUpdateInfo | null>;
  downloadAppUpdate: (info: MobileUpdateInfo, onProgress?: (pct: number) => void) => Promise<void>;
  installAppUpdateAndRestart: (info?: MobileUpdateInfo) => Promise<void>;
  notifyAppReady: () => Promise<void>;
}

/**
 * Parses QR / deep-link pairing URIs produced by `pi-go pair`:
 * - `pigo://pair?relay=https://pi.example.com&code=7K4M-9P2Q`
 * - `https://pi.example.com/#pair=7K4M-9P2Q`
 * - Raw 8-char Crockford Base32 rolling code (`7K4M-9P2Q`)
 */
export function parsePairingUri(raw: string): ParsedPairingLink | null {
  const text = raw.trim();
  if (!text) return null;

  if (/^[0-9A-Za-z]{4}-?[0-9A-Za-z]{4}$/.test(text)) {
    return { code: text.toUpperCase() };
  }

  try {
    const url = new URL(text);
    if (url.protocol === 'pigo:') {
      const relayUrl = url.searchParams.get('relay') || undefined;
      const code = url.searchParams.get('code')?.toUpperCase() || undefined;
      const directUrl = url.searchParams.get('direct') || undefined;
      const hostId = url.searchParams.get('hostId') || undefined;
      const hostPubKey = url.searchParams.get('pub') || undefined;
      if (!relayUrl && !code && !directUrl) return null;
      return { relayUrl, code, directUrl, hostId, hostPubKey };
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      const hash = url.hash.replace(/^#/, '');
      const hashParams = new URLSearchParams(hash);
      const code = (hashParams.get('pair') || url.searchParams.get('code') || '').toUpperCase() || undefined;
      return {
        relayUrl: url.origin,
        code
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function createMobileBridge(adapters: MobileBridgeAdapters = {}): MobileNativeBridge {
  const updater = createMobileRelayUpdater(adapters.updater);
  return {
    kind: 'mobile-capacitor',
    deviceName: adapters.deviceName || 'Pi-Go Mobile',
    getOrCreateIdentity: adapters.getOrCreateIdentity,
    scanQrCode: adapters.scanQrCode,
    hapticTap: adapters.hapticTap,
    defaultRelayUrl: adapters.defaultRelayUrl,
    checkAppUpdate: updater.checkAppUpdate,
    downloadAppUpdate: updater.downloadAppUpdate,
    installAppUpdateAndRestart: updater.installAppUpdateAndRestart,
    notifyAppReady: updater.notifyAppReady
  };
}

export function installMobileBridge(adapters: MobileBridgeAdapters = {}): MobileNativeBridge {
  const bridge = createMobileBridge(adapters);
  if (typeof window !== 'undefined') {
    (window as unknown as { __PIGO_NATIVE_BRIDGE__?: MobileNativeBridge }).__PIGO_NATIVE_BRIDGE__ = bridge;
  }
  return bridge;
}
