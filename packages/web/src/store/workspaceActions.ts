import type { HostDirectoryListing, HostDiskUsageResult } from '@pi-go/protocol';
import { workspacePathKey } from '../lib/workspacePath';
import type { HostActionContext } from './actionContext';
import { removeWorkspaceDraft } from './composerDrafts';
import type { AppState, HostItem, WorkspaceItem } from './types';

type WorkspaceActions = Pick<AppState,
  'listHostDirectory' | 'createHostDirectory' | 'addWorkspaceToActiveHost' | 'renameWorkspace' | 'removeWorkspace' | 'fetchDiskUsage'
>;

type WorkspaceRecord = Pick<WorkspaceItem, 'id' | 'name' | 'path'>;

function withWorkspaces(host: HostItem, workspaces: WorkspaceItem[]): HostItem {
  return { ...host, workspaces, detail: host.detail.replace(/\d+\s*个工作区/, `${workspaces.length} 个工作区`) };
}

export function createWorkspaceActions({ get, set, transport, captureConnection }: HostActionContext): WorkspaceActions {
  let usageRequest = 0;
  const pending = new Map<string, () => boolean>();

  // Serialize conflicting edits, but allow other directories and a new connection to proceed.
  async function edit<T>(key: string, op: string, action: (current: () => boolean) => Promise<T>): Promise<T | null> {
    const current = captureConnection();
    if (!current()) {
      get().showToast('请先连接宿主机');
      return null;
    }
    if (pending.get(key)?.()) return null;
    pending.set(key, current);
    try {
      return await action(current);
    } catch (error) {
      if (current()) get().showToast(`${op}失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      if (pending.get(key) === current) pending.delete(key);
    }
  }

  return {
    listHostDirectory: async (path, page) => {
      const current = captureConnection();
      if (!current()) return null;
      try {
        const result = await transport.rpc<HostDirectoryListing>({ method: 'directoryPicker.list', params: { ...page, path } });
        return current() ? result : null;
      } catch (error) {
        if (!current()) return null;
        throw error;
      }
    },

    createHostDirectory: (parentPath, name) =>
      edit('mkdir:' + workspacePathKey(parentPath), '新建目录', async current => {
        const result = await transport.rpc<{ path: string; name: string }>({
          method: 'directoryPicker.createDirectory', params: { parentPath, name }
        });
        return current() ? result : null;
      }),

    addWorkspaceToActiveHost: (name, dirPath, opts) => edit('path:' + workspacePathKey(dirPath), '添加工作区', async current => {
      const before = get();
      const { workspace, created } = await transport.rpc<{ workspace: WorkspaceRecord; created?: boolean }>({
        method: 'workspaces.add', params: { path: dirPath, name }
      });
      if (!current()) return null;
      if (!workspace?.id || !workspace.path) throw new Error('宿主机未确认工作区');
      const targetPath = workspacePathKey(workspace.path);
      const item: WorkspaceItem = { ...workspace, branch: 'main', files: [] };
      let existed = false;
      const state = get();
      const hosts = state.hosts.map(host => {
        if (host.id !== before.activeHostId) return host;
        const index = host.workspaces.findIndex(w => w.id === item.id || workspacePathKey(w.path) === targetPath);
        existed = index !== -1;
        return withWorkspaces(host, existed
          ? host.workspaces.map((w, i) => i === index ? { ...w, ...workspace } : w)
          : [...host.workspaces, item]);
      });
      // The list update is authoritative, but the user may have closed the
      // picker and navigated elsewhere while the Host was adding the path.
      const stillSelecting = state.activeSheet === before.activeSheet && state.activeChatId === before.activeChatId &&
        state.blankWsId === before.blankWsId && state.settingsOpen === before.settingsOpen;
      set({
        hosts,
        ...(stillSelecting ? { blankWsId: item.id } : {}),
        ...(stillSelecting && state.activeSheet === 'picker' ? { activeSheet: null } : {}),
        ...(stillSelecting && opts?.openBlankChat ? { activeChatId: null, settingsOpen: false } : {})
      });
      if (created === false || existed) {
        get().showToast(`工作区「${item.name}」已存在${stillSelecting ? '，已选中' : ''}`);
      } else {
        get().showToast(`已添加工作区「${item.name}」`);
      }
      return item;
    }),

    renameWorkspace: async (wsId, name) => {
      const trimmed = name.trim();
      if (!trimmed) {
        get().showToast('工作区名称不能为空');
        return false;
      }
      return await edit('id:' + wsId, '重命名', async current => {
        const { workspace } = await transport.rpc<{ workspace: WorkspaceRecord }>({
          method: 'workspaces.rename', params: { id: wsId, name: trimmed }
        });
        if (!current()) return false;
        if (workspace?.id !== wsId || !workspace.name) throw new Error('宿主机未确认工作区名称');
        set(state => ({
          hosts: state.hosts.map(host => host.id === state.activeHostId
            ? { ...host, workspaces: host.workspaces.map(w => w.id === wsId ? { ...w, name: workspace.name } : w) }
            : host)
        }));
        get().showToast(`已重命名工作区「${workspace.name}」`);
        return true;
      }) ?? false;
    },

    removeWorkspace: async wsId => await edit('id:' + wsId, '移除工作区', async current => {
      const { removed } = await transport.rpc<{ removed: boolean }>({ method: 'workspaces.remove', params: { id: wsId } });
      if (!current()) return false;
      if (typeof removed !== 'boolean') throw new Error('宿主机未确认工作区状态');
      removeWorkspaceDraft(get().activeHostId, wsId);
      set(state => {
        const hosts = state.hosts.map(host => host.id === state.activeHostId
          ? withWorkspaces(host, host.workspaces.filter(w => w.id !== wsId))
          : host);
        const fallback = hosts.find(h => h.id === state.activeHostId)?.workspaces[0]?.id ?? '';
        return {
          hosts,
          ...(state.sidebarWorkspaceId === wsId ? { sidebarWorkspaceId: null } : {}),
          ...(state.blankWsId === wsId ? { blankWsId: fallback } : {})
        };
      });
      get().showToast(removed ? '已从列表移除工作区（磁盘目录与历史对话已保留）' : '该工作区已不在宿主机列表中');
      return true;
    }) ?? false,

    fetchDiskUsage: async () => {
      const current = captureConnection();
      if (!current()) return null;
      const request = ++usageRequest;
      set({ diskUsageLoading: true });
      try {
        const result = await transport.rpc<HostDiskUsageResult>({ method: 'host.diskUsage', params: {} });
        if (!current() || request !== usageRequest) return null;
        set({ diskUsage: result });
        return result;
      } catch (error) {
        if (current() && request === usageRequest) {
          get().showToast(`读取磁盘用量失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return null;
      } finally {
        if (current() && request === usageRequest) set({ diskUsageLoading: false });
      }
    }
  };
}
