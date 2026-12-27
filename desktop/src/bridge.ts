import { Channel } from '@tauri-apps/api/core';
import { checkDesktopUpdate, downloadDesktopUpdate, type DesktopUpdateInfo } from '../../packages/web/src/lib/desktopUpdate';
import {
  type DesktopEnvProbe,
  type DesktopEnvStatus,
  type DesktopInstallResult,
  type DesktopPiVersionCheck,
  type LocalHostInstaller,
  type LocalHostStatus,
  type LocalPairing,
  type LocalPiInstaller,
  type IdentityKeyPair
} from '@pi-go/protocol';

export const DEFAULT_LOCAL_HOST_PORT = 7788;

export type {
  DesktopEnvStatus, DesktopInstallResult, LocalHostStatus, LocalPairing
} from '@pi-go/protocol';

export type { DesktopUpdateInfo };

export interface DesktopBridgeOptions {
  deviceName?: string;
  appVersion?: string;
  appBuildId?: string;
  trustedPublicKeys?: string[];
  fetchImpl?: typeof fetch;
}

export type TauriInvoke = typeof import('@tauri-apps/api/core').invoke;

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
  getDesktopEnvStatus: DesktopEnvProbe;
  getDesktopPiLatestVersion: DesktopPiVersionCheck;
  installLocalHost: LocalHostInstaller;
  installOrUpdateLocalPi: LocalPiInstaller;
  checkAppUpdate: (relayUrl: string, signal?: AbortSignal) => Promise<DesktopUpdateInfo | null>;
  downloadAppUpdate: (info: DesktopUpdateInfo, onProgress?: (pct: number) => void, signal?: AbortSignal) => Promise<void>;
  installAppUpdateAndRestart: (info?: DesktopUpdateInfo) => Promise<void>;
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
    async getDesktopEnvStatus(params) {
      return invoke<DesktopEnvStatus>('desktop_env_status', {
        checkLatest: Boolean(params?.checkLatest),
        ...(params?.piPackage ? { piPackage: params.piPackage } : {})
      });
    },
    getDesktopPiLatestVersion: piPackage => invoke<string | null>('desktop_pi_latest_version', { piPackage }),
    async installLocalHost(params, onProgress) {
      return invoke<DesktopInstallResult>('install_local_host', {
        ...(onProgress ? { progress: new Channel<string>(onProgress) } : {}),
        relayUrl: params?.relayUrl ?? null,
        packageSpec: params?.packageSpec ?? null
      });
    },
    async installOrUpdateLocalPi(params, onProgress) {
      return invoke<DesktopInstallResult>('install_or_update_local_pi', {
        ...(onProgress ? { progress: new Channel<string>(onProgress) } : {}),
        ...(params?.offline ? { offline: true } : {}),
        packageSpec: params?.packageSpec ?? null,
        globalInstall: Boolean(params?.globalInstall)
      });
    },
    checkAppUpdate: (relayUrl, signal) => checkDesktopUpdate(invoke, relayUrl, appVersion, appBuildId, { ...opts, signal }),
    downloadAppUpdate: (info, onProgress, signal) => downloadDesktopUpdate(invoke, info, onProgress, fetchImpl, signal),
    async installAppUpdateAndRestart(info): Promise<void> {
      if (info?.sha256) await invoke('install_app_update_and_restart', { expectedSha256: info.sha256 });
      else await invoke('install_app_update_and_restart');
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
