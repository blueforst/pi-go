import { clampThinkingLevel } from '@pi-go/protocol';
import type { HostActionContext } from './actionContext';
import { formatModelWithThinking, resolveModelEntry } from './modelSelection';
import { isPendingChatId, selectActiveHost } from './sessionSelectors';
import type { AppState } from './types';

interface ModelResult {
  ok?: boolean;
  partial?: boolean;
  modelApplied?: boolean;
  thinkingApplied?: boolean;
  model?: string;
  thinkingLevel?: string;
  warning?: string;
}

export function createModelActions({ set, get, transport, captureConnection }: HostActionContext): Pick<AppState, 'selectModel'> {
  const pending = new Map<string, () => boolean>();
  return {
    selectModel: async (modelKey, thinking) => {
      const state = get();
      const entry = resolveModelEntry(state.providers, modelKey);
      if (!entry) return false;
      const levels = entry.model.thinkingLevels;
      const next = clampThinkingLevel(levels?.length ? levels : ['off'], thinking ?? state.activeThinking);
      const { activeHostId: hostId, activeChatId: chatId } = state;

      function apply(key: string, level: string) {
        set(cur => {
          const label = formatModelWithThinking(cur.providers, key, level);
          return {
            ...(cur.activeChatId === chatId ? { activeModelKey: key, activeThinking: level } : {}),
            ...(chatId ? {
              hosts: cur.hosts.map(host => host.id !== hostId ? host : {
                ...host,
                chats: host.chats.map(chat => chat.id !== chatId ? chat : {
                  ...chat, model: label, modelKey: key, thinkingLevel: level
                })
              })
            } : {})
          };
        });
      }

      // Only a new draft can choose its model locally. Existing sessions need
      // confirmation from the worker, including after a reconnect.
      if (!chatId || (isPendingChatId(chatId) && selectActiveHost(state)?.chats.find(c => c.id === chatId)?.createFailed)) {
        apply(entry.key, next);
        return true;
      }
      if (isPendingChatId(chatId)) {
        state.showToast('新对话正在创建中，请稍后再切换模型');
        return false;
      }
      const current = captureConnection();
      if (!current()) {
        state.showToast('请先连接对应宿主机后再切换模型');
        return false;
      }
      if (pending.get(chatId)?.()) {
        state.showToast('正在切换模型，请等待宿主机确认');
        return false;
      }
      pending.set(chatId, current);
      try {
        const slash = entry.key.indexOf('/');
        const result = await transport.rpc<ModelResult>({
          method: 'sessions.setModel',
          params: {
            sessionId: chatId, providerId: entry.key.slice(0, slash), modelId: entry.key.slice(slash + 1), thinkingLevel: next
          }
        });
        if (!current()) return false;
        if (!result?.ok || result.modelApplied === false) throw new Error(result?.warning || '宿主机未确认切换');
        const model = result.model || entry.key;
        const applied = resolveModelEntry(get().providers, model);
        const partial = result.partial || result.thinkingApplied === false;
        const level = result.thinkingLevel ?? (partial ? state.activeThinking : next);
        apply(model, applied ? clampThinkingLevel(applied.model.thinkingLevels, level) : level);
        if (partial) {
          get().showToast(result.warning || '模型已切换，但推理等级设置失败，已保留实际生效配置');
          return false;
        }
        return true;
      } catch (error) {
        if (current()) get().showToast(`切换模型失败：${error instanceof Error ? error.message : String(error)}`);
        return false;
      } finally {
        if (pending.get(chatId) === current) pending.delete(chatId);
      }
    }
  };
}
