import type { OverviewCardSlot } from './plugins';

// Preferences are read outside the UI too. Keep the defaults independent
// of component and icon imports, with one definition of each built-in card.
export const overviewPresets = {
  sessionSummary: {
    id: 'session-summary',
    title: '会话概览',
    description: '复制会话 ID，查看轮次、步数、耗时和改动',
    category: 'builtin',
    defaultEnabled: true,
    order: 10,
  },
  contextWindow: {
    id: 'context-window',
    title: '上下文',
    description: '窗口占用、Token 用量、缓存命中率与生成速度',
    category: 'builtin',
    defaultEnabled: true,
    order: 15,
  },
  quickSettings: {
    id: 'quick-settings',
    title: '环境与运行设置',
    description: '工作区、模型、主机和消息发送方式',
    category: 'builtin',
    defaultEnabled: true,
    order: 20,
  },
  changedFiles: {
    id: 'changed-files',
    title: '改动文件预览',
    description: '本次会话修改的文件和增删行数',
    category: 'builtin',
    defaultEnabled: true,
    order: 30,
  },
  modelContext: {
    id: 'model-context',
    title: '模型参数与能力',
    description: '窗口上限、最大输出、多模态和推理深度',
    category: 'builtin',
    defaultEnabled: false,
    order: 40,
  },
  recentActivity: {
    id: 'recent-activity',
    title: '最近工具轨迹',
    description: '最近四次工具调用和运行状态',
    category: 'builtin',
    defaultEnabled: false,
    order: 50,
  },
  quickCommands: {
    id: 'quick-commands',
    title: '快捷指令',
    description: '压缩、分叉、查看分支树和新建对话',
    category: 'builtin',
    defaultEnabled: false,
    order: 60,
  }
} as const satisfies Record<string, Omit<OverviewCardSlot, 'render'>>;

export const DEFAULT_OVERVIEW_WIDGET_IDS: string[] = Object.values(overviewPresets)
  .filter(card => card.defaultEnabled)
  .map(card => card.id);
