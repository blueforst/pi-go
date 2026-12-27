import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDesktopUpdate, downloadDesktopUpdate } from '../lib/desktopUpdate';
import type { NativeAppUpdateInfo } from '../lib/platform';

const url = 'https://relay.test/pi-go/updates/desktop/setup.exe';
const details: NativeAppUpdateInfo = {
  available: true, version: '0.1.0', buildId: 'new', mode: 'native', platformKey: 'windows-x86_64',
  downloadUrl: url, size: 6, sha256: '0'.repeat(64)
};

function harness(partial = '', failOn = '') {
  let data = Buffer.from(partial);
  let id = 0;
  const completed: string[] = [];
  const commands: string[] = [];
  const sizes: number[] = [];
  const progress: number[] = [];
  const get = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', get);
  const invoke = vi.fn(async (cmd, args, options) => {
    commands.push(cmd);
    if (cmd === failOn) throw new Error('native validation failed');
    switch (cmd) {
      case 'desktop_update_target': return 'windows-x86_64';
      case 'begin_app_update':
        if (args.restart) data = Buffer.alloc(0);
        return { id: ++id, offset: data.length };
      case 'append_app_update':
        expect(options.headers).toEqual({ 'x-pigo-id': String(id), 'x-pigo-offset': String(data.byteLength) });
        expect(args).toBeInstanceOf(Uint8Array);
        sizes.push(args.byteLength);
        data = Buffer.concat([data, args]);
        return;
      case 'finish_app_update':
        expect(args).toEqual({ id });
        completed.push(data.toString());
        return;
      case 'download_app_update': return;
      default: throw new Error('unexpected command ' + cmd);
    }
  }) as typeof import('@tauri-apps/api/core').invoke;
  return {
    get, commands, completed, progress, invoke, sizes,
    download: (info = details) => downloadDesktopUpdate(invoke, info, pct => progress.push(pct))
  };
}

const interrupted = (_url: unknown, opts?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Windows WebView2 updater', () => {
  it('stops mid-stream on a Relay change without retry, fallback or staging', async () => {
    vi.useFakeTimers();
    const app = harness();
    const source = new AbortController();
    const cancel = vi.fn();
    app.get.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('abc')); }, cancel
    })));
    const transfer = downloadDesktopUpdate(app.invoke, details, undefined, app.get, source.signal);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.sizes).toEqual([3]);
    source.abort();
    await expect(transfer).rejects.toThrow('已取消更新下载');
    expect(app.get).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(app.commands).toEqual(['begin_app_update', 'append_app_update']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries an incomplete body from the acknowledged offset and only reports completion after native verification', async () => {
    vi.useFakeTimers();
    const app = harness();
    app.get.mockResolvedValueOnce(new Response('abc'))
      .mockResolvedValueOnce(new Response('def', { status: 206, headers: { 'Content-Range': 'bytes 3-5/6' } }));
    const pending = app.download();
    await vi.advanceTimersByTimeAsync(510);
    await pending;
    expect(app.get).toHaveBeenLastCalledWith(url, expect.objectContaining({
      headers: { Range: 'bytes=3-' }, credentials: 'omit', cache: 'no-store'
    }));
    expect(app.completed).toEqual(['abcdef']);
    expect(app.progress).toEqual([0, 50, 99, 100]);
  });

  it('accepts a full response from an older Relay without duplicating bytes', async () => {
    const app = harness('a');
    app.get.mockResolvedValue(new Response('abcdef'));
    await app.download();
    expect(app.commands).toEqual(['begin_app_update', 'begin_app_update', 'append_app_update', 'finish_app_update']);
    expect(app.completed).toEqual(['abcdef']);
    expect(app.progress).toEqual([16, 0, 99, 100]);
  });

  it.each([206, 416])('restarts from zero when Range cannot be used (%i)', async status => {
    vi.useFakeTimers();
    const app = harness('abc');
    app.get.mockResolvedValueOnce(new Response('ignored', { status })).mockResolvedValueOnce(new Response('abcdef'));
    const pending = app.download();
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(app.get).toHaveBeenLastCalledWith(url, expect.objectContaining({ headers: {} }));
    expect(app.completed).toEqual(['abcdef']);
  });

  it('skips network traffic if the native side has reverified the identical staged package', async () => {
    const app = harness();
    vi.mocked(app.invoke).mockResolvedValueOnce({ id: 1, offset: 6, verified: true });
    await app.download();
    expect(app.commands).toEqual([]);
    expect(app.get).not.toHaveBeenCalled();
    expect(app.progress).toEqual([100]);
  });

  it('bounds the size of each native message and verifies already completed transfers after reload', async () => {
    const app = harness();
    const size = 512 * 1024 + 1;
    app.get.mockResolvedValue(new Response(new Uint8Array(size)));
    await app.download({ ...details, size });
    expect(app.sizes).toEqual([256 * 1024, 256 * 1024, 1]);
    const ready = harness('abcdef');
    await ready.download();
    expect(ready.get).not.toHaveBeenCalled();
    expect(ready.completed).toEqual(['abcdef']);
  });

  it.each([
    ['missing installer', 404, 'missing', {}, 'HTTP 404'],
    ['wrong range', 206, 'def', { 'content-range': 'bytes 2-4/6' }, '范围'],
    ['wrong size', 206, 'def', { 'content-range': 'bytes 3-5/6', 'content-length': '8' }, '大小'],
    ['too many bytes', 206, 'defg', { 'content-range': 'bytes 3-5/6' }, '超过']
  ] as const)('never appends or launches after %s', async (_case, status, body, headers, message) => {
    const app = harness('abc');
    app.get.mockResolvedValue(new Response(body, { status, headers }));
    await expect(app.download()).rejects.toThrow(message);
    expect(app.commands).toEqual(['begin_app_update']);
    expect(app.progress).not.toContain(100);
  });

  it.each(['append_app_update', 'finish_app_update'])('does not retry %s or fall back after a native failure', async failOn => {
    const app = harness('', failOn);
    app.get.mockResolvedValue(new Response('abcdef'));
    await expect(app.download()).rejects.toThrow('native validation failed');
    expect(app.get).toHaveBeenCalledOnce();
    expect(app.commands).not.toContain('download_app_update');
    expect(app.progress).not.toContain(100);
  });

  it('allows a native transfer for an external endpoint without CORS only before writing any bytes', async () => {
    vi.useFakeTimers();
    const app = harness();
    app.get.mockRejectedValue(new TypeError('fetch failed'));
    const pending = app.download();
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(app.commands).toEqual(['begin_app_update', 'download_app_update']);
    const partial = harness('a');
    partial.get.mockRejectedValue(new TypeError('fetch failed'));
    const failed = expect(partial.download()).rejects.toThrow('中断');
    await vi.advanceTimersByTimeAsync(1500);
    await failed;
    expect(partial.commands).toEqual(['begin_app_update']);
  });

  it('stops hung manifests and idle transfers, with a bounded retry budget', async () => {
    vi.useFakeTimers();
    const app = harness();
    app.get.mockImplementation(interrupted);
    const check = expect(checkDesktopUpdate(app.invoke, 'https://relay.test', '0.1.0', 'old')).rejects.toThrow('清单超时');
    await vi.advanceTimersByTimeAsync(15_000);
    await check;
    app.get.mockClear();
    const failed = expect(app.download()).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(100_000);
    await failed;
    expect(app.get).toHaveBeenCalledTimes(3);
    expect(app.commands).toEqual(['desktop_update_target', 'begin_app_update']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
