import { arePiRuntimeProfilesEqual, type MagicContextConfigResult, type PiSettingsApplyResult, type PiSettingsState } from '@pi-go/protocol';
import { newSearchBinaries } from '../lib/localSearch';
import type { HostActionContext, HostRequest } from './actionContext';
import type { AppState } from './types';

type SettingsActions = Pick<AppState,
  'setTitleSummaryModel' | 'fetchMagicContextConfig' | 'updateMagicContextConfig' |
  'fetchPiSettings' | 'updateGlobalPiSettings' | 'updateHostPiOverride'
>;

type PiWrite = Extract<HostRequest, { method: 'piSettings.updateGlobal' | 'piSettings.updateHostOverride' }>;

function savedMessage(req: PiWrite, result: PiSettingsApplyResult): string {
  const global = req.method === 'piSettings.updateGlobal';
  const scope = global
    ? '已保存全局默认 Pi 配置' + (result.syncedToRelay ? '并同步至所有宿主机' : '（当前直连模式，仅保存在本机）')
    : req.params.overrideEnabled ? '已应用当前宿主机独立 Pi 配置' : '已恢复跟随所有宿主机默认 Pi 配置';
  const note = result.activeRunningWorkers > 0
    ? `${result.activeRunningWorkers} 个会话将在空闲后下次使用时加载新配置`
    : result.recycledIdleWorkers > 0 ? `已刷新 ${result.recycledIdleWorkers} 个空闲会话` : '';
  return note ? `${scope}（${note}）` : scope;
}

export function createSettingsActions({ set, get, transport, captureConnection }: HostActionContext): SettingsActions {
  let pluginRead = 0;
  let piRead = 0;
  let pluginWrite: (() => boolean) | null = null;
  let piWrite: (() => boolean) | null = null;

  async function savePi(req: PiWrite): Promise<PiSettingsApplyResult | null> {
    const current = captureConnection();
    if (!current()) {
      get().showToast('请先连接对应宿主机后再保存 Pi 配置');
      return null;
    }
    if (piWrite?.()) return null;
    piWrite = current;
    piRead++;
    const baseline = get().piSettings;
    set({ piSettingsSaving: true, piSettingsLoading: false });
    try {
      const result = await transport.rpc<PiSettingsApplyResult>(req);
      if (!current()) return null;
      if (result.state?.hostId !== get().activeHostId) throw new Error('宿主机未确认当前配置');
      // A newer push may already include another client's subsequent edit.
      if (get().piSettings === baseline) set({ piSettings: result.state });
      get().showToast(savedMessage(req, result));
      // Only react to an explicit local save. A relay push, a stale response
      // or a change shadowed by a host override must not start a download.
      const latest = get().piSettings;
      if (baseline?.effective && latest?.effective && result.state.effective && baseline.hostId === result.state.hostId &&
          !(req.method === 'piSettings.updateGlobal' && result.state.overrideEnabled) &&
          Object.values(newSearchBinaries(baseline.effective, result.state.effective)).some(Boolean) &&
          arePiRuntimeProfilesEqual(result.state.effective, latest.effective)) {
        void get().repairDesktopDependencies('search');
      }
      return result;
    } catch (error) {
      if (current()) {
        const scope = req.method === 'piSettings.updateGlobal' ? '全局' : '当前宿主机';
        get().showToast(`保存${scope} Pi 配置失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    } finally {
      if (piWrite === current) {
        piWrite = null;
        if (current()) set({ piSettingsSaving: false });
      }
    }
  }

  return {
    setTitleSummaryModel: async (modelKey) => {
      const s = get();
      const clean = modelKey.trim();
      // Before a Host has been selected this setting only has a local view.
      if (!s.activeHostId && !s.connectedHostId && !transport.isConnected) {
        set({ titleSummaryModel: clean });
        s.showToast('尚未绑定主机，修改仅本次打开有效');
        return true;
      }
      const current = captureConnection();
      if (!current()) {
        s.showToast('请先连接对应宿主机后再保存');
        return false;
      }
      try {
        const res = await transport.rpc<{ titleSummaryModel?: string }>({
          method: 'host.updateSettings', params: { titleSummaryModel: clean }
        });
        if (!current()) return false;
        set({ titleSummaryModel: res.titleSummaryModel ?? clean });
        s.showToast(clean ? '已更新标题总结模型' : '已关闭自动标题总结');
        return true;
      } catch (err) {
        if (current()) s.showToast(`保存标题总结模型失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },

    fetchPiSettings: async opts => {
      const current = captureConnection();
      if (!current() || piWrite?.()) return get().piSettings;
      const request = ++piRead;
      const baseline = get().piSettings;
      if (!opts?.silent) set({ piSettingsLoading: true });
      try {
        const state = await transport.rpc<PiSettingsState>({ method: 'piSettings.get' });
        if (!current()) return null;
        if (request !== piRead || get().piSettings !== baseline) return get().piSettings;
        if (state?.hostId !== get().activeHostId) throw new Error('未收到当前宿主机的配置');
        set({ piSettings: state });
        return state;
      } catch (error) {
        if (!current()) return null;
        if (request === piRead && !opts?.silent) {
          get().showToast(`读取 Pi 配置失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return get().piSettings;
      } finally {
        if (request === piRead && current()) set({ piSettingsLoading: false });
      }
    },

    updateGlobalPiSettings: profile => savePi({ method: 'piSettings.updateGlobal', params: { profile } }),
    updateHostPiOverride: (overrideEnabled, profile) => savePi({
      method: 'piSettings.updateHostOverride',
      params: { overrideEnabled, ...(profile !== undefined ? { profile } : {}) }
    }),

    fetchMagicContextConfig: async () => {
      const current = captureConnection();
      if (!current() || pluginWrite?.()) return get().magicContextConfig;
      const request = ++pluginRead;
      try {
        const cfg = await transport.rpc<MagicContextConfigResult>({ method: 'plugins.magicContext.getConfig' });
        if (!current()) return null;
        if (request !== pluginRead) return get().magicContextConfig;
        set({ magicContextConfig: cfg });
        return cfg;
      } catch {
        return current() ? get().magicContextConfig : null;
      }
    },

    updateMagicContextConfig: async patch => {
      const current = captureConnection();
      if (!current()) {
        get().showToast('请先连接宿主机后再保存插件配置');
        return null;
      }
      if (pluginWrite?.()) return null;
      pluginWrite = current;
      pluginRead++;
      try {
        const cfg = await transport.rpc<MagicContextConfigResult>({
          method: 'plugins.magicContext.updateConfig', params: patch
        });
        if (!current()) return null;
        if (!cfg) throw new Error('宿主机未确认插件配置');
        set({ magicContextConfig: cfg });
        get().showToast('Magic Context 配置已保存');
        return cfg;
      } catch (error) {
        if (current()) get().showToast(`保存配置失败：${error instanceof Error ? error.message : String(error)}`);
        return null;
      } finally {
        if (pluginWrite === current) pluginWrite = null;
      }
    }
  };
}
