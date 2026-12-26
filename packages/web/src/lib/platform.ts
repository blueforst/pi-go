import { relayAddress } from './connectionAddress';
import {
  compareSemver,
  generateIdentityKeyPair,
  isNewerVersion,
  resolveRelayUpdateUrl,
  validateRelayTrustedManifest,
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
  type IdentityKeyPair,
  type SignedUpdateManifest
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
  checkAppUpdate?: (relayUrl: string) => Promise<NativeAppUpdateInfo | null>;
  downloadAppUpdate?: (info: NativeAppUpdateInfo, onProgress?: (pct: number) => void) => Promise<void>;
  installAppUpdateAndRestart?: (info?: NativeAppUpdateInfo) => Promise<void>;
  notifyAppReady?: () => Promise<void>;
  defaultRelayUrl(): string;
}

const IDENTITY_STORAGE_KEY = 'pigo_device_identity_v1';

interface TauriInternalsLike {
  transformCallback?: unknown;
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

interface CapacitorUpdaterPluginLike {
  download(options: { url: string; version: string }): Promise<{ id: string; version: string }>;
  set(options: { id: string }): Promise<void>;
  notifyAppReady(): Promise<void>;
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
      checkAppUpdate: async (relayUrl: string): Promise<NativeAppUpdateInfo | null> => {
        const target = await tauriInvoke<string>('desktop_update_target').catch(() => '');
        const res = await fetch(resolveRelayUpdateUrl(relayUrl, '/updates/desktop/manifest.json'), {
          cache: 'no-store'
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`桌面端检查更新失败 (HTTP ${res.status})`);
        const checked = validateRelayTrustedManifest(await res.json(), 'desktop');
        if (!checked.ok) throw new Error('桌面端更新清单无效，' + checked.error);
        const { payload } = checked.manifest;
        if (!isNewerVersion(payload.version, appVersion, payload.buildId, appBuildId)) {
          return { available: false, version: payload.version, buildId: payload.buildId, mode: 'native' };
        }
        const entry = (target && payload.platforms?.[target]) || payload.artifact;
        if (!entry || (entry.minRuntimeVersion && compareSemver(appVersion, entry.minRuntimeVersion) < 0)) return null;
        return {
          available: true,
          version: payload.version,
          buildId: payload.buildId,
          notes: payload.notes,
          mode: 'native',
          platformKey: target || undefined,
          downloadUrl: resolveRelayUpdateUrl(relayUrl, entry.url),
          sha256: entry.sha256,
          size: entry.size
        };
      },
      downloadAppUpdate: async (info: NativeAppUpdateInfo, onProgress?: (pct: number) => void) => {
        if (!info.downloadUrl || !info.sha256) {
          throw new Error('缺少桌面端更新包下载地址或 SHA-256 校验值');
        }
        onProgress?.(10);
        await tauriInvoke('download_app_update', {
          version: info.version,
          url: info.downloadUrl,
          expectedSha256: info.sha256,
          expectedSize: info.size
        });
        onProgress?.(100);
      },
      installAppUpdateAndRestart: async () => {
        await tauriInvoke('install_app_update_and_restart');
      }
    };
    return;
  }

  if (win.Capacitor?.isNativePlatform?.()) {
    const plat = win.Capacitor.getPlatform?.() || 'Mobile';
    const appVersion = getCompiledAppVersion();
    const appBuildId = getCompiledBuildId();
    let stagedBundleId: string | null = null;
    win.__PIGO_NATIVE_BRIDGE__ = {
      kind: 'mobile-capacitor',
      deviceName: `Pi-Go ${plat}`,
      appVersion,
      checkAppUpdate: async (relayUrl: string): Promise<NativeAppUpdateInfo | null> => {
        const res = await fetch(resolveRelayUpdateUrl(relayUrl, '/updates/mobile/manifest.json'), {
          cache: 'no-store'
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`移动端检查更新失败 (HTTP ${res.status})`);
        const raw = (await res.json()) as SignedUpdateManifest;
        const payload = raw?.payload;
        if (!payload || payload.target !== 'mobile' || !payload.version) return null;
        if (!isNewerVersion(payload.version, appVersion, payload.buildId, appBuildId)) {
          return { available: false, version: payload.version, buildId: payload.buildId, mode: 'web-ota' };
        }
        const entry = payload.artifact ?? payload.platforms?.['web-bundle'];
        if (!entry) return null;
        return {
          available: true,
          version: payload.version,
          buildId: payload.buildId,
          notes: payload.notes,
          mode: 'web-ota',
          downloadUrl: resolveRelayUpdateUrl(relayUrl, entry.url),
          sha256: entry.sha256,
          minNativeVersion: payload.minNativeVersion,
          requiresNativeUpgrade: false
        };
      },
      downloadAppUpdate: async (info: NativeAppUpdateInfo, onProgress?: (pct: number) => void) => {
        const updater = win.Capacitor?.Plugins?.CapacitorUpdater;
        if (!updater) throw new Error('当前移动壳未安装 CapacitorUpdater 热更新插件');
        if (!info.downloadUrl) throw new Error('缺少移动端更新包地址');
        onProgress?.(15);
        const downloaded = await updater.download({
          url: info.downloadUrl,
          version: info.buildId ? `${info.version}-${info.buildId}` : info.version
        });
        stagedBundleId = downloaded.id;
        onProgress?.(100);
      },
      installAppUpdateAndRestart: async (info?: NativeAppUpdateInfo) => {
        if (info?.requiresNativeUpgrade && info.downloadUrl) {
          win.open(info.downloadUrl, '_blank', 'noopener');
          return;
        }
        const updater = win.Capacitor?.Plugins?.CapacitorUpdater;
        if (!updater || !stagedBundleId) throw new Error('尚无已下载就绪的热更新包');
        await updater.set({ id: stagedBundleId });
      },
      notifyAppReady: async () => {
        const updater = win.Capacitor?.Plugins?.CapacitorUpdater;
        if (updater) await updater.notifyAppReady();
      }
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

    get checkAppUpdate(): ((relayUrl: string) => Promise<NativeAppUpdateInfo | null>) | undefined {
      return resolveNative()?.checkAppUpdate;
    },

    get downloadAppUpdate():
      | ((info: NativeAppUpdateInfo, onProgress?: (pct: number) => void) => Promise<void>)
      | undefined {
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
