import { generateIdentityKeyPair } from '@pi-go/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectPlatformBridge } from '../lib/platform';

describe('Device identity persistence', () => {
  const bridge = detectPlatformBridge();
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('never replaces an identity when the store cannot be read or a record is damaged', async () => {
    const setItem = vi.fn();
    const getItem = vi.fn().mockImplementation(() => { throw new Error('sensitive data'); });
    vi.stubGlobal('localStorage', { getItem, setItem });
    await expect(bridge.getOrCreateIdentity()).rejects.toThrow('无法读取设备身份');
    for (const raw of ['', 'null', '{"privateKey":"sensitive data"', '{"id":"only"}']) {
      getItem.mockReturnValue(raw);
      await expect(bridge.getOrCreateIdentity()).rejects.toThrow(/^本地设备身份数据异常，已保留原记录。请恢复站点数据后重试$/);
    }
    expect(setItem).not.toHaveBeenCalled();
    const recovered = generateIdentityKeyPair();
    getItem.mockReturnValue(JSON.stringify(recovered));
    expect(await bridge.getOrCreateIdentity()).toEqual(recovered);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('does not create an unrelated identity on automatic reconnect', async () => {
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    await expect(bridge.getOrCreateIdentity({ existingOnly: true })).rejects.toThrow('本机缺少');
    expect(setItem).not.toHaveBeenCalled();
  });

  it('requires a readable first write even if storage silently ignores setItem', async () => {
    vi.stubGlobal('navigator', {});
    const setItem = vi.fn().mockImplementationOnce(() => { throw new Error('quota'); });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    for (let i = 0; i < 2; i++) await expect(bridge.getOrCreateIdentity()).rejects.toThrow('设备身份保存失败');
    expect(setItem).toHaveBeenCalledTimes(2);
  });

  it('rechecks storage inside the first-use lock and shares the identity between tabs', async () => {
    let raw: string | null = null;
    const setItem = vi.fn((_key, value) => { raw = value; });
    const request = vi.fn(async (_name: string, _opts: unknown, fn: (lock: unknown) => unknown) => {
      await Promise.resolve();
      return fn(raw ? null : {});
    });
    vi.stubGlobal('window', { navigator: { locks: { request } } });
    vi.stubGlobal('localStorage', { getItem: () => raw, setItem });
    const devices = await Promise.all(Array.from({ length: 5 }, () => detectPlatformBridge().getOrCreateIdentity()));
    expect(new Set(devices.map(d => d.id)).size).toBe(1);
    expect(request).toHaveBeenCalledTimes(5);
    expect(setItem).toHaveBeenCalledOnce();
    expect(await bridge.getOrCreateIdentity({ existingOnly: true })).toEqual(devices[0]);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('waits for the other tab to publish its identity even when storage still appears empty', async () => {
    let raw: string | null = null;
    const setItem = vi.fn();
    const request = vi.fn((_name: string, _opts: unknown, fn: (lock: null) => unknown) => fn(null));
    const page = Object.assign(new EventTarget(), { navigator: { locks: { request } } });
    vi.stubGlobal('window', page);
    vi.stubGlobal('localStorage', { getItem: () => raw, setItem });
    const result = bridge.getOrCreateIdentity();
    const identity = generateIdentityKeyPair();
    raw = JSON.stringify(identity);
    page.dispatchEvent(Object.assign(new Event('storage'), { key: 'pigo_device_identity_v1', newValue: raw }));
    expect(await result).toEqual(identity);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('exchanges only election tickets without Web Locks and releases the channel on timeout', async () => {
    vi.useFakeTimers();
    const messages: unknown[] = [];
    const close = vi.fn();
    class Channel {
      close = close;
      onmessage?: (event: { data: unknown }) => void;
      postMessage(value: unknown) {
        messages.push(value);
        if (value === null) this.onmessage?.({ data: '----------------' });
      }
    }
    const setItem = vi.fn();
    vi.stubGlobal('window', Object.assign(new EventTarget(), { navigator: {}, BroadcastChannel: Channel }));
    vi.stubGlobal('BroadcastChannel', Channel);
    vi.stubGlobal('localStorage', { getItem: () => null, setItem });
    const result = expect(bridge.getOrCreateIdentity()).rejects.toThrow('其他窗口');
    await vi.advanceTimersByTimeAsync(4000);
    await result;
    expect(messages).toEqual([null, expect.stringMatching(/^[\w-]{16}$/)]);
    expect(close).toHaveBeenCalledOnce();
    expect(setItem).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
