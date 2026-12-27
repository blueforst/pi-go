import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeAppUpdateInfo } from '../lib/platform';
import { useAppStore as app, type HostItem } from '../store/useAppStore';

const a = 'https://a.example/team';
const b = 'https://b.example/next';
const host = (id: string, relayUrl: string): HostItem => ({
  id, name: id, relayUrl, status: 'online', shortStatus: '', detail: '', workspaces: [], chats: []
});
const info = (url: string): NativeAppUpdateInfo => ({
  available: true, version: '0.2.0', buildId: url === a ? 'first' : 'second',
  downloadUrl: url + '/setup.exe', mode: 'native'
});
const initial = app.getState();
const get = app.getState;
const silent = { silent: true };

describe('client update sources', () => {
  const check = vi.fn(async (url: string) => info(url));
  const install = vi.fn(async () => {});
  const download = vi.fn(async (_info: NativeAppUpdateInfo, _progress?: (n: number) => void) => {});
  beforeEach(() => {
    vi.stubGlobal('window', {
      location: { hash: '', protocol: 'http:', href: 'http://tauri.localhost/' },
      __PIGO_NATIVE_BRIDGE__: {
        kind: 'desktop-tauri', checkAppUpdate: check, downloadAppUpdate: download,
        installAppUpdateAndRestart: install
      }
    });
    app.setState({ relayUrl: b, hosts: [host('one', a), host('two', b)], activeHostId: 'one',
      showToast: vi.fn(), connectSavedHost: vi.fn().mockResolvedValue(undefined) });
  });
  afterEach(() => {
    app.setState(initial, true);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('restores the first paired Relay before the initial native check', async () => {
    const saved = [{ hostId: 'one', hostName: 'one', hostSignPub: 'pub', relayUrl: a }];
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'pigo_paired_hosts_v1' ? JSON.stringify(saved) : null
    });
    app.setState({ activeHostId: '', hosts: [] });
    await get().bootstrapConnection();
    expect(check.mock.calls.map(([url]) => url)).toEqual([a]);
  });

  it('discards a stale manifest before a download even if the same Relay is selected again', async () => {
    let deliver!: (v: NativeAppUpdateInfo) => void;
    check.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
    const pending = get().checkClientUpdate();
    app.setState({ activeHostId: 'two' });
    app.setState({ activeHostId: 'one' });
    deliver({ ...info(a), buildId: 'obsolete' });
    await pending;
    expect(download.mock.calls.map(([x]) => x.buildId)).not.toContain('obsolete');
    expect(get().showToast).not.toHaveBeenCalled();
    expect(get().clientUpdate.availableBuildId).not.toBe('obsolete');
  });

  it('never installs a previous host’s package, even if the default Relay stays the same', async () => {
    await get().checkClientUpdate(silent);
    expect(get().clientUpdate).toMatchObject({ phase: 'ready', availableBuildId: 'first' });
    app.setState({ activeHostId: 'two' });
    await get().applyClientUpdate();
    expect(install).not.toHaveBeenCalled();
    await get().checkClientUpdate(silent);
    expect(get().clientUpdate).toMatchObject({ phase: 'ready', availableBuildId: 'second' });
    await get().applyClientUpdate();
    expect(install).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ buildId: 'second' }));
  });

  it('keeps a verified update on the same normalized Relay and ignores late progress', async () => {
    let progress!: (n: number) => void;
    download.mockImplementationOnce(async (_, onProgress) => { progress = onProgress!; });
    await get().checkClientUpdate(silent);
    app.setState({ hosts: [host('one', a), host('also', 'wss://a.example/team/ws/host')], activeHostId: 'also' });
    get().setRelayUrl('https://default.example');
    progress(15);
    expect(get().clientUpdate).toMatchObject({ phase: 'ready', progressPct: 100, availableBuildId: 'first' });
    expect(download).toHaveBeenCalledOnce();
  });

  it('ignores late completion from an old native download after another Relay is ready', async () => {
    let finish!: () => void;
    let progress!: (n: number) => void;
    download.mockImplementationOnce(async (_, onProgress) => {
      progress = onProgress!;
      return new Promise(resolve => { finish = resolve; });
    });
    const pending = get().checkClientUpdate();
    await vi.waitFor(() => expect(get().clientUpdate.phase).toBe('downloading'));
    app.setState({ activeHostId: 'two' });
    await get().checkClientUpdate(silent);
    progress(22);
    finish();
    await pending;
    expect(get().showToast).not.toHaveBeenCalled();
    expect(get().clientUpdate).toMatchObject({ phase: 'ready', progressPct: 100, availableBuildId: 'second' });
  });

  it('uses the saved Relay on local direct connections and clears the package when it is removed', async () => {
    app.setState({ hosts: [host('one', 'ws://127.0.0.1:7788/ws/direct')] });
    await get().checkClientUpdate(silent);
    expect(check.mock.calls[0]?.[0]).toBe(b);
    get().setRelayUrl('');
    expect(get().clientUpdate.phase).toBe('idle');
    await get().applyClientUpdate();
    expect(install).not.toHaveBeenCalled();
  });

  it('checks Web updates at the page that will actually reload', async () => {
    vi.stubGlobal('window', { location: { protocol: 'https:', href: 'https://web.example/pi-go/#settings' } });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ version: '0.1.0', buildId: 'dev' }));
    vi.stubGlobal('fetch', fetch);
    await get().checkClientUpdate(silent);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://web.example/pi-go/version.json');
  });
});
