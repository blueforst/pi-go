import { bytesToUtf8 } from './encoding.js';

// Relay accepts 1 MiB JSON uploads. Allow room for reformatting on disk.
export const MAX_UPDATE_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_HOST_BUNDLE_BYTES = 64 * 1024 * 1024;

interface DownloadOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  credentials?: 'omit' | 'same-origin';
}

// Check the decoded stream as it arrives. A proxy can compress a response or
// omit Content-Length, and arrayBuffer() would read it all before any check.
async function readBytes(
  response: Response, size: number | undefined, label: string, signal: AbortSignal
): Promise<Uint8Array> {
  if (!response.body) throw new Error(label + '内容为空');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const limit = size ?? MAX_UPDATE_MANIFEST_BYTES;
    const length = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length'));
    if (length > limit) throw new Error(label + '体积超出限制');
    let bytes = new Uint8Array(0);
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new Error('已取消下载');
      if (done) return bytes.subarray(0, offset);
      if (value.byteLength > limit - offset) throw new Error(label + '体积超出限制');
      if (value.byteLength > bytes.byteLength - offset) {
        // Bundles have a known size. Grow small manifests only when needed.
        const capacity = size ?? Math.min(limit, Math.max(4096, offset + value.byteLength, bytes.byteLength * 2));
        const grown = new Uint8Array(capacity);
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function download(
  url: string, { fetchImpl = fetch, signal, credentials }: DownloadOptions, expectedSize?: number
): Promise<Uint8Array | undefined> {
  const manifest = expectedSize === undefined;
  const label = manifest ? '更新清单' : '更新包';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) throw new Error('已取消下载');
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, manifest ? 15_000 : 120_000);
  try {
    const request = { signal: controller.signal, cache: 'no-store' as const, credentials };
    const response = await fetchImpl(url, request);
    if (!response.ok || controller.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      if (manifest && response.status === 404 && !controller.signal.aborted) return undefined;
      throw new Error(`获取${label}失败 (HTTP ${response.status})`);
    }
    return await readBytes(response, expectedSize, label, controller.signal);
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw new Error('获取' + label + '超时，请检查 Relay 连接');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

/** A missing manifest (404) is distinct from an invalid JSON document. */
export async function fetchUpdateManifest(url: string, options: DownloadOptions = {}): Promise<unknown> {
  const bytes = await download(url, options);
  return bytes === undefined ? undefined : JSON.parse(bytesToUtf8(bytes));
}

export async function fetchHostBundle(url: string, size: number, options: DownloadOptions): Promise<Uint8Array> {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_HOST_BUNDLE_BYTES) {
    throw new Error('更新包大小无效或超出限制');
  }
  const bytes = await download(url, options, size);
  if (bytes?.byteLength !== size) throw new Error(`更新包大小不匹配，预期 ${size} 字节，实际 ${bytes?.byteLength ?? 0} 字节`);
  return bytes;
}
