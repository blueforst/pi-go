import { describe, expect, it } from 'vitest';
import { resolveAdaptiveLayout } from '../lib/layout';
import { parseMarkdownBlocks, tokenizeCode } from '../lib/markdown';
import { DEFAULT_OVERVIEW_WIDGET_IDS } from '../lib/overviewCatalog';
import { BUILTIN_OVERVIEW_WIDGETS } from '../components/inspector/OverviewCards';
import { resolveOrderedOverviewWidgets } from '../lib/overviewWidgets';
import { PluginRegistry } from '../lib/plugins';

describe('@pi-go/web layout & markdown core', () => {
  it('defaults portrait tablet (820px) to 2 columns and never auto-pops left sidebar on medium screens', () => {
    const tablet = resolveAdaptiveLayout({
      width: 820,
      height: 1180,
      settingsOpen: false,
      leftPref: 'auto',
      rightOpen: true,
      rightExpanded: false,
      leftWidth: 284,
      rightWidth: 0,
      resizingSide: null
    });
    expect(tablet.tier).toBe('tablet');
    expect(tablet.leftMode).toBe('none');
    expect(tablet.rightIsDocked).toBe(true);
    expect(tablet.rightWidth).toBe(320);

    // Medium screen (1050px) opening Settings must keep left collapsed (no border/rail, no surprise popup!)
    const mediumSettings = resolveAdaptiveLayout({
      width: 1050,
      height: 800,
      settingsOpen: true,
      leftPref: 'auto',
      rightOpen: true,
      rightExpanded: false,
      leftWidth: 284,
      rightWidth: 0,
      resizingSide: null
    });
    expect(mediumSettings.leftMode).toBe('none');

    // Wide desktop (1360px) defaults to 3 columns
    const wide = resolveAdaptiveLayout({
      width: 1360,
      height: 860,
      settingsOpen: false,
      leftPref: 'auto',
      rightOpen: true,
      rightExpanded: false,
      leftWidth: 284,
      rightWidth: 0,
      resizingSide: null
    });
    expect(wide.leftMode).toBe('sidebar');
    expect(wide.rightIsDocked).toBe(true);
    expect(wide.effectiveRightOpen).toBe(true);
  });

  it('parses adjacent heading + list + code + mermaid blocks cleanly without leaking raw markdown', () => {
    const blocks = parseMarkdownBlocks(`### 主要改动
- 第一条
- 第二条

\`\`\`ts
const mode = "snapshot";
\`\`\`

\`\`\`mermaid
flowchart LR
  A[Start] --> B[End]
\`\`\``);
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'ul', 'code', 'code']);
    expect(blocks[3]).toMatchObject({ type: 'code', lang: 'mermaid' });

    const toks = tokenizeCode('const mode = "snapshot";', 'ts');
    expect(toks.some((t) => t.kind === 'str' && t.text === '"snapshot"')).toBe(true);
  });

  it('supports custom plugin overview preview widgets, reactive registration, ordering, and dismissal', () => {
    const reg = new PluginRegistry();
    let notifications = 0;
    const unsub = reg.subscribe(() => {
      notifications += 1;
    });

    const unregisterCard = reg.registerOverviewCard(
      {
        id: 'plugin-ctx-preview',
        title: 'Context Meter',
        description: 'Live plugin preview',
        defaultEnabled: true,
        order: 5,
        render: () => 'ctx-card'
      },
      { pluginId: 'magic-ctx', pluginName: 'Magic Context' }
    );
    reg.register({
      id: 'git-extra',
      name: 'Git Extra',
      version: '1.0.0',
      overviewCards: [
        {
          id: 'git-stash-preview',
          title: 'Stash Preview',
          defaultEnabled: false,
          render: () => 'stash-card'
        }
      ]
    });

    expect(notifications).toBe(2);
    expect(reg.getVersion()).toBe(2);

    const pluginCards = reg.getOverviewCards({ commands: [], statusKeys: [] });
    expect(pluginCards.map((c) => c.id)).toEqual(['plugin-ctx-preview', 'git-stash-preview']);
    expect(pluginCards[0]?.pluginName).toBe('Magic Context');

    expect(DEFAULT_OVERVIEW_WIDGET_IDS).toEqual(['session-summary', 'context-window', 'quick-settings', 'changed-files']);
    expect(BUILTIN_OVERVIEW_WIDGETS.filter(card => card.defaultEnabled).map(card => card.id)).toEqual(DEFAULT_OVERVIEW_WIDGET_IDS);
    const allWidgets = [...BUILTIN_OVERVIEW_WIDGETS, ...pluginCards];
    // Auto-surfaces defaultEnabled plugin widget while keeping opt-in presets & plugin widgets in available
    const initial = resolveOrderedOverviewWidgets(allWidgets, DEFAULT_OVERVIEW_WIDGET_IDS, []);
    expect(initial.active.map((w) => w.id)).toEqual([...DEFAULT_OVERVIEW_WIDGET_IDS, 'plugin-ctx-preview']);
    expect(initial.available.some((w) => w.id === 'git-stash-preview')).toBe(true);
    expect(initial.available.some((w) => w.id === 'model-context')).toBe(true);

    // Dismissing the plugin widget keeps it out of active and puts it in available
    const afterDismiss = resolveOrderedOverviewWidgets(
      allWidgets,
      DEFAULT_OVERVIEW_WIDGET_IDS,
      ['plugin-ctx-preview']
    );
    expect(afterDismiss.active.map((w) => w.id)).toEqual(DEFAULT_OVERVIEW_WIDGET_IDS);
    expect(afterDismiss.available.some((w) => w.id === 'plugin-ctx-preview')).toBe(true);

    unregisterCard();
    unsub();
    expect(reg.getOverviewCards({ commands: [], statusKeys: [] }).map((c) => c.id)).toEqual(['git-stash-preview']);
  });

  it('supports replacesTab overrides cleanly so plugins like Magic Context can replace built-in detail tabs', () => {
    const reg = new PluginRegistry();
    const caps = { commands: [], statusKeys: ['magic-context'] };
    expect(reg.getTabOverride('context', caps)).toBeUndefined();

    reg.register({
      id: 'magic-context',
      name: 'Magic Context',
      version: '0.1.0',
      rightPanelTabs: [
        {
          id: 'magic-context-ctx',
          label: '上下文',
          replacesTab: 'context',
          render: () => 'mc-ctx-view'
        }
      ],
      overviewCards: [
        {
          id: 'magic-context-overview',
          title: 'Magic Context',
          defaultEnabled: true,
          render: () => 'mc-overview'
        }
      ]
    });

    const override = reg.getTabOverride('context', caps);
    expect(override?.id).toBe('magic-context-ctx');
    expect(override?.label).toBe('上下文');
    expect(reg.getTabOverride('usage', caps)).toBeUndefined();
    expect(reg.getOverviewCards(caps).some((c) => c.id === 'magic-context-overview')).toBe(true);

    reg.unregister('magic-context');
    expect(reg.getTabOverride('context', caps)).toBeUndefined();
    expect(reg.getOverviewCards(caps)).toHaveLength(0);
  });
});
