import type { ReactNode } from 'react';
import type { SlashCommandInfo } from '@pi-go/protocol';
import type { ThemePreset } from './theme';

export interface PluginHostCapabilities {
  commands: SlashCommandInfo[];
  statusKeys: string[];
}

export interface RightPanelTabSlot {
  id: string;
  label: string;
  order?: number;
  visibleWhen?: (caps: PluginHostCapabilities) => boolean;
  render: (ctx: { sessionId: string | null }) => ReactNode;
}

export interface OverviewCardSlot {
  id: string;
  order?: number;
  visibleWhen?: (caps: PluginHostCapabilities) => boolean;
  render: (ctx: { sessionId: string | null }) => ReactNode;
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
 * 7-Slot PluginRegistry skeleton (Architecture Spec §6.2).
 * Built-in tabs and future @pi-go/plugin-magic-context both register via this same interface.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, PiGoFrontendPlugin>();

  register(plugin: PiGoFrontendPlugin): void {
    this.plugins.set(plugin.id, plugin);
  }

  unregister(pluginId: string): void {
    this.plugins.delete(pluginId);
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

  getOverviewCards(caps: PluginHostCapabilities): OverviewCardSlot[] {
    return this.listPlugins()
      .flatMap((p) => p.overviewCards ?? [])
      .filter((c) => !c.visibleWhen || c.visibleWhen(caps))
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  getComposerCommands(): SlashCommandInfo[] {
    return this.listPlugins()
      .flatMap((p) => p.composerActions ?? [])
      .map((a) => a.command)
      .filter((c): c is SlashCommandInfo => Boolean(c));
  }
}

export const pluginRegistry = new PluginRegistry();
