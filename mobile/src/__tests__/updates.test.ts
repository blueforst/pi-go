import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRelayManifest } from '@pi-go/protocol';
import { createMobileRelayUpdater, type CapacitorUpdaterPluginLike, type MobileUpdateInfo } from '../updater.js';

const relay = 'https://relay.test/team';
const hash = 'ab'.repeat(32);
const zip = { url: '/updates/mobile/a.zip', size: 12, sha256: hash };
const info: MobileUpdateInfo = {
  available: true, mode: 'web-ota', downloadUrl: relay + zip.url,
  version: '1.2.0', buildId: 'A', sha256: hash, size: 12
};
const entry = { id: 'id-A', status: 'pending', checksum: hash, version: '1.2.0-A' };
const store = 'https://testflight.apple.com/join/example';
const fetchImpl = async () => Response.json(createRelayManifest({
  schemaVersion: 1, target: 'mobile', version: '1.2.0', buildId: 'A', minNativeVersion: '0.4.0',
  publishedAt: '2026-12-23T12:00:00.000Z', artifact: zip, iosStoreUrl: store
}));

function plugin(overrides: Partial<CapacitorUpdaterPluginLike> = {}) {
  return {
    getBuiltinVersion: vi.fn(async () => ({ version: '0.5.0' })),
    list: vi.fn(async () => ({ bundles: [] })),
    download: vi.fn(async () => entry),
    notifyAppReady: vi.fn(async () => {}),
    set: vi.fn(async () => {}),
    ...overrides
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('Mobile OTA lifecycle', () => {
  it('checks native compatibility independently of an already newer OTA and never downloads an iOS store URL', async () => {
    const native = plugin({ getBuiltinVersion: async () => ({ version: '0.3.0' }) });
    const updater = createMobileRelayUpdater({ plugin: native, fetchImpl, mobilePlatform: 'ios', webVersion: '1.1.0' });
    const check = await updater.checkAppUpdate(relay);
    expect(check).toMatchObject({ available: true, mode: 'external', requiresNativeUpgrade: true, downloadUrl: store });
    await updater.downloadAppUpdate(check!);
    expect(native.download).not.toHaveBeenCalled();
    expect(native.list).not.toHaveBeenCalled();
  });

  it('reuses a completed verified bundle after restart and ignores incomplete or stale copies', async () => {
    const native = plugin({ list: async () => ({ bundles: [
      { ...entry, id: 'wrong', checksum: '0'.repeat(64) },
      { ...entry, id: 'unverified', checksum: undefined },
      { ...entry, id: 'gone', status: 'deleted' },
      { ...entry, id: 'failed', status: 'error' },
      { ...entry, id: 'partial', status: 'downloading' },
      { ...entry, id: 'other', version: '1.2.0-B' },
      { ...entry, id: 'verified', checksum: hash.toUpperCase() }
    ] }) });
    const updater = createMobileRelayUpdater({ plugin: native, fetchImpl });
    const check = await updater.checkAppUpdate(relay);
    expect(check).toMatchObject({ ...info, downloaded: true });
    await updater.installAppUpdateAndRestart(check!);
    expect(native.download).not.toHaveBeenCalled();
    expect(native.set).toHaveBeenCalledWith({ id: 'verified' });
  });

  it.each([{ checksum: '1'.repeat(64) }, { status: 'error' }, { status: 'downloading' }, { version: 'old' }, { id: '' }])(
    'does not stage an invalid native reply %j', async mismatch => {
      const native = plugin({ download: async () => ({ ...entry, ...mismatch }) });
      const updater = createMobileRelayUpdater({ plugin: native });
      await expect(updater.downloadAppUpdate(info)).rejects.toThrow('清单不符');
      await expect(updater.installAppUpdateAndRestart(info)).rejects.toThrow('请先下载');
      expect(native.set).not.toHaveBeenCalled();
    }
  );

  it('aborts waiting on an old Relay and binds installation to the current verified download', async () => {
    let finish!: (result: typeof entry) => void;
    const first = new Promise<typeof entry>(resolve => { finish = resolve; });
    const next = { ...info, downloadUrl: 'https://other.test/team' + zip.url, sha256: '1'.repeat(64) };
    const native = plugin({ download: vi.fn().mockReturnValueOnce(first)
      .mockResolvedValueOnce({ ...entry, id: 'id-B', checksum: next.sha256 }) });
    const updater = createMobileRelayUpdater({ plugin: native });
    const controller = new AbortController();
    const progress = vi.fn();
    const cancelled = updater.downloadAppUpdate(info, progress, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toThrow('取消');
    await updater.downloadAppUpdate(next);
    finish(entry);
    expect(native.download).toHaveBeenCalledWith({ url: next.downloadUrl, version: entry.version, checksum: next.sha256 });
    await expect(updater.installAppUpdateAndRestart(info)).rejects.toThrow('请先下载');
    await updater.installAppUpdateAndRestart(next);
    expect(native.set).toHaveBeenCalledTimes(1);
    expect(native.set).toHaveBeenCalledWith({ id: 'id-B' });
    expect(progress).not.toHaveBeenCalledWith(100);
  });

  it('keeps a new download when an older cache lookup completes out of order', async () => {
    let finish!: () => void;
    const native = plugin({ list: () => new Promise(resolve => { finish = () => resolve({ bundles: [] }); }) });
    const updater = createMobileRelayUpdater({ plugin: native, fetchImpl });
    const lookup = updater.checkAppUpdate(relay);
    await vi.waitFor(() => expect(finish).toBeDefined());
    await updater.downloadAppUpdate(info);
    finish();
    await expect(lookup).rejects.toThrow('变更');
    await updater.installAppUpdateAndRestart(info);
    expect(native.set).toHaveBeenCalledWith({ id: 'id-A' });
  });

  it('bounds unresponsive plugin calls, clears timers and permits a successful retry', async () => {
    vi.useFakeTimers();
    const stuck = new Promise<never>(() => {});
    const native = plugin({
      list: vi.fn().mockReturnValueOnce(stuck).mockResolvedValue({ bundles: [] }),
      download: vi.fn().mockReturnValueOnce(stuck).mockResolvedValue(entry),
      set: vi.fn().mockReturnValueOnce(stuck).mockResolvedValue(undefined)
    });
    const updater = createMobileRelayUpdater({ plugin: native, fetchImpl });
    const deadlines = async (result: Promise<unknown>, ms: number) => {
      const rejected = expect(result).rejects.toThrow('超时');
      await vi.advanceTimersByTimeAsync(ms);
      await rejected;
      expect(vi.getTimerCount()).toBe(0);
    };
    await deadlines(updater.checkAppUpdate(relay), 10_000);
    expect(await updater.checkAppUpdate(relay)).toMatchObject({ downloaded: false });
    await deadlines(updater.downloadAppUpdate(info), 180_000);
    await updater.downloadAppUpdate(info);
    await deadlines(updater.installAppUpdateAndRestart(info), 10_000);
    await expect(updater.installAppUpdateAndRestart(info)).rejects.toThrow('请先下载');
    await updater.downloadAppUpdate(info);
    await updater.installAppUpdateAndRestart(info);
    expect(vi.getTimerCount()).toBe(0);
  });
});
