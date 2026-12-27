import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostUpdateStatus, PiRuntimeInfo } from '@pi-go/protocol';
import type { liveTransport as Transport, useAppStore as Store } from '../store/useAppStore';

let wire: typeof Transport;
let app: typeof Store;
const state = () => app.getState();
const toast = vi.fn();
const status: HostUpdateStatus = {
  currentVersion: '1', currentBuildId: 'build', autoUpdate: false, managedBySupervisor: true,
  trustedPublicKeysCount: 1, activeWorkerCount: 0, state: 'idle'
};
const info: PiRuntimeInfo = { installed: true, managed: true, packageName: 'pi', checkedAt: 'now', currentVersion: '1' };
const updated = { ok: true, currentVersion: '2', output: 'upgraded', packageSpec: 'pkg@2' };

function deferRpc() {
  let reply!: (value: unknown) => void;
  const result = new Promise(resolve => { reply = resolve; });
  const rpc = vi.spyOn(wire, 'rpc').mockImplementation(() => result);
  return { reply, rpc };
}

beforeAll(async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  const module = await import('../store/useAppStore');
  wire = module.liveTransport;
  app = module.useAppStore;
});

describe('Host update and Pi runtime isolation', () => {
  beforeEach(() => {
    toast.mockClear();
    vi.spyOn(wire, 'isConnected', 'get').mockReturnValue(true);
    app.setState({
      activeHostId: 'host-a', connectedHostId: 'host-a', hostPiLoading: false, hostPiUpdating: false, hostPiOutput: '',
      hostPiInfo: null, hostUpdate: status, showToast: toast
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('explains deferred restarts, including for hosts that do not send a reason', async () => {
    const waiting: HostUpdateStatus = { ...status, stagedVersion: '2', state: 'waiting_idle' };
    const waitingReason = '有附件尚未发送';
    vi.spyOn(wire, 'rpc').mockResolvedValueOnce({ ...waiting, waitingReason }).mockResolvedValueOnce(waiting);
    await state().applyHostUpdate();
    expect(state().hostUpdate?.waitingReason).toBe(waitingReason);
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining(waitingReason));
    await state().applyHostUpdate();
    expect(state().hostUpdate?.waitingReason).toBeUndefined();
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('空闲后'));
  });

  it('will not send an install or change settings on another Host during a switch', async () => {
    vi.spyOn(wire, 'targetHostId', 'get').mockReturnValue('host-b');
    const rpc = vi.spyOn(wire, 'rpc').mockRejectedValue(new Error('wrong host'));
    await Promise.all([
      state().fetchHostUpdateStatus(), state().checkHostUpdate(true), state().applyHostUpdate(true),
      state().setHostAutoUpdate(true), state().fetchHostPiInfo(), state().updateHostPi()
    ]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('ignores old status reads after a pushed status or a new connection', async () => {
    const { rpc, reply } = deferRpc();
    const pending = state().fetchHostUpdateStatus();
    const staged = { ...status, state: 'staged' as const, stagedVersion: '2' };
    state().handleLiveHostEvent({ type: 'host_update_status', status: staged });
    reply(status);
    await pending;
    expect(state().hostUpdate).toEqual(staged);
    const more = state().checkHostUpdate();
    app.setState({ activeHostId: 'host-b', connectedHostId: 'host-b', hostUpdate: null });
    await more;
    expect(state().hostUpdate).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('allows the Host download deadline and never labels an available build as up to date', async () => {
    const { rpc, reply } = deferRpc();
    const first = state().checkHostUpdate();
    const duplicate = state().checkHostUpdate();
    reply({ ...status, state: 'available', availableVersion: '2' });
    await Promise.all([first, duplicate]);
    expect(rpc).toHaveBeenCalledOnce();
    expect(rpc.mock.calls[0]?.[1]?.timeoutMs).toBeGreaterThan(135_000);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('v2'));
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('最新版本'));
  });

  it('keeps a newer Pi version check and clears its loading flag only when it finishes', async () => {
    const { rpc, reply } = deferRpc();
    const first = state().fetchHostPiInfo();
    let finish!: (value: unknown) => void;
    rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const next = state().fetchHostPiInfo({ checkLatest: true });
    reply(info);
    await first;
    expect(state().hostPiLoading).toBe(true);
    expect(state().hostPiInfo).toBeNull();
    finish({ ...info, currentVersion: '2' });
    await next;
    expect(state().hostPiInfo?.currentVersion).toBe('2');
    expect(state().hostPiLoading).toBe(false);
  });

  it('only starts one Pi install and never follows it up on another Host', async () => {
    const { reply, rpc } = deferRpc();
    const first = state().updateHostPi();
    const second = state().updateHostPi();
    expect(rpc.mock.calls[0]?.[1]?.timeoutMs).toBeGreaterThan(204_000);
    app.setState({ activeHostId: 'host-b', connectedHostId: 'host-b', hostPiUpdating: false, hostPiOutput: 'B' });
    reply(updated);
    await Promise.all([first, second]);
    expect(rpc).toHaveBeenCalledOnce();
    expect(state().hostPiOutput).toBe('B');
    expect(state().hostPiInfo).toBeNull();
    expect(toast).not.toHaveBeenCalled();
  });

  it('prevents overlapping changes to auto-update and respects a Host-managed policy', async () => {
    const { reply, rpc } = deferRpc();
    const first = state().setHostAutoUpdate(true);
    const second = state().setHostAutoUpdate(true);
    reply({ autoUpdate: false, updateStatus: status });
    await Promise.all([first, second]);
    expect(rpc).toHaveBeenCalledOnce();
    expect(state().hostUpdate?.autoUpdate).toBe(false);
    expect(toast).not.toHaveBeenCalledWith(expect.stringContaining('已开启'));
  });
});
