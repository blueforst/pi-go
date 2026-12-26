import type { SettingsPage } from '../../store/types';

interface SettingsRoute {
  title: string;
  parent: SettingsPage | null;
}

export const settingsRoutes: Record<SettingsPage, SettingsRoute> = {
  hub: { title: '设置', parent: null },
  models: { title: '模型与供应商', parent: 'hub' },
  'title-summary': { title: '标题总结模型', parent: 'hub' },
  'pi-settings': { title: 'Pi 配置', parent: 'hub' },
  'provider-detail': { title: '供应商详情', parent: 'models' },
  'model-detail': { title: '模型详情', parent: 'provider-detail' },
  workspaces: { title: '工作区目录', parent: 'hub' },
  appearance: { title: '主题', parent: 'hub' },
  usage: { title: '使用统计', parent: 'hub' },
  data: { title: '数据管理', parent: 'hub' },
  'local-env': { title: '本机 Host 与 Pi 内核', parent: 'hub' },
  hosts: { title: '远程主机', parent: 'hub' },
  relay: { title: '自托管 Relay', parent: 'hub' },
  devices: { title: '已信任设备', parent: 'hub' },
  plugins: { title: '插件', parent: 'hub' },
  'plugin-magic-context': { title: 'Magic Context', parent: 'plugins' },
  about: { title: '关于与更新', parent: 'hub' }
};

export function settingsDepth(page: SettingsPage): number {
  const parent = settingsRoutes[page].parent;
  return parent === null ? 0 : settingsDepth(parent) + 1;
}
