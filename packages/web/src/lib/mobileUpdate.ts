import {
  compareSemver,
  isNewerVersion,
  resolveRelayUpdateUrl,
  verifyUpdateManifest,
  fetchUpdateManifest,
  validateRelayTrustedManifest
} from '@pi-go/protocol';

export interface MobileUpdateInfo {
  available: boolean;
  version: string;
  buildId?: string;
  notes?: string;
  mode: 'web-ota' | 'native' | 'external';
  downloadUrl?: string;
  sha256?: string;
  size?: number;
  minNativeVersion?: string;
  requiresNativeUpgrade?: boolean;
  downloaded?: boolean;
}

interface MobileBundle { id: string; version: string; checksum?: string; status?: string }

/** CapacitorUpdater in manual mode. Older native shells may lack list or getBuiltinVersion. */
export interface CapacitorUpdaterPluginLike {
  download(options: { url: string; version: string; checksum?: string }): Promise<MobileBundle>;
  getBuiltinVersion?(): Promise<{ version: string }>;
  list?(): Promise<{ bundles: MobileBundle[] }>;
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
  checkAppUpdate: (relayUrl: string, signal?: AbortSignal) => Promise<MobileUpdateInfo | null>;
  downloadAppUpdate: (info: MobileUpdateInfo, onProgress?: (pct: number) => void, signal?: AbortSignal) => Promise<void>;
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

function bundleVersion(info: MobileUpdateInfo): string {
  return info.buildId ? `${info.version}-${info.buildId}` : info.version;
}

function bundleKey(info: MobileUpdateInfo): string {
  return JSON.stringify([info.version, info.buildId, info.downloadUrl, info.sha256]);
}

function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('已取消移动端更新');
}

// Capacitor does not expose a cancel handle. Stop waiting for the native
// reply on Relay changes or a stuck call, and never stage a late result.
async function nativeCall<T>(call: () => Promise<T>, signal?: AbortSignal, timeoutMs = 10_000): Promise<T> {
  ensureActive(signal);
  let abort: () => void;
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('已取消移动端更新'));
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => reject(new Error('移动端更新超时，请重试')), timeoutMs);
  });
  try {
    return await Promise.race([call(), deadline]);
  } finally {
    clearTimeout(timer!);
    signal?.removeEventListener('abort', abort!);
  }
}

function complete(bundle: MobileBundle) {
  return bundle.status === 'success' || bundle.status === 'pending';
}

export function createMobileRelayUpdater(opts: MobileRelayUpdaterOptions = {}): MobileRelayUpdater {
  const webVersion = opts.webVersion || '0.1.0';
  const webBuildId = opts.webBuildId || '';
  const keys = (opts.trustedPublicKeys ?? []).map(k => k.trim()).filter(Boolean);
  const plugin = () => resolveCapacitorUpdaterPlugin(opts.plugin);
  let staged: { id: string; key: string } | undefined;
  let generation = 0;
  function ensureCurrent(request: number, signal?: AbortSignal) {
    ensureActive(signal);
    if (generation !== request) throw new Error('更新任务已变更，请重新检查更新');
  }

  return {
    async checkAppUpdate(relayUrl, signal) {
      ensureActive(signal);
      const request = ++generation;
      const previous = staged;
      staged = undefined;
      const url = resolveRelayUpdateUrl(relayUrl, '/updates/mobile/manifest.json');
      const raw = await fetchUpdateManifest(url, { fetchImpl: opts.fetchImpl, signal, credentials: 'omit' });
      ensureCurrent(request, signal);
      if (raw === undefined) return null;
      const checked = keys.length
        ? verifyUpdateManifest(raw, keys, 'mobile')
        : validateRelayTrustedManifest(raw, 'mobile');
      if (!checked.ok) throw new Error('移动端更新清单无效，' + checked.error);
      const { payload } = checked.manifest;
      const { version, buildId, notes, minNativeVersion, platforms } = payload;
      if (!isNewerVersion(version, webVersion, buildId, webBuildId)) {
        return { available: false, version, buildId, mode: 'web-ota' };
      }
      const updater = plugin();
      // The bundled UI may already have received an OTA. Its version does
      // not identify the native code actually installed on this phone.
      let native = opts.nativeVersion;
      if (minNativeVersion && !native && updater?.getBuiltinVersion) {
        native = (await nativeCall(() => updater.getBuiltinVersion!(), signal)).version;
        ensureCurrent(request, signal);
      }
      if (minNativeVersion && compareSemver(native || '0.1.0', minNativeVersion) < 0) {
        const android = detectMobilePlatform(opts.mobilePlatform) === 'android';
        const entry = platforms?.[android ? 'android-apk' : 'ios-store'];
        const link = android ? entry?.url : payload.iosStoreUrl || entry?.url;
        return {
          available: true, version, buildId, notes, minNativeVersion, requiresNativeUpgrade: true,
          mode: android && entry ? 'native' : 'external',
          downloadUrl: link ? resolveRelayUpdateUrl(relayUrl, link) : undefined,
          ...(entry ? { sha256: entry.sha256, size: entry.size } : {})
        };
      }

      const bundle = payload.artifact ?? platforms?.['web-bundle'];
      if (!bundle) return null;
      const info: MobileUpdateInfo = {
        available: true, version, buildId, notes, minNativeVersion, mode: 'web-ota',
        downloadUrl: resolveRelayUpdateUrl(relayUrl, bundle.url), sha256: bundle.sha256.toLowerCase(),
        size: bundle.size, requiresNativeUpgrade: false
      };
      // Reuse only complete bundles, including after the native shell restarted.
      // A version alone is ambiguous when several Relays publish the same tag.
      const key = bundleKey(info);
      if (updater?.list) {
        const { bundles } = await nativeCall(() => updater.list!(), signal);
        ensureCurrent(request, signal);
        const match = bundles.find(b => b.id && b.version === bundleVersion(info) && complete(b) &&
          b.checksum?.toLowerCase() === info.sha256);
        staged = match ? { key, id: match.id } : undefined;
      } else if (previous?.key === key) {
        staged = previous;
      }
      return { ...info, downloaded: staged?.key === key };
    },

    async downloadAppUpdate(info, onProgress, signal) {
      if (info.requiresNativeUpgrade || info.mode !== 'web-ota') return;
      const updater = plugin();
      if (!updater) throw new Error('当前移动壳未安装 CapacitorUpdater 热更新插件');
      if (!info.downloadUrl || !info.sha256) throw new Error('缺少移动端更新包地址或校验值');
      ensureActive(signal);
      const request = ++generation;
      const key = bundleKey(info);
      staged = undefined;
      onProgress?.(15);
      const version = bundleVersion(info);
      const options = { url: info.downloadUrl, version, checksum: info.sha256 };
      const bundle = await nativeCall(() => updater.download(options), signal, 180_000);
      ensureCurrent(request, signal);
      if (!bundle.id || bundle.version !== version || (bundle.status !== undefined && !complete(bundle)) ||
          (bundle.checksum !== undefined && bundle.checksum.toLowerCase() !== info.sha256.toLowerCase())) {
        throw new Error('移动端更新包与清单不符，请重新下载');
      }
      staged = { key, id: bundle.id };
      onProgress?.(100);
    },

    async installAppUpdateAndRestart(info) {
      if (info?.requiresNativeUpgrade) {
        if (info.downloadUrl && typeof window !== 'undefined') window.open(info.downloadUrl, '_blank', 'noopener');
        return;
      }
      const updater = plugin();
      if (!updater || !staged || (info && staged.key !== bundleKey(info))) throw new Error('请先下载当前版本的热更新包');
      const selected = staged;
      try {
        await nativeCall(() => updater.set({ id: selected.id }));
      } catch (error) {
        if (staged === selected) staged = undefined;
        throw error;
      }
    },

    async notifyAppReady() {
      const updater = plugin();
      if (updater) await nativeCall(() => updater.notifyAppReady());
    }
  };
}
