import {
  compareSemver, isNewerVersion, resolveRelayUpdateUrl, validateRelayTrustedManifest, verifyUpdateManifest
} from '@pi-go/protocol';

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

type Invoke = typeof import('@tauri-apps/api/core').invoke;
interface Transfer { id: number; offset: number; verified: boolean }
const MAX_CHUNK = 256 * 1024;
const IDLE_MS = 30_000;

export async function checkDesktopUpdate(
  invoke: Invoke, relay: string, version: string, buildId: string,
  { fetchImpl = fetch, trustedPublicKeys }: { fetchImpl?: typeof fetch; trustedPublicKeys?: string[] } = {}
): Promise<DesktopUpdateInfo | null> {
  const target = await invoke<string>('desktop_update_target');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetchImpl(resolveRelayUpdateUrl(relay, '/updates/desktop/manifest.json'), {
      cache: 'no-store', credentials: 'omit', signal: controller.signal
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('获取更新清单失败 (HTTP ' + res.status + ')');
    const raw = await res.json();
    const keys = trustedPublicKeys?.map(key => key.trim()).filter(Boolean);
    const checked = keys?.length
      ? verifyUpdateManifest(raw, keys, 'desktop')
      : validateRelayTrustedManifest(raw, 'desktop');
    if (!checked.ok) throw new Error('桌面端更新清单无效，' + checked.error);
    const { payload } = checked.manifest;
    const entry = payload.platforms?.[target] ?? payload.artifact;
    if (!entry || (entry.minRuntimeVersion && compareSemver(version, entry.minRuntimeVersion) < 0)) return null;
    const candidate = entry.buildId ?? payload.buildId;
    if (!isNewerVersion(payload.version, version, candidate, buildId)) {
      return { available: false, version: payload.version, buildId: candidate, mode: 'native' };
    }
    return {
      available: true, version: payload.version, buildId: candidate, notes: payload.notes,
      mode: 'native', platformKey: target, downloadUrl: resolveRelayUpdateUrl(relay, entry.url),
      sha256: entry.sha256, size: entry.size
    };
  } catch (err) {
    if (controller.signal.aborted) throw new Error('获取更新清单超时，请检查 Relay 连接');
    if (err instanceof TypeError) throw new Error('无法获取更新清单，请检查 Relay 地址、网络和证书');
    if (err instanceof SyntaxError) throw new Error('更新清单格式错误，请检查 Relay 和反向代理配置');
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

// Only transient network failures are retried. Native writes, size mismatches
// and verification errors must never trigger an alternate installation path.
class NetworkError extends Error {
  constructor(message: string, readonly allowNative = false) { super(message); }
}

async function streamPackage(
  invoke: Invoke, url: string, size: number, transfer: Transfer,
  restart: () => Promise<Transfer>, progress: (offset: number) => void, fetchImpl: typeof fetch
): Promise<void> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = setTimeout(abort, 30 * 60_000);
  // Bound time without data, not the duration of a slow but healthy transfer.
  async function network<T>(request: () => Promise<T>, allowNative = false) {
    const timer = setTimeout(abort, IDLE_MS);
    try {
      return await request();
    } catch {
      if (controller.signal.aborted) throw new NetworkError('下载更新包超时，请检查网络和 Relay 状态后重试');
      throw new NetworkError('更新包下载中断，请检查网络后重试', allowNative);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const offset = transfer.offset;
    const response = await network(() => fetchImpl(url, {
      cache: 'no-store', credentials: 'omit', signal: controller.signal,
      headers: offset ? { Range: 'bytes=' + offset + '-' } : {}
    }), !offset);

    if (response.status === 416 && offset) {
      Object.assign(transfer, await restart());
      throw new NetworkError('服务器拒绝续传，正在重新下载');
    }
    if (response.status === 206) {
      const range = 'bytes ' + offset + '-' + (size - 1) + '/' + size;
      if (response.headers.get('content-range') !== range) {
        // A proxy can hide Content-Range. Discard these bytes and request
        // the full file once instead of getting stuck on an unusable offset.
        if (offset && !response.headers.has('content-range')) {
          Object.assign(transfer, await restart());
          throw new NetworkError('无法确认续传位置，请重新下载');
        }
        throw new Error('更新包续传范围与清单不符，请检查 Relay 或反向代理的 Content-Range 响应头');
      }
    } else if (response.status === 200) {
      // Older Relays and some proxies ignore Range and return the entire file.
      if (offset) Object.assign(transfer, await restart());
    } else {
      const message = '更新包请求失败 (HTTP ' + response.status + ')';
      if ([408, 500, 502, 503, 504].includes(response.status)) throw new NetworkError(message);
      throw new Error(message);
    }
    const length = response.headers.get('content-length');
    if (length !== null && !response.headers.has('content-encoding') && Number(length) !== size - transfer.offset) {
      throw new Error('更新包大小与清单不符，请检查 Relay 上的安装包');
    }
    if (!response.body) throw new NetworkError('当前系统无法接收更新包', true);
    const reader = response.body.getReader();
    progress(transfer.offset);
    while (true) {
      const { value, done } = await network(() => reader.read());
      if (done) break;
      if (value.byteLength > size - transfer.offset) throw new Error('更新包超过清单指定的大小');
      for (let i = 0; i < value.byteLength; i += MAX_CHUNK) {
        const chunk = value.subarray(i, i + MAX_CHUNK);
        await invoke('append_app_update', chunk, {
          headers: { 'x-pigo-id': String(transfer.id), 'x-pigo-offset': String(transfer.offset) }
        });
        transfer.offset += chunk.byteLength;
        progress(transfer.offset);
      }
    }
    if (transfer.offset < size) throw new NetworkError('更新包下载不完整，请重试');
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

export async function downloadDesktopUpdate(
  invoke: Invoke, info: Pick<DesktopUpdateInfo, 'version' | 'platformKey' | 'downloadUrl' | 'sha256' | 'size'>,
  progress?: (pct: number) => void, fetchImpl: typeof fetch = fetch
): Promise<void> {
  const { version, downloadUrl: url, size, sha256 } = info;
  if (!url || !sha256 || !size || !Number.isSafeInteger(size) || size < 1) {
    throw new Error('缺少有效的桌面端更新包地址、大小或 SHA-256 校验值');
  }
  const artifact = { version, url, expectedSha256: sha256, expectedSize: size };
  const native = async () => {
    await invoke('download_app_update', artifact);
    progress?.(100);
  };
  if (!info.platformKey?.startsWith('windows-') || typeof ReadableStream === 'undefined') return native();

  // Use WebView2's system proxy, TLS stack and network route for both the
  // manifest and installer. Rust owns the partial file across manual retries.
  const begin = (restart: boolean) => invoke<Transfer>('begin_app_update', { ...artifact, restart });
  const transfer = await begin(false);
  if (transfer.verified) return progress?.(100);
  let last = -1;
  const report = (offset: number) => {
    const pct = Math.min(99, Math.floor(offset * 100 / size));
    if (pct !== last) {
      last = pct;
      progress?.(pct);
    }
  };
  report(transfer.offset);
  for (let attempt = 0; transfer.offset < size; attempt++) {
    try {
      await streamPackage(invoke, url, size, transfer, () => begin(true), report, fetchImpl);
    } catch (err) {
      if (!(err instanceof NetworkError)) throw err;
      // Some separately hosted packages lack CORS headers. Only fall back
      // before receiving any data, never after a partial or invalid response.
      if (err.allowNative && !transfer.offset && attempt >= 1) return native();
      if (attempt >= 2) throw err;
      await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 500));
    }
  }
  await invoke('finish_app_update', { id: transfer.id });
  progress?.(100);
}
