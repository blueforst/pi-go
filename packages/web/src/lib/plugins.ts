import type { ReactNode } from 'react';
import type { SlashCommandInfo } from '@pi-go/protocol';
import type { ThemePreset } from './theme';

export interface PluginHostCapabilities {
  commands: SlashCommandInfo[];
  statusKeys: string[];
}

export interface OverviewWidgetContext {
  sessionId: string | null;
  host: {
    id: string;
    name: string;
    status: 'online' | 'offline' | 'connecting';
    detail: string;
  } | null;
  workspace: {
    id: string;
    name: string;
    path: string;
    branch: string;
  } | null;
  chat: {
    id: string;
    title: string;
    status: 'idle' | 'running';
    model: string;
    turnCount: number;
    stepCount: number;
    runDurationMs: number;
    compactionCount: number;
    partialHistory?: boolean;
    changedFileCount: number;
    /** Up to 40 paths, in first-touch order across the loaded turns. */
    changedFiles: Array<{ name: string; path: string; dir?: string; add: string; del: string }>;
    recentSteps: Array<{ kind: 'read' | 'edit' | 'run' | 'think'; text: string; running?: boolean }>;
    usage: {
      latestInput: number;
      totalInput: number;
      totalOutput: number;
      cacheRead: number;
      totalTokens: number;
      cacheHitRate?: number;
      tps?: number;
    };
  } | null;
  activeModel: {
    key: string;
    providerId: string;
    modelId: string;
    name: string;
    contextWindow?: number;
    maxTokens?: number;
    reasoning?: boolean;
    vision?: boolean;
    video?: boolean;
    thinking: string;
    thinkingLevels?: string[];
  } | null;
  steerMode: 'steer' | 'queue';
  actions: {
    /** Available once the current session has a stable, copyable ID. */
    copySessionId?: () => void;
    openDetailTab: (tabId: string) => void;
    openSettings: (page?: string, providerId?: string | null, modelId?: string | null) => void;
    openSheet: (sheet: 'features' | 'pair' | 'picker') => void;
    toggleSteerMode: () => void;
    sendCommand: (text: string) => void;
  };
}

export interface RightPanelTabRenderContext {
  sessionId: string | null;
  workspaceId?: string | null;
  chatStatus?: 'idle' | 'running';
  turnCount?: number;
  contextWindow?: number;
  onSendCommand?: (text: string) => void;
  onOpenSettings?: (page?: string) => void;
}

export interface RightPanelTabSlot {
  id: string;
  label: string;
  order?: number;
  /** Optional built-in detail tab ID (e.g. 'context') that this plugin tab replaces while active */
  replacesTab?: string;
  visibleWhen?: (caps: PluginHostCapabilities) => boolean;
  render: (ctx: RightPanelTabRenderContext) => ReactNode;
}

export interface OverviewCardSlot {
  id: string;
  title: string;
  description?: string;
  category?: 'builtin' | 'plugin';
  pluginId?: string;
  pluginName?: string;
  defaultEnabled?: boolean;
  order?: number;
  visibleWhen?: (caps: PluginHostCapabilities) => boolean;
  render: (ctx: OverviewWidgetContext) => ReactNode;
  /** Optional compact preview rendered inside the overview widget customizer */
  renderPreview?: (ctx: OverviewWidgetContext) => ReactNode;
}

export interface ToolRendererSlot {
  toolName: string;
  renderSummary?: (input: unknown, output: unknown) => ReactNode;
  renderDetail?: (input: unknown, output: unknown) => ReactNode;
}

export interface ComposerActionSlot {
  id: string;
  command?: SlashCommandInfo;
  run: (args: string) => void | Promise<void>;
}

export interface AllFeaturesEntrySlot {
  id: string;
  title: string;
  subtitle: string;
  onSelect: () => void;
}

export interface MessageDecoratorSlot {
  id: string;
  transformText: (text: string) => string;
}

export interface PiGoFrontendPlugin {
  id: string;
  name: string;
  version: string;
  toolRenderers?: ToolRendererSlot[];
  rightPanelTabs?: RightPanelTabSlot[];
  overviewCards?: OverviewCardSlot[];
  composerActions?: ComposerActionSlot[];
  allFeaturesEntries?: AllFeaturesEntrySlot[];
  messageDecorators?: MessageDecoratorSlot[];
  themes?: ThemePreset[];
}

/**
 * 7-Slot PluginRegistry (Architecture Spec §6.2).
 * Built-in presets and third-party plugins (e.g. @pi-go/plugin-magic-context)
 * can register custom overview preview widgets, right-panel detail tabs, tool renderers, and slash commands.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, PiGoFrontendPlugin>();
  private readonly standaloneOverviewCards = new Map<string, OverviewCardSlot>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  register(plugin: PiGoFrontendPlugin): void {
    this.plugins.set(plugin.id, plugin);
    this.notify();
  }

  unregister(pluginId: string): void {
    if (this.plugins.delete(pluginId)) {
      this.notify();
    }
  }

  /**
   * Shorthand helper allowing plugins to register a single custom overview/preview widget
   * without scaffolding a full PiGoFrontendPlugin manifest.
   */
  registerOverviewCard(
    card: OverviewCardSlot,
    meta?: { pluginId?: string; pluginName?: string }
  ): () => void {
    const normalized: OverviewCardSlot = {
      ...card,
      category: card.category ?? 'plugin',
      pluginId: meta?.pluginId ?? card.pluginId ?? 'external-plugin',
      pluginName: meta?.pluginName ?? card.pluginName ?? '插件扩展'
    };
    this.standaloneOverviewCards.set(normalized.id, normalized);
    this.notify();
    return () => this.unregisterOverviewCard(normalized.id);
  }

  unregisterOverviewCard(cardId: string): void {
    if (this.standaloneOverviewCards.delete(cardId)) {
      this.notify();
    }
  }

  listPlugins(): PiGoFrontendPlugin[] {
    return [...this.plugins.values()];
  }

  getRightPanelTabs(caps: PluginHostCapabilities): RightPanelTabSlot[] {
    return this.listPlugins()
      .flatMap((p) => p.rightPanelTabs ?? [])
      .filter((t) => !t.visibleWhen || t.visibleWhen(caps))
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  getTabOverride(tabId: string, caps: PluginHostCapabilities): RightPanelTabSlot | undefined {
    return this.getRightPanelTabs(caps).find((t) => t.replacesTab === tabId);
  }

  getOverviewCards(caps: PluginHostCapabilities): OverviewCardSlot[] {
    const fromPlugins = this.listPlugins().flatMap((p) =>
      (p.overviewCards ?? []).map((c) => ({
        ...c,
        category: c.category ?? ('plugin' as const),
        pluginId: c.pluginId ?? p.id,
        pluginName: c.pluginName ?? p.name
      }))
    );
    const dedup = new Map<string, OverviewCardSlot>();
    for (const c of [...fromPlugins, ...this.standaloneOverviewCards.values()]) {
      if (!c.visibleWhen || c.visibleWhen(caps)) {
        dedup.set(c.id, c);
      }
    }
    return [...dedup.values()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  getComposerCommands(): SlashCommandInfo[] {
    return this.listPlugins()
      .flatMap((p) => p.composerActions ?? [])
      .map((a) => a.command)
      .filter((c): c is SlashCommandInfo => Boolean(c));
  }
}

export const pluginRegistry = new PluginRegistry();

declare global {
  interface Window {
    __PIGO_PLUGINS__?: PluginRegistry;
  }
}

if (typeof window !== 'undefined') {
  window.__PIGO_PLUGINS__ = pluginRegistry;
}
