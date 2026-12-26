import { clampThinkingLevel, type PiProviderEntry, type ProviderTestResult } from '@pi-go/protocol';
import type { HostActionContext, HostRequest } from './actionContext';
import { initialComposerModel, enabledKeys, formatModelWithThinking, resolveModelEntry } from './modelSelection';
import type { AppState } from './types';

type ProviderActions = Pick<AppState,
  'togglePinModel' | 'setDefaultModel' | 'updateProviderConfig' | 'testProvider' |
  'addCustomProvider' | 'deleteCustomProvider' | 'addCustomModel' | 'updateModelConfig' | 'deleteCustomModel'
>;

type ProviderWrite = Extract<HostRequest, {
  method: 'providers.upsert' | 'providers.delete' | 'models.addCustom' | 'models.update' |
    'models.deleteCustom' | 'models.setEnabled';
}>;

export interface ProviderSnapshot {
  providers: PiProviderEntry[];
  warnings?: string[];
  enabledModels?: string[];
  defaultModel?: string;
  defaultThinkingLevel?: string;
}

export function createProviderActions({ get, set, transport, captureConnection }: HostActionContext): ProviderActions {
  let providerWrite: (() => boolean) | null = null;

  // Each mutation already returns the authoritative catalog. Keep the old view
  // and the editor's draft until that response arrives. Never replay credentials.
  async function saveProviderChange(req: ProviderWrite, success?: string): Promise<boolean> {
    const state = get();
    const hostId = state.activeHostId;
    const current = captureConnection();
    if (!current()) {
      state.showToast('请先连接对应宿主机后再保存');
      return false;
    }
    if (providerWrite?.()) return false;
    providerWrite = current;
    set({ providerSaving: true });
    try {
      const result = await transport.rpc<ProviderSnapshot>(req);
      if (!current()) return false;
      if (!Array.isArray(result?.providers)) throw new Error('未收到模型列表，请重新连接后核对');
      const providers = result.providers;
      set(cur => {
        // Never change the route of a running/existing session as a side effect
        // of deleting a model. Only a new composer adopts the next default.
        const removed = (key: string) => req.method === 'providers.delete'
          ? key.startsWith(req.params.providerId + '/')
          : req.method === 'models.deleteCustom' && key === req.params.providerId + '/' + req.params.modelId;
        const defaultModelKey = result.defaultModel ?? '';
        const activeModelKey = !cur.activeChatId && (!cur.activeModelKey || removed(cur.activeModelKey))
          ? initialComposerModel(providers, defaultModelKey) : cur.activeModelKey;
        const active = resolveModelEntry(providers, activeModelKey);
        const thinking = active ? clampThinkingLevel(active.model.thinkingLevels, cur.activeThinking) : cur.activeThinking;
        const relabel = req.method === 'models.update' && active &&
          active.key === `${req.params.providerId}/${req.params.modelId}` && cur.activeChatId;
        return {
          providers,
          providerWarnings: result.warnings ?? [],
          enabledModelKeys: result.enabledModels ?? enabledKeys(providers),
          defaultModelKey,
          activeModelKey,
          activeThinking: thinking,
          ...(relabel ? {
            hosts: cur.hosts.map(h => h.id !== hostId ? h : {
              ...h,
              chats: h.chats.map(chat => chat.id !== cur.activeChatId ? chat : {
                ...chat, model: formatModelWithThinking(providers, cur.activeModelKey, thinking), thinkingLevel: thinking
              })
            })
          } : {})
        };
      });
      if (success) state.showToast(success);
      return true;
    } catch (err) {
      if (current()) state.showToast(`保存配置失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      if (providerWrite === current) {
        providerWrite = null;
        set({ providerSaving: false });
      }
    }
  }

  return {
    togglePinModel: async (providerId, modelId) => {
      const s = get();
      const prov = s.providers.find(p => p.id === providerId);
      const model = prov?.models.find(m => m.id === modelId);
      if (!model || !prov || prov.authType === 'none') {
        s.showToast('请先为该供应商配置密钥后再勾选模型');
        return false;
      }
      // Retain Pi selectors and extension model IDs absent from the current catalog.
      const enabled = new Set(s.enabledModelKeys);
      const key = `${providerId}/${modelId}`;
      if (model.pinned) enabled.delete(key);
      else enabled.add(key);
      const enabledModels = [...enabled];
      return saveProviderChange({
        method: 'models.setEnabled', params: { enabledModels }
      });
    },

    setDefaultModel: async (defaultModelKey) => {
      const s = get();
      const current = captureConnection();
      const enabledModels = [...new Set([...s.enabledModelKeys, defaultModelKey])];
      const saved = await saveProviderChange({
        method: 'models.setEnabled', params: { enabledModels, defaultModel: defaultModelKey }
      }, '已更新默认模型');
      if (saved && current() && get().activeChatId === s.activeChatId) {
        await get().selectModel(defaultModelKey);
      }
      return saved;
    },

    updateProviderConfig: async (providerId, patch) => {
      const p = get().providers.find(p => p.id === providerId);
      if (!p) return false;
      if (p.custom && patch.baseUrl !== undefined && !patch.baseUrl.trim()) {
        get().showToast('请填写自定义供应商的 Base URL');
        return false;
      }
      return saveProviderChange({
        method: 'providers.upsert',
        params: {
          provider: {
            id: p.id, name: p.name, custom: p.custom, api: p.api,
            baseUrl: patch.baseUrl?.trim() ?? p.baseUrl,
            apiKey: patch.apiKey?.trim() || undefined,
            headers: patch.headers ?? p.headers
          }
        }
      }, '已保存到宿主机 Pi 配置');
    },

    testProvider: async (params) => {
      const current = captureConnection();
      if (!current()) {
        return { ok: false, latencyMs: 0, message: '请先连接宿主机后再测试' };
      }
      try {
        const result = await transport.rpc<ProviderTestResult>({ method: 'providers.test', params });
        if (!current()) return { ok: false, latencyMs: 0, message: '连接已切换，请重新测试' };
        return result;
      } catch (err) {
        const message = current() ? (err instanceof Error ? err.message : String(err)) : '连接已切换，请重新测试';
        return { ok: false, latencyMs: 0, message };
      }
    },

    addCustomProvider: async (prov) => {
      const s = get();
      const rawId = prov.id.trim() || prov.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const id = s.providers.some(p => p.id === rawId) ? `${rawId}-${Date.now().toString().slice(-3)}` : rawId;
      const name = prov.name.trim();
      const saved = await saveProviderChange({
        method: 'providers.upsert',
        params: {
          provider: {
            id, name, custom: true, api: prov.api, baseUrl: prov.baseUrl.trim(),
            apiKey: prov.apiKey?.trim() || undefined, headers: prov.headers
          }
        }
      }, `已添加自定义供应商「${name}」`);
      return saved ? id : null;
    },

    deleteCustomProvider: async (providerId) => {
      const saved = await saveProviderChange({
        method: 'providers.delete', params: { providerId }
      }, '已删除自定义供应商');
      if (saved && get().selectedProviderId === providerId && get().settingsPage === 'provider-detail') {
        set({ selectedProviderId: null, selectedModelId: null, settingsPage: 'models' });
      }
      return saved;
    },

    addCustomModel: async (providerId, model) => {
      const s = get();
      const prov = s.providers.find(p => p.id === providerId);
      if (!prov) return false;
      if (prov.models.some(m => m.id === model.id)) {
        s.showToast(`模型 ${model.id} 已存在于「${prov.name}」列表中`);
        return false;
      }
      return saveProviderChange({
        method: 'models.addCustom',
        params: { providerId, model: { ...model, pinned: prov.authType !== 'none', custom: true } }
      }, `已添加模型 ${model.name}`);
    },

    updateModelConfig: (providerId, modelId, patch) => saveProviderChange({
      method: 'models.update', params: { providerId, modelId, patch }
    }, patch.resetThinkingLevels ? '已恢复 Pi 默认推理等级' : '模型配置已保存'),

    deleteCustomModel: async (providerId, modelId) => {
      const saved = await saveProviderChange({
        method: 'models.deleteCustom', params: { providerId, modelId }
      }, `已移除自定义模型 ${modelId}`);
      const state = get();
      if (saved && state.settingsPage === 'model-detail' && state.selectedProviderId === providerId &&
          state.selectedModelId === modelId) state.setSettingsPage('provider-detail', providerId, null);
      return saved;
    }
  };
}
