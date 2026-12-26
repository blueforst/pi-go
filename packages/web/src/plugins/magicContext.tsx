import { pluginRegistry, type PiGoFrontendPlugin } from '../lib/plugins';
import { deferredView } from '../components/deferredView';

const MagicContextOverviewCard = deferredView('Magic Context', async () => (await import('./magicContextViews')).MagicContextOverviewCard);
const MagicContextDetailTab = deferredView('Magic Context', async () => (await import('./magicContextViews')).MagicContextDetailTab);

export const MAGIC_CONTEXT_PLUGIN_ID = 'magic-context';
export const MAGIC_CONTEXT_OVERVIEW_ID = 'magic-context-overview';
export const MAGIC_CONTEXT_TAB_ID = 'magic-context-ctx';

export const magicContextPlugin: PiGoFrontendPlugin = {
  id: MAGIC_CONTEXT_PLUGIN_ID,
  name: 'Magic Context',
  version: '0.1.0',
  overviewCards: [
    {
      id: MAGIC_CONTEXT_OVERVIEW_ID,
      title: 'Magic Context',
      description: '上下文压力、历史分区、长期记忆与快捷 /ctx-* 控制',
      category: 'plugin',
      pluginId: MAGIC_CONTEXT_PLUGIN_ID,
      pluginName: 'Magic Context',
      defaultEnabled: true,
      order: 25,
      render: (ctx) => <MagicContextOverviewCard ctx={ctx} />,
      renderPreview: () => (
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-medium">Magic Context 压力与记忆</span>
          <span className="font-mono dsh-text-ter">分区 · 记忆 · /ctx-*</span>
        </div>
      )
    }
  ],
  rightPanelTabs: [
    {
      id: MAGIC_CONTEXT_TAB_ID,
      label: '上下文',
      replacesTab: 'context',
      order: 20,
      render: (ctx) => <MagicContextDetailTab ctx={ctx} />
    }
  ]
};

export function syncMagicContextPlugin(enabled: boolean): void {
  if (enabled) {
    pluginRegistry.register(magicContextPlugin);
  } else {
    pluginRegistry.unregister(MAGIC_CONTEXT_PLUGIN_ID);
  }
}
