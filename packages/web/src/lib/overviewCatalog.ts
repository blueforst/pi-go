import type { OverviewCardSlot } from './plugins';

// Preferences are read outside the UI too. Keep the defaults independent
// of component and icon imports, with one definition of each built-in card.
export const overviewPresets = {
  sessionSummary: {
    id: 'session-summary',
    title: '会话概览',
    description: '展示对话轮次、执行步数、会话运行时间与改动文件数',
    category: 'builtin',
    defaultEnabled: true,
    order: 10,
  },
  contextWindow: {
    id: 'context-window',
    title: '上下文',
    description: '展示上下文窗口占用率、Token 消耗、缓存命中率、TPS 与压缩次数',
    category: 'builtin',
    defaultEnabled: true,
    order: 15,
  },
  quickSettings: {
    id: 'quick-settings',
    title: '环境与运行设置',
    description: '工作区目录、当前模型、执行主机与运行中发消息策略',
    category: 'builtin',
    defaultEnabled: true,
    order: 20,
  },
  changedFiles: {
    id: 'changed-files',
    title: '改动文件预览',
    description: '实时展示本次会话修改的文件与增删行摘要',
    category: 'builtin',
    defaultEnabled: true,
    order: 30,
  },
  modelContext: {
    id: 'model-context',
    title: '模型参数与能力',
    description: '显示当前模型的上下文窗口、最大输出、多模态与推理档位',
    category: 'builtin',
    defaultEnabled: false,
    order: 40,
  },
  recentActivity: {
    id: 'recent-activity',
    title: '最近工具轨迹',
    description: '紧凑展示最近执行的读/改/命令步骤与运行状态',
    category: 'builtin',
    defaultEnabled: false,
    order: 50,
  },
  quickCommands: {
    id: 'quick-commands',
    title: '快捷指令',
    description: '一键触发 /compact、/fork、/tree 与新建对话',
    category: 'builtin',
    defaultEnabled: false,
    order: 60,
  }
} as const satisfies Record<string, Omit<OverviewCardSlot, 'render'>>;

export const DEFAULT_OVERVIEW_WIDGET_IDS: string[] = Object.values(overviewPresets)
  .filter(card => card.defaultEnabled)
  .map(card => card.id);
