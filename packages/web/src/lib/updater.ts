import {
  fetchUpdateManifest,
  isNewerVersion,
  resolveRelayUpdateUrl,
  type WebVersionInfo
} from '@pi-go/protocol';
import type { NativeAppUpdateInfo, PlatformBridge, PlatformKind } from './platform';

export type ClientUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'native_required'
  | 'error';

export interface ClientUpdateStatus {
  currentVersion: string;
  currentBuildId: string;
  platform: PlatformKind;
  phase: ClientUpdatePhase;
  availableVersion?: string;
  availableBuildId?: string;
  notes?: string;
  progressPct?: number;
  downloadUrl?: string;
  minNativeVersion?: string;
  lastCheckedAt?: string;
  lastError?: string;
  failureStage?: 'check' | 'download' | 'install';
  nativeInfo?: NativeAppUpdateInfo;
}

export function clientUpdateError(stage: ClientUpdateStatus['failureStage']): string {
  if (stage === 'download') return '更新包下载失败';
  if (stage === 'install') return '安装更新失败';
  return '检查更新失败';
}

export function getClientVersionInfo(): { version: string; buildId: string } {
  const version =
    typeof __PIGO_APP_VERSION__ === 'string' && __PIGO_APP_VERSION__.trim()
      ? __PIGO_APP_VERSION__.trim()
      : '0.1.0';
  const buildId =
    typeof __PIGO_BUILD_ID__ === 'string' && __PIGO_BUILD_ID__.trim()
      ? __PIGO_BUILD_ID__.trim()
      : 'dev';
  return { version, buildId };
}

export function createInitialClientUpdateStatus(platform: PlatformKind): ClientUpdateStatus {
  const { version, buildId } = getClientVersionInfo();
  return {
    currentVersion: version,
    currentBuildId: buildId,
    platform,
    phase: 'idle'
  };
}

/**
 * Checks for a client update from the configured Relay (or current Web origin).
 * - Web: checks `/version.json` and marks `ready` immediately (click to reload).
 * - Desktop (Tauri): checks `/updates/desktop/manifest.json` via native bridge and
 *   automatically downloads in the background (`downloading` -> `ready`; click to install & restart).
 * - Mobile (Capacitor): checks `/updates/mobile/manifest.json` via native bridge,
 *   auto-downloads compatible OTA web bundles (`downloading` -> `ready`), or surfaces
 *   `native_required` (APK / TestFlight) when `minNativeVersion` exceeds the installed shell.
 */
export async function runClientUpdateCheck(params: {
  relayUrl: string;
  bridge: PlatformBridge;
  currentVersion?: string;
  currentBuildId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onStatus: (patch: Partial<ClientUpdateStatus>) => void;
}): Promise<ClientUpdateStatus> {
  const defaults = getClientVersionInfo();
  const currentVersion = params.currentVersion ?? params.bridge.appVersion ?? defaults.version;
  const currentBuildId = params.currentBuildId ?? defaults.buildId;
  const platform = params.bridge.kind;
  const fetchImpl = params.fetchImpl ?? fetch;
  const { signal } = params;

  const base: ClientUpdateStatus = {
    currentVersion,
    currentBuildId,
    platform,
    phase: 'checking',
    lastError: undefined,
    failureStage: undefined,
    availableVersion: undefined,
    availableBuildId: undefined,
    notes: undefined,
    nativeInfo: undefined,
    progressPct: undefined,
    downloadUrl: undefined,
    minNativeVersion: undefined
  };
  const cancelled = (): ClientUpdateStatus => ({ ...base, phase: 'idle' });
  if (signal?.aborted) return cancelled();
  params.onStatus(base);

  const relayBase =
    params.relayUrl.trim() ||
    (platform === 'web' && typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')
      ? new URL('./', window.location.href).href.replace(/\/+$/, '')
      : '');

  if (!relayBase) {
    const out: ClientUpdateStatus = {
      ...base,
      phase: 'idle',
      lastCheckedAt: new Date().toISOString()
    };
    params.onStatus(out);
    return out;
  }

  let downloading: ClientUpdateStatus | undefined;
  try {
    // 1. Web / PWA: compare `/version.json` on Relay origin
    if (platform === 'web' || !params.bridge.checkAppUpdate) {
      const url = resolveRelayUpdateUrl(relayBase, '/version.json');
      const remote = await fetchUpdateManifest(url, { fetchImpl, signal }) as Partial<WebVersionInfo> | undefined;
      if (signal?.aborted) return cancelled();
      const checkedAt = new Date().toISOString();
      if (remote === undefined) {
        const out: ClientUpdateStatus = { ...base, phase: 'idle', lastCheckedAt: checkedAt };
        params.onStatus(out);
        return out;
      }
      if (typeof remote?.version !== 'string' || !remote.version.trim() ||
          typeof remote.buildId !== 'string' || !remote.buildId.trim() ||
          (remote.notes !== undefined && typeof remote.notes !== 'string')) {
        throw new Error('Web 更新清单无效，请检查 version.json');
      }
      const newer = isNewerVersion(remote.version, currentVersion, remote.buildId, currentBuildId);
      if (!newer) {
        const out: ClientUpdateStatus = {
          ...base,
          phase: 'idle',
          availableVersion: undefined,
          availableBuildId: undefined,
          notes: undefined,
          lastCheckedAt: checkedAt
        };
        params.onStatus(out);
        return out;
      }
      const ready: ClientUpdateStatus = {
        ...base,
        phase: 'ready',
        availableVersion: remote.version,
        availableBuildId: remote.buildId,
        notes: remote.notes,
        progressPct: 100,
        lastCheckedAt: checkedAt
      };
      params.onStatus(ready);
      return ready;
    }

    // 2. Desktop (Tauri) / Mobile (Capacitor) via native bridge
    const info = await params.bridge.checkAppUpdate(relayBase, signal);
    if (signal?.aborted) return cancelled();
    const checkedAt = new Date().toISOString();
    if (!info || !info.available) {
      const out: ClientUpdateStatus = {
        ...base,
        phase: 'idle',
        availableVersion: undefined,
        availableBuildId: undefined,
        notes: undefined,
        nativeInfo: undefined,
        lastCheckedAt: checkedAt
      };
      params.onStatus(out);
      return out;
    }

    if (info.requiresNativeUpgrade) {
      const needNative: ClientUpdateStatus = {
        ...base,
        phase: 'native_required',
        availableVersion: info.version,
        availableBuildId: info.buildId,
        notes: info.notes,
        downloadUrl: info.downloadUrl,
        minNativeVersion: info.minNativeVersion,
        nativeInfo: info,
        lastCheckedAt: checkedAt
      };
      params.onStatus(needNative);
      return needNative;
    }

    // Auto-download in the background so clicking the update icon immediately installs & restarts
    if (params.bridge.downloadAppUpdate && !info.downloaded) {
      downloading = {
        ...base,
        phase: 'downloading',
        availableVersion: info.version,
        availableBuildId: info.buildId,
        notes: info.notes,
        progressPct: 0,
        downloadUrl: info.downloadUrl,
        nativeInfo: info,
        lastCheckedAt: checkedAt
      };
      params.onStatus(downloading);
      if (signal?.aborted) return cancelled();
      let active = true;
      try {
        await params.bridge.downloadAppUpdate(info, (pct) => {
          if (!active || signal?.aborted || !downloading || !Number.isFinite(pct)) return;
          const progressPct = Math.max(0, Math.min(99, Math.floor(pct)));
          if (progressPct === downloading.progressPct) return;
          downloading = { ...downloading, progressPct };
          params.onStatus({ progressPct });
        }, signal);
      } finally {
        active = false;
      }
      if (signal?.aborted) return cancelled();
    }

    const ready: ClientUpdateStatus = {
      ...base,
      phase: 'ready',
      availableVersion: info.version,
      availableBuildId: info.buildId,
      notes: info.notes,
      progressPct: 100,
      downloadUrl: info.downloadUrl,
      nativeInfo: { ...info, downloaded: true },
      lastCheckedAt: checkedAt
    };
    params.onStatus(ready);
    return ready;
  } catch (err) {
    if (signal?.aborted) return cancelled();
    const out: ClientUpdateStatus = {
      ...(downloading ?? base),
      phase: 'error',
      failureStage: downloading ? 'download' : 'check',
      lastCheckedAt: new Date().toISOString(),
      lastError: err instanceof Error ? err.message : String(err)
    };
    params.onStatus(out);
    return out;
  }
}

export async function applyReadyClientUpdate(params: {
  status: ClientUpdateStatus;
  bridge: PlatformBridge;
  onStatus: (patch: Partial<ClientUpdateStatus>) => void;
}): Promise<void> {
  if (params.status.platform === 'web' || !params.bridge.installAppUpdateAndRestart) {
    params.onStatus({ phase: 'installing' });
    // The Relay revalidates index.html and serves hashed assets. CacheStorage
    // belongs to the entire origin, including apps hosted at other paths.
    if (typeof window !== 'undefined') window.location.reload();
    return;
  }

  params.onStatus({ phase: 'installing', lastError: undefined });
  try {
    await params.bridge.installAppUpdateAndRestart(params.status.nativeInfo);
  } catch (err) {
    params.onStatus({
      phase: 'error',
      failureStage: 'install',
      lastError: err instanceof Error ? err.message : String(err)
    });
    throw err;
  }
}
