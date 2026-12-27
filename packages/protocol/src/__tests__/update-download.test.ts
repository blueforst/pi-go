import { afterEach, expect, it, vi } from 'vitest';
import { fetchHostBundle, fetchUpdateManifest, MAX_HOST_BUNDLE_BYTES } from '../update-download.js';

const url = 'https://relay.test/updates/host/manifest.json';
afterEach(() => { vi.useRealTimers(); });

function unfinished(chunk: Uint8Array, status = 200) {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(chunk); },
    cancel
  }), { status });
  return { cancel, fetchImpl: vi.fn(async () => response) };
}

it('limits the decoded bytes even if a proxy omits Content-Length', async () => {
  const manifest = unfinished(new Uint8Array(2 * 1024 * 1024 + 1));
  await expect(fetchUpdateManifest(url, manifest)).rejects.toThrow('超出限制');
  expect(manifest.cancel).toHaveBeenCalledOnce();
  const bundle = unfinished(new Uint8Array(4));
  await expect(fetchHostBundle(url, 3, bundle)).rejects.toThrow('超出限制');
  expect(bundle.cancel).toHaveBeenCalledOnce();
  await expect(fetchHostBundle(url, MAX_HOST_BUNDLE_BYTES + 1, bundle)).rejects.toThrow('超出限制');
  expect(bundle.fetchImpl).toHaveBeenCalledOnce();
});

it('cancels unused error bodies and treats 404 only as an absent manifest', async () => {
  const missing = unfinished(new Uint8Array(10), 404);
  await expect(fetchUpdateManifest(url, missing)).resolves.toBeUndefined();
  expect(missing.cancel).toHaveBeenCalledOnce();
  const error = unfinished(new Uint8Array(10), 404);
  await expect(fetchHostBundle(url, 10, error)).rejects.toThrow('HTTP 404');
  expect(error.cancel).toHaveBeenCalledOnce();
});

it('times out a manifest stalled after its headers and cancels the pending read', async () => {
  vi.useFakeTimers();
  const pending = unfinished(new Uint8Array(8));
  const result = expect(fetchUpdateManifest(url, pending)).rejects.toThrow('清单超时');
  await vi.advanceTimersByTimeAsync(15_000);
  await result;
  expect(pending.cancel).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('handles multi-chunk metadata and checks the exact decoded package length', async () => {
  const data = { notes: '测试更新\n'.repeat(1000) };
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += 301) controller.enqueue(bytes.subarray(i, i + 301));
      controller.close();
    }
  }), { headers: { 'Content-Encoding': 'gzip', 'Content-Length': String(bytes.length + 20) } });
  await expect(fetchUpdateManifest(url, { fetchImpl })).resolves.toEqual(data);
  await expect(fetchHostBundle(url, bytes.length, { fetchImpl })).resolves.toEqual(bytes);
  await expect(fetchHostBundle(url, bytes.length + 1, { fetchImpl })).rejects.toThrow('大小不匹配');
});
