import {
  compareSemver,
  isNewerVersion,
  resolveRelayUpdateUrl,
  verifyUpdateManifest,
  type SignedUpdateManifest
} from '@pi-go/protocol';

export interface MobileUpdateInfo {
  available: boolean;
  version: string;
  buildId?: string;
  notes?: string;
  mode: 'web-ota' | 'native' | 'external';
  downloadUrl?: string;
  sha256?: string;
  minNativeVersion?: string;
  requiresNativeUpgrade?: boolean;
  downloaded?: boolean;
}

/**
 * Runtime interface matching self-hosted `@capgo/capacitor-updater` manual mode.
 * Zero extra build dependency required; resolved dynamically from Capacitor Plugins
 * or injected in tests.
 */
export interface CapacitorUpdaterPluginLike {
  download(options: { url: string; version: string }): Promise<{ id: string; version: string }>;
  set(options: { id: string }): Promise<void>;
  notifyAppReady(): Promise<void>;
}

export interface MobileRelayUpdaterOptions {
  /** Native Capacitor shell version (e.g. Android versionName / iOS CFBundleShortVersionString) */
  nativeVersion?: string;
  /** Currently running Web bundle version */
  webVersion?: string;
  /** Currently running Web bundle buildId */
  webBuildId?: string;
  /** Platform identifier ('android' | 'ios') */
  mobilePlatform?: 'android' | 'ios';
  /** Trusted Ed25519 release signing public keys (base64url) */
  trustedPublicKeys?: string[];
  /** Optional explicit plugin instance (defaults to Capacitor.Plugins.CapacitorUpdater) */
  plugin?: CapacitorUpdaterPluginLike;
  fetchImpl?: typeof fetch;
}

export interface MobileRelayUpdater {
  checkAppUpdate: (relayUrl: string) => Promise<MobileUpdateInfo | null>;
  downloadAppUpdate: (info: MobileUpdateInfo, onProgress?: (pct: number) => void) => Promise<void>;
  installAppUpdateAndRestart: (info?: MobileUpdateInfo) => Promise<void>;
  notifyAppReady: () => Promise<void>;
}

function resolveCapacitorUpdaterPlugin(explicit?: CapacitorUpdaterPluginLike): CapacitorUpdaterPluginLike | null {
  if (explicit) return explicit;
  if (typeof window === 'undefined') return null;
  const cap = (window as unknown as {
    Capacitor?: { Plugins?: { CapacitorUpdater?: CapacitorUpdaterPluginLike } };
  }).Capacitor;
  return cap?.Plugins?.CapacitorUpdater ?? null;
}

function detectMobilePlatform(explicit?: 'android' | 'ios'): 'android' | 'ios' {
  if (explicit) return explicit;
  if (typeof window !== 'undefined') {
    const cap = (window as unknown as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
    const p = cap?.getPlatform?.();
    if (p === 'ios') return 'ios';
    if (p === 'android') return 'android';
  }
  return 'android';
}

/**
 * Self-hosted Capacitor OTA updater pulling signed manifests & web bundles directly from
 * Pi-Go Relay (`/updates/mobile/manifest.json`), with automatic `notifyAppReady()` rollback
 * protection and native APK / iOS TestFlight fallback when `minNativeVersion` increases.
 */
export function createMobileRelayUpdater(opts: MobileRelayUpdaterOptions = {}): MobileRelayUpdater {
  const nativeVersion = opts.nativeVersion || '0.1.0';
  const webVersion = opts.webVersion || '0.1.0';
  const webBuildId = opts.webBuildId || '';
  const fetchImpl = opts.fetchImpl ?? fetch;
  let stagedBundle: { id: string; version: string } | null = null;

  return {
    async checkAppUpdate(relayUrl: string): Promise<MobileUpdateInfo | null> {
      const manifestUrl = resolveRelayUpdateUrl(relayUrl, '/updates/mobile/manifest.json');
      const res = await fetchImpl(manifestUrl, { cache: 'no-store' });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Mobile update check failed: HTTP ${res.status}`);
      const raw = (await res.json()) as SignedUpdateManifest;

      const trustedKeys = (opts.trustedPublicKeys ?? []).map((k) => k.trim()).filter(Boolean);
      if (trustedKeys.length > 0) {
        const verified = verifyUpdateManifest(raw, trustedKeys, 'mobile');
        if (!verified.ok) {
          throw new Error(`Mobile update signature verification failed: ${verified.error}`);
        }
      }

      const payload = raw?.payload;
      if (!payload || payload.target !== 'mobile' || !payload.version) return null;
      const newer = isNewerVersion(payload.version, webVersion, payload.buildId, webBuildId);
      if (!newer) {
        return { available: false, version: payload.version, buildId: payload.buildId, mode: 'web-ota' };
      }

      const plat = detectMobilePlatform(opts.mobilePlatform);
      const platforms = payload.platforms ?? {};
      const minNative = payload.minNativeVersion;
      const requiresNativeUpgrade = Boolean(minNative && compareSemver(nativeVersion, minNative) < 0);

      if (requiresNativeUpgrade) {
        const apkEntry = platforms['android-apk'];
        const iosEntry = platforms['ios-store'];
        const targetEntry = plat === 'android' ? apkEntry : iosEntry;
        return {
          available: true,
          version: payload.version,
          buildId: payload.buildId,
          notes: payload.notes,
          mode: plat === 'android' && apkEntry ? 'native' : 'external',
          downloadUrl: targetEntry ? resolveRelayUpdateUrl(relayUrl, targetEntry.url) : undefined,
          sha256: targetEntry?.sha256,
          minNativeVersion: minNative,
          requiresNativeUpgrade: true
        };
      }

      const webBundle = payload.artifact ?? platforms['web-bundle'];
      if (!webBundle) return null;
      return {
        available: true,
        version: payload.version,
        buildId: payload.buildId,
        notes: payload.notes,
        mode: 'web-ota',
        downloadUrl: resolveRelayUpdateUrl(relayUrl, webBundle.url),
        sha256: webBundle.sha256,
        minNativeVersion: minNative,
        requiresNativeUpgrade: false
      };
    },

    async downloadAppUpdate(info: MobileUpdateInfo, onProgress?: (pct: number) => void): Promise<void> {
      if (info.requiresNativeUpgrade || info.mode !== 'web-ota') {
        return;
      }
      const plugin = resolveCapacitorUpdaterPlugin(opts.plugin);
      if (!plugin) {
        throw new Error('CapacitorUpdater plugin is not installed in this native shell');
      }
      if (!info.downloadUrl) {
        throw new Error('Missing mobile OTA bundle URL');
      }
      onProgress?.(15);
      stagedBundle = await plugin.download({
        url: info.downloadUrl,
        version: info.buildId ? `${info.version}-${info.buildId}` : info.version
      });
      onProgress?.(100);
    },

    async installAppUpdateAndRestart(info?: MobileUpdateInfo): Promise<void> {
      if (info?.requiresNativeUpgrade && info.downloadUrl && typeof window !== 'undefined') {
        window.open(info.downloadUrl, '_blank', 'noopener');
        return;
      }
      const plugin = resolveCapacitorUpdaterPlugin(opts.plugin);
      if (!plugin || !stagedBundle) {
        throw new Error('No downloaded mobile OTA bundle is ready to activate');
      }
      await plugin.set({ id: stagedBundle.id });
    },

    async notifyAppReady(): Promise<void> {
      const plugin = resolveCapacitorUpdaterPlugin(opts.plugin);
      if (plugin) {
        await plugin.notifyAppReady();
      }
    }
  };
}
