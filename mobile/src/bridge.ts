import type { IdentityKeyPair } from '@pi-go/protocol';
import {
  createMobileRelayUpdater,
  type MobileRelayUpdaterOptions,
  type MobileUpdateInfo
} from './updater.js';

export * from './updater.js';

// Native QR/deep-link handlers accept the same complete links as the Web client.
export { parsePairingLink as parsePairingUri, type PairingTarget as ParsedPairingLink } from '@pi-go/protocol';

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
