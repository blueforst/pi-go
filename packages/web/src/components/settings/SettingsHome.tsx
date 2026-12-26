import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { selectActiveHost } from '../../store/sessionSelectors';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import React, { useEffect, useMemo } from 'react';
import {
  CaretRight,
  ChartBar,
  CloudArrowUp,
  Cpu,
  Database,
  Desktop,
  DeviceMobile,
  FolderSimple,
  Info,
  Layout,
  MagnifyingGlass,
  Palette,
  PuzzlePiece,
  SlidersHorizontal,
  Sparkle,
  TerminalWindow,
  TextAa
} from '@phosphor-icons/react';
import { DSH_PRESETS, resolveThemeMode } from '../../lib/theme';
import { platformBridge } from '../../lib/runtime';
import { useAppStore } from '../../store/useAppStore';
import { PiGoLogo } from '../PiGoLogo';
import { usePinnedModels, useSettingsColors } from './selectors';
import { formatBytes } from '../../lib/format';
import type { DesktopEnvStatus } from '@pi-go/protocol';

function localRuntimeSummary(env: DesktopEnvStatus | null) {
  if (!env) return '安装与更新';
  if (env.piUpdateAvailable && env.piLatestVersion) return `Pi 有新版 v${env.piLatestVersion}`;
  if (env.hostRunning) return `Host 运行中${env.piVersion ? ' · Pi v' + env.piVersion : ''}`;
  if (env.dependenciesReady === false) return env.hostInstalled || env.piPath ? '待补齐本机依赖' : '安装时自动补齐依赖';
  return env.hostInstalled && env.piInstalled ? `已安装 · Pi v${env.piVersion || '?'}` : '一键安装 Host 与 Pi';
}

export function SettingsHome({ hubQuery, setHubQuery }: { hubQuery: string; setHubQuery: (value: string) => void }) {
  const {
    themePref, accentSource, preset, customHue, motionLevel, chatFontSize, foldCompletedSteps,
    steerMode, providers, titleSummaryModel, relayUrl, trustedDevices, enabledPlugins,
    setSettingsPage, cycleFontSize, cycleMotion, toggleFoldSteps, toggleSteerMode,
    resetLayoutWidths, piSettings, diskUsage, clientUpdate, hostUpdate, desktopEnv,
    connectedHostId, setActiveSheet, fetchDesktopEnvStatus
  } = useAppFields(
    'themePref', 'accentSource', 'preset', 'customHue', 'motionLevel', 'chatFontSize',
    'foldCompletedSteps', 'steerMode', 'providers', 'titleSummaryModel', 'relayUrl',
    'trustedDevices', 'enabledPlugins', 'setSettingsPage', 'cycleFontSize', 'cycleMotion',
    'toggleFoldSteps', 'toggleSteerMode', 'resetLayoutWidths', 'piSettings', 'diskUsage',
    'clientUpdate', 'hostUpdate', 'desktopEnv', 'connectedHostId', 'setActiveSheet', 'fetchDesktopEnvStatus'
  );
  const isDesktop = platformBridge.kind === 'desktop-tauri';
  useEffect(() => {
    if (isDesktop && !desktopEnv && !useAppStore.getState().desktopEnvLoading) {
      void fetchDesktopEnvStatus({ silent: true });
    }
  }, [isDesktop, desktopEnv, fetchDesktopEnvStatus]);
  const host = useHostInfo();
  const HUE = useSettingsColors();
  const pinnedModels = usePinnedModels();

  const onlineCount = useAppStore(state => state.hosts.filter(h => h.status === 'online').length);
  const archivedCount = useAppStore(state => selectActiveHost(state)?.chats.filter(c => c.archived).length ?? 0);
  const query = hubQuery.trim().toLowerCase();
  const mode = resolveThemeMode(themePref);
  const titleSummaryLabel = useMemo(() => {
    if (!titleSummaryModel) return '未启用';
    const found = providers
      .flatMap((p) => p.models.map((m) => ({ key: `${p.id}/${m.id}`, name: m.shortName || m.name })))
      .find((m) => m.key === titleSummaryModel);
    return found?.name || titleSummaryModel.split('/').slice(1).join('/') || titleSummaryModel;
  }, [providers, titleSummaryModel]);

  const piSettingsLabel = useMemo(() => {
    if (!connectedHostId) return '连接宿主机后配置';
    if (!piSettings) return '开关与工具配置';
    const scopeTag = piSettings.overrideEnabled ? '本机覆盖' : '全局默认';
    if (!piSettings.effective.toolsEnabled) {
      return `纯对话 · ${scopeTag}`;
    }
    return `${piSettings.effective.enabledTools.length} 项工具 · ${scopeTag}`;
  }, [connectedHostId, piSettings]);

  return (
    <>
      <div className="flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
        <MagnifyingGlass size={16} className="dsh-text-ter shrink-0" />
        <input
          type="text"
          value={hubQuery}
          onChange={(e) => setHubQuery(e.target.value)}
          placeholder="搜索设置…"
          className="w-full bg-transparent text-[14px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
        />
        {hubQuery && (
          <button type="button" onClick={() => setHubQuery('')} className="dsh-text-ter text-xs">
            ✕
          </button>
        )}
      </div>

      {/* DSH Go OverviewCard (52px avatar + 14px gap + 44px footer aligned with title) */}
      {!hubQuery && (
        <button
          type="button"
          onClick={() => setSettingsPage('hosts')}
          className="w-full text-left dsh-glass-card rounded-[16px] overflow-hidden pressable"
        >
          <div className="p-3 flex items-center gap-2.5">
            <PiGoLogo size={40} className="shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="text-[16px] font-semibold truncate">{host ? host.name : '未连接宿主机'}</div>
              <div className="text-xs dsh-text-sec truncate mt-0.5">
                {host ? host.detail : '点击连接你的 pi-go-host（8 位配对码）'}
              </div>
            </div>
            <CaretRight size={16} className="dsh-text-ter shrink-0" />
          </div>
          <div className="h-9 px-3 dsh-hair-t flex items-center gap-2.5">
            <div className="w-10 flex justify-center shrink-0">
              <span
                className="w-2.5 h-2.5 rounded-full"
                style={{ background: host?.status === 'online' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)' }}
              />
            </div>
            <div className="text-xs dsh-text-sec truncate">
              {host?.status === 'online' ? '在线' : '未连接'}
            </div>
          </div>
        </button>
      )}

      {[
        {
          label: 'AI',
          hue: HUE.ai,
          rows: [
            { title: '模型与供应商', val: `已勾 ${pinnedModels.length} 个`, icon: <Sparkle size={18} />, onClick: () => setSettingsPage('models') },
            { title: 'Pi 配置', val: piSettingsLabel, icon: <TerminalWindow size={18} />, onClick: () => setSettingsPage('pi-settings') },
            { title: '标题总结模型', val: titleSummaryLabel, icon: <TextAa size={18} />, onClick: () => setSettingsPage('title-summary') },
            { title: '运行中发消息策略', val: steerMode === 'steer' ? '插话' : '排队', icon: <SlidersHorizontal size={18} />, onClick: toggleSteerMode },
            {
              title: '工作区目录',
              val: `${host?.workspaces.length ?? 0} 个`,
              icon: <FolderSimple size={18} />,
              onClick: () => (host ? setSettingsPage('workspaces') : setActiveSheet('pair'))
            }
          ]
        },
        {
          label: '插件与布局',
          hue: HUE.plugins,
          rows: [
            {
              title: '插件',
              val: enabledPlugins.magicContext ? 'Magic Context 已启用' : '管理扩展与页签',
              icon: <PuzzlePiece size={18} />,
              onClick: () => setSettingsPage('plugins')
            },
            { title: '侧栏宽度与自适应布局', val: '恢复默认', icon: <Layout size={18} />, onClick: resetLayoutWidths }
          ]
        },
        {
          label: '外观',
          hue: HUE.appearance,
          rows: [
            { title: '主题', val: `${accentSource === 'custom' ? `自定义 ${customHue}°` : (DSH_PRESETS.find((p) => p.id === preset)?.name ?? '雾蓝')} · ${mode === 'light' ? '浅色' : '深色'}`, icon: <Palette size={18} />, onClick: () => setSettingsPage('appearance') },
            { title: '对话字号', val: { compact: '紧凑', normal: '标准', large: '偏大' }[chatFontSize], icon: <TextAa size={18} />, onClick: cycleFontSize },
            { title: '折叠已完成步骤', toggle: foldCompletedSteps, icon: <Layout size={18} />, onClick: toggleFoldSteps },
            { title: '动效', val: { standard: '标准', lively: '灵动', reduced: '减弱' }[motionLevel], icon: <Sparkle size={18} />, onClick: cycleMotion }
          ]
        },
        {
          label: '连接与安全',
          hue: HUE.hosts,
          rows: [
            ...(isDesktop
              ? [
                  {
                    title: '本机 Host 与 Pi 内核',
                    val: localRuntimeSummary(desktopEnv),
                    icon: <Cpu size={18} />,
                    onClick: () => setSettingsPage('local-env')
                  }
                ]
              : []),
            { title: '远程主机', val: `${onlineCount} 台在线`, icon: <Desktop size={18} />, onClick: () => setSettingsPage('hosts') },
            { title: '自托管 Relay', val: relayUrl.replace(/^https?:\/\//, '') || '未配置', icon: <CloudArrowUp size={18} />, onClick: () => setSettingsPage('relay') },
            { title: '已信任设备', val: `${trustedDevices.length} 台`, icon: <DeviceMobile size={18} />, onClick: () => setSettingsPage('devices') }
          ]
        },
        {
          label: '数据与存储',
          hue: HUE.data,
          rows: [
            {
              title: '使用统计',
              val: '费用、Token 与活动趋势',
              icon: <ChartBar size={18} />,
              onClick: () => setSettingsPage('usage')
            },
            {
              title: '数据管理',
              val:
                archivedCount > 0
                  ? `已归档 ${archivedCount} 个`
                  : diskUsage
                    ? formatBytes(diskUsage.totalBytes)
                    : '磁盘占用与归档',
              icon: <Database size={18} />,
              onClick: () => setSettingsPage('data')
            }
          ]
        },
        {
          label: '帮助',
          hue: HUE.help,
          rows: [
            {
              title: '关于与更新',
              val:
                clientUpdate.phase === 'ready' || clientUpdate.phase === 'native_required'
                  ? `发现 v${clientUpdate.availableVersion}`
                  : clientUpdate.phase === 'downloading'
                    ? `下载中 ${clientUpdate.progressPct ?? 0}%`
                    : hostUpdate?.state === 'staged' || hostUpdate?.state === 'waiting_idle'
                      ? `宿主机待更新 v${hostUpdate.stagedVersion}`
                      : `v${clientUpdate.currentVersion}`,
              icon: <Info size={18} />,
              onClick: () => setSettingsPage('about')
            }
          ]
        }
      ]
        .map((g) => ({
          ...g,
          rows: g.rows.filter(r => !query || r.title.toLowerCase().includes(query) ||
            ('val' in r && r.val?.toLowerCase().includes(query)))
        }))
        .filter((g) => g.rows.length > 0)
        .map((g) => (
          <div key={g.label}>
            <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">{g.label}</div>
            <div className="dsh-glass-card rounded-[14px] overflow-hidden">
              {g.rows.map((r, ri) => (
                <React.Fragment key={r.title}>
                  {ri > 0 && <div className="dsh-settings-divider" />}
                  <button
                    aria-pressed={r.toggle}
                    type="button"
                    onClick={r.onClick}
                    className="w-full px-3 h-10 flex items-center justify-between gap-2 text-left pressable dsh-row"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-7 h-7 rounded-full flex items-center justify-center shrink-0"
                        style={{ background: g.hue.bg, color: g.hue.fg }}
                      >
                        {r.icon}
                      </span>
                      <span className="text-[13.5px] truncate">{r.title}</span>
                    </div>
                    {'toggle' in r && typeof r.toggle === 'boolean' ? (
                      <ToggleSwitch on={r.toggle} />
                    ) : (
                      <div className="flex items-center gap-1 shrink-0 text-[13.5px] dsh-text-sec">
                        <span className="truncate max-w-[140px]">{r.val}</span>
                        <CaretRight size={15} className="dsh-text-ter" />
                      </div>
                    )}
                  </button>
                </React.Fragment>
              ))}
            </div>
          </div>
        ))}
    </>
  );
}
