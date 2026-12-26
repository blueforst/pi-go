import {
  compareSemver,
  isNewerVersion,
  resolveRelayUpdateUrl,
  validateRelayTrustedManifest,
  verifyUpdateManifest,
  type IdentityKeyPair,
  type SignedUpdateManifest,
  type UpdateArtifactEntry
} from '@pi-go/protocol';

export const DEFAULT_LOCAL_HOST_PORT = 7788;

export interface LocalHostStatus {
  running: boolean;
  managedByDesktop: boolean;
  pid?: number;
  directUrl?: string;
}

export interface LocalPairing {
  directUrl: string;
  code: string;
  hostSignPub: string;
}

export interface DesktopEnvStatus {
  runtimeDir: string;
  nodeInstalled: boolean;
  nodeVersion?: string;
  nodePath?: string;
  npmInstalled: boolean;
  npmVersion?: string;
  hostInstalled: boolean;
  hostManaged: boolean;
  hostVersion?: string;
  hostPath?: string;
  hostRunning: boolean;
  hostPid?: number;
  hostDirectUrl?: string;
  piInstalled: boolean;
  piManaged: boolean;
  piPackage: string;
  piVersion?: string;
  piLatestVersion?: string;
  piUpdateAvailable: boolean;
  piPath?: string;
  checkedAt: string;
}

export interface DesktopInstallResult {
  ok: boolean;
  source: string;
  version?: string;
  path?: string;
  output: string;
  error?: string;
}

export interface DesktopUpdateInfo {
  available: boolean;
  version: string;
  buildId?: string;
  notes?: string;
  mode: 'native';
  platformKey?: string;
  downloadUrl?: string;
  sha256?: string;
  size?: number;
  downloaded?: boolean;
}

export interface DesktopBridgeOptions {
  deviceName?: string;
  appVersion?: string;
  appBuildId?: string;
  trustedPublicKeys?: string[];
  fetchImpl?: typeof fetch;
}

export type TauriInvoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface DesktopNativeBridge {
  readonly kind: 'desktop-tauri';
  readonly deviceName: string;
  readonly appVersion: string;
  getOrCreateIdentity?: () => Promise<IdentityKeyPair>;
  pickLocalDirectory: () => Promise<string | null>;
  startLocalHost: (
    relayUrl?: string,
    port?: number,
    opts?: { relaySecret?: string; hostName?: string }
  ) => Promise<LocalHostStatus>;
  pairLocalHost: () => Promise<LocalPairing>;
  stopLocalHost: () => Promise<LocalHostStatus>;
  localHostStatus: () => Promise<LocalHostStatus>;
  getDesktopEnvStatus: (opts?: { checkLatest?: boolean; piPackage?: string }) => Promise<DesktopEnvStatus>;
  installLocalHost: (opts?: { relayUrl?: string; packageSpec?: string }) => Promise<DesktopInstallResult>;
  installOrUpdateLocalPi: (opts?: { packageSpec?: string; globalInstall?: boolean }) => Promise<DesktopInstallResult>;
  checkAppUpdate: (relayUrl: string) => Promise<DesktopUpdateInfo | null>;
  downloadAppUpdate: (info: DesktopUpdateInfo, onProgress?: (pct: number) => void) => Promise<void>;
  installAppUpdateAndRestart: () => Promise<void>;
}

/**
 * Installs Tauri v2 native capabilities onto window.__PIGO_NATIVE_BRIDGE__
 * so the shared @pi-go/web frontend can pick local folders, install/update
 * local pi-go-host & Pi kernel, manage the local Host supervisor, and
 * auto-download + install desktop updates distributed directly by Relay.
 */
export function createDesktopBridge(
  invoke: TauriInvoke,
  deviceNameOrOpts: string | DesktopBridgeOptions = 'Pi-Go Desktop'
): DesktopNativeBridge {
  const opts: DesktopBridgeOptions =
    typeof deviceNameOrOpts === 'string' ? { deviceName: deviceNameOrOpts } : deviceNameOrOpts;
  const deviceName = opts.deviceName || 'Pi-Go Desktop';
  const appVersion = opts.appVersion || '0.1.0';
  const appBuildId = opts.appBuildId || '';
  const fetchImpl = opts.fetchImpl ?? fetch;

  return {
    kind: 'desktop-tauri',
    deviceName,
    appVersion,
    async pickLocalDirectory(): Promise<string | null> {
      return invoke<string | null>('pick_local_directory');
    },
    async startLocalHost(
      relayUrl?: string,
      port?: number,
      extra?: { relaySecret?: string; hostName?: string }
    ): Promise<LocalHostStatus> {
      return invoke<LocalHostStatus>('start_local_host', {
        relayUrl: relayUrl ?? null,
        ...(typeof port === 'number' ? { port } : {}),
        ...(extra?.relaySecret ? { relaySecret: extra.relaySecret } : {}),
        ...(extra?.hostName ? { hostName: extra.hostName } : {})
      });
    },
    pairLocalHost: () => invoke<LocalPairing>('pair_local_host'),
    async stopLocalHost(): Promise<LocalHostStatus> {
      return invoke<LocalHostStatus>('stop_local_host');
    },
    async localHostStatus(): Promise<LocalHostStatus> {
      return invoke<LocalHostStatus>('local_host_status');
    },
    async getDesktopEnvStatus(params?: { checkLatest?: boolean; piPackage?: string }): Promise<DesktopEnvStatus> {
      return invoke<DesktopEnvStatus>('desktop_env_status', {
        checkLatest: Boolean(params?.checkLatest),
        ...(params?.piPackage ? { piPackage: params.piPackage } : {})
      });
    },
    async installLocalHost(params?: { relayUrl?: string; packageSpec?: string }): Promise<DesktopInstallResult> {
      return invoke<DesktopInstallResult>('install_local_host', {
        relayUrl: params?.relayUrl ?? null,
        packageSpec: params?.packageSpec ?? null
      });
    },
    async installOrUpdateLocalPi(params?: {
      packageSpec?: string;
      globalInstall?: boolean;
    }): Promise<DesktopInstallResult> {
      return invoke<DesktopInstallResult>('install_or_update_local_pi', {
        packageSpec: params?.packageSpec ?? null,
        globalInstall: Boolean(params?.globalInstall)
      });
    },
    async checkAppUpdate(relayUrl: string): Promise<DesktopUpdateInfo | null> {
      const target = await invoke<string>('desktop_update_target').catch(() => '');
      const manifestUrl = resolveRelayUpdateUrl(relayUrl, '/updates/desktop/manifest.json');
      const res = await fetchImpl(manifestUrl, { cache: 'no-store' });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Desktop update check failed: HTTP ${res.status}`);
      const raw = (await res.json()) as SignedUpdateManifest;

      const trustedKeys = (opts.trustedPublicKeys ?? []).map((k) => k.trim()).filter(Boolean);
      if (trustedKeys.length > 0) {
        const verified = verifyUpdateManifest(raw, trustedKeys, 'desktop');
        if (!verified.ok) {
          throw new Error(`Desktop update signature verification failed: ${verified.error}`);
        }
      }

      const checked = validateRelayTrustedManifest(raw, 'desktop');
      if (!checked.ok) throw new Error('Invalid desktop update manifest: ' + checked.error);
      const { payload } = checked.manifest;
      const newer = isNewerVersion(payload.version, appVersion, payload.buildId, appBuildId);
      if (!newer) {
        return { available: false, version: payload.version, buildId: payload.buildId, mode: 'native' };
      }

      const platforms = payload.platforms ?? {};
      const entry: UpdateArtifactEntry | undefined =
        (target && platforms[target]) || payload.artifact;
      if (!entry) return null;

      if (entry.minRuntimeVersion && compareSemver(appVersion, entry.minRuntimeVersion) < 0) {
        return null;
      }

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
    async downloadAppUpdate(info: DesktopUpdateInfo, onProgress?: (pct: number) => void): Promise<void> {
      if (!info.downloadUrl || !info.sha256) {
        throw new Error('Missing desktop update download URL or SHA-256 digest');
      }
      onProgress?.(10);
      await invoke('download_app_update', {
        version: info.version,
        url: info.downloadUrl,
        expectedSha256: info.sha256,
        expectedSize: info.size
      });
      onProgress?.(100);
    },
    async installAppUpdateAndRestart(): Promise<void> {
      await invoke('install_app_update_and_restart');
    }
  };
}

export function installDesktopBridge(
  invoke: TauriInvoke,
  deviceNameOrOpts?: string | DesktopBridgeOptions
): DesktopNativeBridge {
  const bridge = createDesktopBridge(invoke, deviceNameOrOpts);
  if (typeof window !== 'undefined') {
    (window as unknown as { __PIGO_NATIVE_BRIDGE__?: DesktopNativeBridge }).__PIGO_NATIVE_BRIDGE__ = bridge;
  }
  return bridge;
}
