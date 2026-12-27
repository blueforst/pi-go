import { relayAddress } from './connectionAddress';
import { createMobileRelayUpdater, type CapacitorUpdaterPluginLike } from './mobileUpdate';
import {
  generateIdentityKeyPair,
  type DesktopEnvProbe,
  type DesktopEnvStatus,
  type DesktopInstallResult,
  type DesktopPiVersionCheck,
  type InstallProgress,
  type LocalDependencyInstaller,
  type LocalHostInstaller,
  type LocalHostStatus,
  type LocalPairing,
  type LocalPiInstaller,
  type IdentityKeyPair
} from '@pi-go/protocol';

export type PlatformKind = 'web' | 'desktop-tauri' | 'mobile-capacitor';
export const DEFAULT_HOST_LISTEN_PORT = 7788;

export type {
  DesktopEnvStatus, DesktopInstallResult, LocalHostStatus, LocalPairing
} from '@pi-go/protocol';

export interface NativeAppUpdateInfo {
  available: boolean;
  version: string;
  buildId?: string;
  notes?: string;
  mode: 'native' | 'web-ota' | 'external';
  platformKey?: string;
  downloadUrl?: string;
  sha256?: string;
  size?: number;
  minNativeVersion?: string;
  requiresNativeUpgrade?: boolean;
  downloaded?: boolean;
}

export interface PlatformBridge {
  readonly kind: PlatformKind;
  readonly deviceName: string;
  readonly appVersion?: string;
  getOrCreateIdentity(): Promise<IdentityKeyPair>;
  pickLocalDirectory?: () => Promise<string | null>;
  scanQrCode?: () => Promise<string | null>;
  hapticTap?: () => void;
  startLocalHost?: (
    relayUrl?: string,
    port?: number,
    opts?: { relaySecret?: string; hostName?: string }
  ) => Promise<LocalHostStatus>;
  pairLocalHost?: () => Promise<LocalPairing>;
  stopLocalHost?: () => Promise<LocalHostStatus>;
  localHostStatus?: () => Promise<LocalHostStatus>;
  getDesktopEnvStatus?: DesktopEnvProbe;
  getDesktopPiLatestVersion?: DesktopPiVersionCheck;
  repairLocalDependencies?: LocalDependencyInstaller;
  installLocalHost?: LocalHostInstaller;
  installOrUpdateLocalPi?: LocalPiInstaller;
  checkAppUpdate?: (relayUrl: string, signal?: AbortSignal) => Promise<NativeAppUpdateInfo | null>;
  downloadAppUpdate?: (info: NativeAppUpdateInfo, onProgress?: (pct: number) => void, signal?: AbortSignal) => Promise<void>;
  installAppUpdateAndRestart?: (info?: NativeAppUpdateInfo) => Promise<void>;
  notifyAppReady?: () => Promise<void>;
  defaultRelayUrl(): string;
}

const IDENTITY_STORAGE_KEY = 'pigo_device_identity_v1';

interface TauriInternalsLike {
  transformCallback?: unknown;
  invoke?: typeof import('@tauri-apps/api/core').invoke;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsLike;
    Capacitor?: {
      isNativePlatform?: () => boolean;
      getPlatform?: () => string;
      Plugins?: {
        CapacitorUpdater?: CapacitorUpdaterPluginLike;
      };
    };
    __PIGO_NATIVE_BRIDGE__?: Partial<PlatformBridge>;
  }
}

function getWindow(): Window | undefined {
  return typeof window !== 'undefined' ? window : undefined;
}

function getCompiledAppVersion(): string {
  return typeof __PIGO_APP_VERSION__ === 'string' && __PIGO_APP_VERSION__ ? __PIGO_APP_VERSION__ : '0.1.0';
}

function getCompiledBuildId(): string {
  return typeof __PIGO_BUILD_ID__ === 'string' && __PIGO_BUILD_ID__ ? __PIGO_BUILD_ID__ : '';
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
    // The browser and older shells do not need the native channel code.
    const progressArgs = async (onProgress?: InstallProgress, cancellable = true) => {
      if (!onProgress || typeof win.__TAURI_INTERNALS__?.transformCallback !== 'function') return {};
      const { Channel } = await import('@tauri-apps/api/core');
      const progress = new Channel<string>();
      const cancel = cancellable ? () => tauriInvoke<boolean>('cancel_local_install', { id: progress.id }) : undefined;
      progress.onmessage = message => onProgress(message, cancel);
      return { progress };
    };
    const appVersion = getCompiledAppVersion();
    const appBuildId = getCompiledBuildId();
    win.__PIGO_NATIVE_BRIDGE__ = {
      kind: 'desktop-tauri',
      deviceName: 'Pi-Go Desktop',
      appVersion,
      pickLocalDirectory: () => tauriInvoke<string | null>('pick_local_directory'),
      startLocalHost: (relayUrl?: string, port?: number, opts?: { relaySecret?: string; hostName?: string }) =>
        tauriInvoke<LocalHostStatus>('start_local_host', {
          relayUrl: relayUrl ?? null,
          ...(typeof port === 'number' ? { port } : {}),
          ...(opts?.relaySecret ? { relaySecret: opts.relaySecret } : {}),
          ...(opts?.hostName ? { hostName: opts.hostName } : {})
        }),
      pairLocalHost: () => tauriInvoke<LocalPairing>('pair_local_host'),
      stopLocalHost: () => tauriInvoke<LocalHostStatus>('stop_local_host'),
      localHostStatus: () => tauriInvoke<LocalHostStatus>('local_host_status'),
      getDesktopEnvStatus: opts =>
        tauriInvoke<DesktopEnvStatus>('desktop_env_status', {
          checkLatest: Boolean(opts?.checkLatest),
          ...(opts?.piPackage ? { piPackage: opts.piPackage } : {})
        }),
      getDesktopPiLatestVersion: piPackage => tauriInvoke<string | null>('desktop_pi_latest_version', { piPackage }),
      repairLocalDependencies: async (onProgress, search) =>
        tauriInvoke<DesktopInstallResult>('repair_local_dependencies', {
          ...await progressArgs(onProgress), searchForPort: search?.port, offline: search?.offline
        }),
      installLocalHost: async (opts, onProgress) =>
        tauriInvoke<DesktopInstallResult>('install_local_host', {
          ...await progressArgs(onProgress),
          relayUrl: opts?.relayUrl ?? null,
          packageSpec: opts?.packageSpec ?? null
        }),
      installOrUpdateLocalPi: async (opts, onProgress) =>
        tauriInvoke<DesktopInstallResult>('install_or_update_local_pi', {
          ...(opts?.offline ? { offline: true } : {}),
          ...await progressArgs(onProgress, !opts?.globalInstall),
          packageSpec: opts?.packageSpec ?? null,
          globalInstall: Boolean(opts?.globalInstall)
        }),
      checkAppUpdate: async (relayUrl, signal) => {
        const { checkDesktopUpdate } = await import('./desktopUpdate');
        return checkDesktopUpdate(tauriInvoke, relayUrl, appVersion, appBuildId, { signal });
      },
      downloadAppUpdate: async (info, onProgress, signal) => {
        const { downloadDesktopUpdate } = await import('./desktopUpdate');
        return downloadDesktopUpdate(tauriInvoke, info, onProgress, fetch, signal);
      },
      installAppUpdateAndRestart: async info => {
        await tauriInvoke('install_app_update_and_restart', { expectedSha256: info?.sha256 });
      }
    };
    return;
  }

  if (win.Capacitor?.isNativePlatform?.()) {
    const plat = win.Capacitor.getPlatform?.() || 'Mobile';
    const appVersion = getCompiledAppVersion();
    const appBuildId = getCompiledBuildId();
    win.__PIGO_NATIVE_BRIDGE__ = {
      kind: 'mobile-capacitor',
      deviceName: `Pi-Go ${plat}`,
      appVersion,
      ...createMobileRelayUpdater({ webVersion: appVersion, webBuildId: appBuildId })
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

    get appVersion(): string {
      return resolveNative()?.appVersion || getCompiledAppVersion();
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

    get startLocalHost():
      | ((
          relayUrl?: string,
          port?: number,
          opts?: { relaySecret?: string; hostName?: string }
        ) => Promise<LocalHostStatus>)
      | undefined {
      return resolveNative()?.startLocalHost;
    },

    get pairLocalHost() {
      return resolveNative()?.pairLocalHost;
    },

    get stopLocalHost(): (() => Promise<LocalHostStatus>) | undefined {
      return resolveNative()?.stopLocalHost;
    },

    get localHostStatus(): (() => Promise<LocalHostStatus>) | undefined {
      return resolveNative()?.localHostStatus;
    },

    get getDesktopEnvStatus(): DesktopEnvProbe | undefined {
      return resolveNative()?.getDesktopEnvStatus;
    },

    get getDesktopPiLatestVersion(): DesktopPiVersionCheck | undefined {
      return resolveNative()?.getDesktopPiLatestVersion;
    },

    get repairLocalDependencies(): LocalDependencyInstaller | undefined {
      return resolveNative()?.repairLocalDependencies;
    },

    get installLocalHost(): LocalHostInstaller | undefined {
      return resolveNative()?.installLocalHost;
    },

    get installOrUpdateLocalPi(): LocalPiInstaller | undefined {
      return resolveNative()?.installOrUpdateLocalPi;
    },

    get checkAppUpdate(): PlatformBridge['checkAppUpdate'] {
      return resolveNative()?.checkAppUpdate;
    },

    get downloadAppUpdate(): PlatformBridge['downloadAppUpdate'] {
      return resolveNative()?.downloadAppUpdate;
    },

    get installAppUpdateAndRestart(): ((info?: NativeAppUpdateInfo) => Promise<void>) | undefined {
      return resolveNative()?.installAppUpdateAndRestart;
    },

    get notifyAppReady(): (() => Promise<void>) | undefined {
      return resolveNative()?.notifyAppReady;
    },

    defaultRelayUrl(): string {
      const native = resolveNative();
      if (native?.defaultRelayUrl) return native.defaultRelayUrl();
      try {
        const saved = relayAddress(localStorage.getItem('pigo_relay_url') || '');
        if (saved) return saved;
      } catch {
        // ignore storage error
      }
      const win = getWindow();
      if (native || win?.__TAURI_INTERNALS__ || win?.Capacitor?.isNativePlatform?.()) return '';
      if (win && win.location?.protocol?.startsWith('http')) {
        const dirUrl = new URL('./', win.location.href).href.replace(/\/+$/, '');
        return dirUrl;
      }
      return '';
    }
  };
}
