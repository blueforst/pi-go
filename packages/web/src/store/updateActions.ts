import {
  HOST_UPDATE_TIMEOUT_MS, PI_UPDATE_TIMEOUT_MS, PI_INSPECT_TIMEOUT_MS,
  type HostUpdateStatus, type PiRuntimeInfo, type PiUpdateResult
} from '@pi-go/protocol';
import type { HostActionContext, HostRequest } from './actionContext';
import type { AppState } from './types';

type UpdateActions = Pick<AppState, 'fetchHostUpdateStatus' | 'checkHostUpdate' | 'applyHostUpdate' |
  'setHostAutoUpdate' | 'fetchHostPiInfo' | 'updateHostPi'>;
type UpdateOperation = Extract<HostRequest, { method: 'host.checkUpdate' | 'host.applyUpdate' }>;
type Guard = () => boolean;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function updateNotice(status: HostUpdateStatus): string {
  const version = status.stagedVersion || status.availableVersion;
  const target = version ? 'v' + version : '新版本';
  switch (status.state) {
    case 'checking': return '正在检查宿主机更新…';
    case 'available': return `宿主机可更新至 ${target}`;
    case 'downloading': return `正在下载宿主机 ${target}`;
    case 'staged': return `宿主机 ${target} 已下载并通过验证`;
    case 'waiting_idle': return status.waitingReason
      ? `宿主机 ${target} 已就绪，${status.waitingReason}`
      : '宿主机新版本已就绪，将在空闲后自动重启切换';
    case 'restarting': return `宿主机正在切换到 ${target} 并重启…`;
    case 'disabled': return status.lastError || '宿主机未启用自动更新';
    case 'error': return status.lastError || '检查宿主机更新失败';
    case 'idle': return status.lastError || `宿主机已是最新版本 v${status.currentVersion}`;
  }
}

export function createUpdateActions({ get, set, transport, captureConnection }: HostActionContext): UpdateActions {
  let statusRead = 0;
  let piRead = 0;
  let updating: Guard | null = null;
  let autoSaving: Guard | null = null;
  let installing: Guard | null = null;

  function connected(): Guard | null {
    const current = captureConnection();
    if (current()) return current;
    get().showToast('当前未连接到宿主机');
    return null;
  }

  async function runUpdate(request: UpdateOperation) {
    const current = connected();
    if (!current || updating?.()) return null;
    updating = current;
    statusRead++;
    const baseline = get().hostUpdate;
    try {
      const status = await transport.rpc<HostUpdateStatus>(request, { timeoutMs: HOST_UPDATE_TIMEOUT_MS });
      if (!current()) return null;
      if (!status?.state) throw new Error('宿主机未确认更新状态');
      const pushed = get().hostUpdate;
      const latest = pushed && pushed !== baseline ? pushed : status;
      if (latest === status) set({ hostUpdate: status });
      // The live restart notification is already shown by the event handler.
      if (latest === status || latest.state !== 'restarting') get().showToast(updateNotice(latest));
      return latest;
    } catch (error) {
      const action = request.method === 'host.applyUpdate' ? '应用' : '检查';
      if (current()) get().showToast(`${action}宿主机更新失败：${errorMessage(error)}`);
      return null;
    } finally {
      if (updating === current) updating = null;
    }
  }

  return {
    fetchHostUpdateStatus: async () => {
      const current = captureConnection();
      if (!current()) return null;
      if (updating?.() || autoSaving?.()) return get().hostUpdate;
      const request = ++statusRead;
      const baseline = get().hostUpdate;
      try {
        const status = await transport.rpc<HostUpdateStatus>({ method: 'host.updateStatus' });
        if (!current()) return null;
        if (request !== statusRead || get().hostUpdate !== baseline) return get().hostUpdate;
        set({ hostUpdate: status });
        return status;
      } catch {
        return null;
      }
    },

    checkHostUpdate: (applyIfAvailable = false) => runUpdate({ method: 'host.checkUpdate', params: { applyIfAvailable } }),
    applyHostUpdate: (force = false) => runUpdate({ method: 'host.applyUpdate', params: { force } }),

    setHostAutoUpdate: async enabled => {
      const current = connected();
      if (!current || autoSaving?.()) return;
      autoSaving = current;
      statusRead++;
      const baseline = get().hostUpdate;
      try {
        const result = await transport.rpc<{ autoUpdate?: boolean; updateStatus?: HostUpdateStatus }>({
          method: 'host.updateSettings', params: { autoUpdate: enabled }
        });
        if (!current()) return;
        const actual = result.autoUpdate ?? result.updateStatus?.autoUpdate;
        if (typeof actual !== 'boolean') throw new Error('宿主机未确认自动更新状态');
        const latest = get().hostUpdate;
        const status = latest === baseline ? result.updateStatus ?? latest : latest;
        if (status) set({ hostUpdate: { ...status, autoUpdate: actual } });
        get().showToast(actual !== enabled
          ? '自动更新由宿主机或 Relay 策略管理，当前选择未生效'
          : actual ? '已开启宿主机空闲自动更新' : '已关闭宿主机自动更新');
      } catch (error) {
        if (current()) get().showToast(`保存自动更新设置失败：${errorMessage(error)}`);
      } finally {
        if (autoSaving === current) autoSaving = null;
      }
    },

    fetchHostPiInfo: async opts => {
      const current = captureConnection();
      if (!current() || installing?.()) return null;
      const request = ++piRead;
      set({ hostPiLoading: true });
      try {
        const info = await transport.rpc<PiRuntimeInfo>({
          method: 'host.piInfo',
          params: { checkLatest: Boolean(opts?.checkLatest), ...(opts?.packageName ? { packageName: opts.packageName } : {}) }
        }, { timeoutMs: PI_INSPECT_TIMEOUT_MS });
        if (!current() || request !== piRead) return null;
        set({ hostPiInfo: info });
        if (!opts?.silent && opts?.checkLatest) {
          if (info.error) get().showToast(info.error);
          else if (!info.installed) get().showToast('宿主机尚未安装 Pi 内核');
          else if (info.updateAvailable && info.latestVersion) get().showToast(`宿主机 Pi 内核发现新版 v${info.latestVersion}`);
          else if (info.updateAvailable === false) get().showToast('宿主机 Pi 内核已是最新版本');
          else get().showToast('暂时无法确认宿主机 Pi 内核的最新版本');
        }
        return info;
      } catch (error) {
        if (current() && request === piRead && !opts?.silent) get().showToast(`读取宿主机 Pi 版本失败：${errorMessage(error)}`);
        return null;
      } finally {
        if (current() && request === piRead) set({ hostPiLoading: false });
      }
    },

    updateHostPi: async packageSpec => {
      const current = connected();
      if (!current || installing?.()) return null;
      installing = current;
      piRead++;
      set({ hostPiUpdating: true, hostPiLoading: false, hostPiOutput: '' });
      const spec = packageSpec?.trim();
      let result: PiUpdateResult;
      try {
        result = await transport.rpc<PiUpdateResult>({
          method: 'host.updatePi', params: spec ? { packageSpec: spec } : {}
        }, { timeoutMs: PI_UPDATE_TIMEOUT_MS });
        if (!current()) return null;
        set({ hostPiOutput: result.output || result.error || '' });
      } catch (error) {
        if (current()) {
          set({ hostPiOutput: errorMessage(error) });
          get().showToast(`更新宿主机 Pi 内核失败：${errorMessage(error)}`);
        }
        return null;
      } finally {
        if (installing === current) {
          installing = null;
          if (current()) set({ hostPiUpdating: false });
        }
      }
      if (!current()) return null;
      if (result.ok) {
        const version = result.currentVersion ? 'v' + result.currentVersion : '最新版本';
        get().showToast(`宿主机 Pi 内核已更新至 ${version}，新会话将自动生效`);
        await get().fetchHostPiInfo({ checkLatest: true, packageName: spec || undefined, silent: true });
      } else {
        get().showToast(result.error || '更新宿主机 Pi 内核失败');
      }
      return current() ? result : null;
    }
  };
}
