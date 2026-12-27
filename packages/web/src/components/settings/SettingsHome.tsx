import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { selectActiveHost } from '../../store/sessionSelectors';
import { ToggleSwitch } from '../ui/ToggleSwitch';
import { useEffect, useMemo, type ReactNode } from 'react';
import {
  ArrowCounterClockwise, CaretRight, ChartBar, CloudArrowUp, Cpu, Database, Desktop,
  DeviceMobile, FolderSimple, Info, LinkSimple, MagicWand, MagnifyingGlass,
  Palette, PuzzlePiece, SidebarSimple, SlidersHorizontal, Sparkle, Stack, TerminalWindow, TextAa,
  type Icon
} from '@phosphor-icons/react';
import { ChoiceButtons } from '../ui/ChoiceButtons';
import { settingsRoutes } from './navigation';
import type { SettingsPage } from '../../store/types';
import { DSH_PRESETS } from '../../lib/theme';
import { platformBridge } from '../../lib/runtime';
import { useAppStore } from '../../store/useAppStore';
import { PiGoLogo } from '../PiGoLogo';
import { usePinnedModels } from './selectors';
import { formatBytes } from '../../lib/format';
import type { DesktopEnvStatus } from '@pi-go/protocol';

function localRuntimeSummary(env: DesktopEnvStatus | null) {
  if (!env) return '安装与更新';
  if (env.piUpdateAvailable && env.piLatestVersion) return `Pi 有新版 v${env.piLatestVersion}`;
  if (env.hostRunning) return `运行中${env.piVersion ? ' · Pi v' + env.piVersion : ''}`;
  if (env.dependenciesReady === false) return env.hostInstalled || env.piPath ? '待补齐本机依赖' : '一键安装';
  return env.hostInstalled && env.piInstalled ? `已安装 · Pi v${env.piVersion || '?'}` : '一键安装 Host 与 Pi';
}

type Setting = {
  title: string;
  icon: Icon;
  keywords: string;
  value?: string;
  onClick?: () => void;
  control?: ReactNode;
  toggle?: boolean;
};

function SettingRow({ item }: { item: Setting }) {
  const { icon: Icon, title, value, toggle, onClick, control } = item;
  const label = (
    <span className="settings-label">
      <Icon size={17} aria-hidden />
      <span>{title}</span>
    </span>
  );
  if (control) return <div className="settings-row">{label}{control}</div>;
  return (
    <button type="button" className="settings-row dsh-row" onClick={onClick} aria-pressed={toggle}>
      {label}
      {toggle !== undefined ? <ToggleSwitch on={toggle} /> : (
        <span className="settings-value">
          <span className="truncate" title={value}>{value}</span>
          <CaretRight size={14} className="dsh-text-ter shrink-0" aria-hidden />
        </span>
      )}
    </button>
  );
}

export function SettingsHome({ hubQuery, clearQuery }: { hubQuery: string; clearQuery: () => void }) {
  const {
    themePref, accentSource, preset, customHue, motionLevel, chatFontSize, foldCompletedSteps,
    steerMode, providers, titleSummaryModel, relayUrl, trustedDevices, enabledPlugins,
    setSettingsPage, setChatFontSize, setMotionLevel, toggleFoldSteps, toggleSteerMode,
    resetLayoutWidths, piSettings, diskUsage, clientUpdate, hostUpdate, desktopEnv,
    connectedHostId, setActiveSheet, fetchDesktopEnvStatus
  } = useAppFields(
    'themePref', 'accentSource', 'preset', 'customHue', 'motionLevel', 'chatFontSize',
    'foldCompletedSteps', 'steerMode', 'providers', 'titleSummaryModel', 'relayUrl',
    'trustedDevices', 'enabledPlugins', 'setSettingsPage', 'setChatFontSize', 'setMotionLevel',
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
  const pinnedModels = usePinnedModels();

  const onlineCount = useAppStore(state => state.hosts.filter(h => h.status === 'online').length);
  const archivedCount = useAppStore(state => selectActiveHost(state)?.chats.filter(c => c.archived).length ?? 0);
  const query = hubQuery.trim().toLowerCase();
  const titleSummaryLabel = useMemo(() => {
    if (!titleSummaryModel) return '未启用';
    const found = providers
      .flatMap((p) => p.models.map((m) => ({ key: `${p.id}/${m.id}`, name: m.shortName || m.name })))
      .find((m) => m.key === titleSummaryModel);
    return found?.name || titleSummaryModel.split('/').slice(1).join('/') || titleSummaryModel;
  }, [providers, titleSummaryModel]);

  const piSettingsLabel = useMemo(() => {
    if (!connectedHostId) return '连接后配置';
    if (!piSettings) return '工具与权限';
    const scopeTag = piSettings.overrideEnabled ? '本机覆盖' : '全局默认';
    if (!piSettings.effective.toolsEnabled) {
      return `纯对话 · ${scopeTag}`;
    }
    return `${piSettings.effective.enabledTools.length} 项工具 · ${scopeTag}`;
  }, [connectedHostId, piSettings]);

  const theme = accentSource === 'custom' ? `自定义 ${customHue}°` : DSH_PRESETS.find(p => p.id === preset)?.name ?? '雾蓝';
  const appearance = { light: '浅色', dark: '深色', system: '跟随系统' }[themePref];
  const update = clientUpdate.phase === 'ready' || clientUpdate.phase === 'native_required'
    ? `发现 v${clientUpdate.availableVersion}`
    : clientUpdate.phase === 'downloading'
      ? `下载中 ${clientUpdate.progressPct ?? 0}%`
      : hostUpdate?.state === 'staged' || hostUpdate?.state === 'waiting_idle'
        ? `宿主机待更新 v${hostUpdate.stagedVersion}`
        : `v${clientUpdate.currentVersion}`;
  const link = (page: SettingsPage, icon: Icon, value: string, keywords: string): Setting => ({
    title: settingsRoutes[page].title, icon, value, keywords,
    onClick: () => page === 'workspaces' && !host ? setActiveSheet('pair') : setSettingsPage(page)
  });

  const sections: { name: string; rows: Setting[] }[] = [
    {
      name: '主机与连接',
      rows: [
        ...(isDesktop ? [link('local-env', Cpu, localRuntimeSummary(desktopEnv), '安装 启动 依赖 Node npm Git Bash 更新')] : []),
        link('hosts', Desktop, `${onlineCount} 台在线`, '宿主机 Host 绑定 切换 配对链接'),
        link('relay', CloudArrowUp, relayUrl.replace(/^https?:\/\//, '') || '未配置', '配对链接 链接直连 测试连接 地址 中继 管理员'),
        link('devices', DeviceMobile, `${trustedDevices.length} 台`, '安全 吊销 同步')
      ]
    },
    {
      name: '模型与对话',
      rows: [
        link('models', Sparkle, `已选 ${pinnedModels.length} 个`, 'AI API Key 密钥 认证 接口'),
        link('pi-settings', TerminalWindow, piSettingsLabel, '工具 权限 自动压缩'),
        link('title-summary', TextAa, titleSummaryLabel, '自动命名 摘要'),
        {
          title: '运行中发消息', icon: SlidersHorizontal, keywords: '策略 排队 插话',
          control: <ChoiceButtons label="运行中发消息" value={steerMode} onChange={toggleSteerMode} options={[
            { id: 'queue', label: '排队', hint: '等当前回答完成后发送' },
            { id: 'steer', label: '插话', hint: '在当前任务中尽快发送' }
          ]} />
        }
      ]
    },
    {
      name: '界面与交互',
      rows: [
        link('appearance', Palette, `${theme} · ${appearance}`, '外观 颜色 配色 浅色 深色 暗色 夜间 跟随系统'),
        {
          title: '对话字号', icon: TextAa, keywords: '字体大小 紧凑 标准 偏大',
          control: <ChoiceButtons label="对话字号" value={chatFontSize} onChange={setChatFontSize} options={[
            { id: 'compact', label: '紧凑' }, { id: 'normal', label: '标准' }, { id: 'large', label: '偏大' }
          ]} />
        },
        {
          title: '动效', icon: MagicWand, keywords: '动画 减弱 标准 灵动',
          control: <ChoiceButtons label="动效" value={motionLevel} onChange={setMotionLevel} options={[
            { id: 'reduced', label: '减弱' }, { id: 'standard', label: '标准' }, { id: 'lively', label: '灵动' }
          ]} />
        },
        { title: '折叠已完成步骤', icon: Stack, keywords: '工具调用 展开', toggle: foldCompletedSteps, onClick: toggleFoldSteps }
      ]
    },
    {
      name: '工作区与数据',
      rows: [
        link('workspaces', FolderSimple, host ? `${host.workspaces.length} 个` : '连接后配置', '目录 路径 文件夹 workspace'),
        link('plugins', PuzzlePiece, enabledPlugins.magicContext ? 'Magic Context 已启用' : '扩展与页签', 'Magic Context 上下文 右侧栏'),
        link('usage', ChartBar, 'Token 与费用', '用量 活动 趋势 花费 统计'),
        link('data', Database, archivedCount > 0 ? `已归档 ${archivedCount} 个` : diskUsage
          ? formatBytes(diskUsage.totalBytes) : '存储与归档', '磁盘 清理 归档 存储')
      ]
    }
  ];

  const matches = (text: string) => !query || text.toLowerCase().includes(query);
  const groups = sections.map(({ name, rows }) => ({
    name, rows: rows.filter(r => matches([name, r.title, r.value, r.keywords].join(' ')))
  })).filter(group => group.rows.length);
  const showAbout = matches(`关于与更新 帮助 版本 ${update}`);
  const showLayout = matches('恢复默认侧栏宽度 自适应布局 重置');
  if (!groups.length && !showAbout && !showLayout) {
    return (
      <div className="text-center py-12 dsh-glass-card rounded-2xl">
        <MagnifyingGlass size={30} className="mx-auto dsh-text-ter" />
        <p className="text-sm mt-3 mb-2" role="status">没有匹配的设置</p>
        <button type="button" className="text-[13px] text-[var(--dsh-accent)] p-2" onClick={clearQuery}>显示全部设置</button>
      </div>
    );
  }
  return (
    <>
      {!query && (
        <div className="settings-host dsh-glass-card flex items-center gap-3 rounded-2xl">
          <div className="relative shrink-0">
            <PiGoLogo size={38} />
            <span className="settings-host-indicator" data-online={host?.status === 'online'} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold truncate">{host?.name || '未连接宿主机'}</div>
            <div className="text-[12.5px] dsh-text-sec truncate mt-0.5">
              {host ? [host.shortStatus || (host.status === 'online' ? '在线' : '未连接'), host.detail].filter(Boolean).join(' · ') : '使用宿主机生成的配对链接'}
            </div>
          </div>
          <button type="button" className={`settings-host-action ${host ? 'dsh-soft-btn' : 'dsh-accent-btn'}`}
            onClick={() => host ? setSettingsPage('hosts') : setActiveSheet('pair')}>
            {host ? <>管理主机<CaretRight size={13} /></> : <><LinkSimple size={16} />连接主机</>}
          </button>
        </div>
      )}
      {groups.length > 0 && (
        <div className="settings-groups">
          {groups.map(group => (
            <section key={group.name} aria-label={group.name} className="settings-group dsh-glass-card rounded-2xl">
              <h2>{group.name}</h2>
              {group.rows.map(item => <SettingRow key={item.title} item={item} />)}
            </section>
          ))}
        </div>
      )}
      {(showAbout || showLayout) && (
        <div className="settings-footer flex items-center justify-between flex-wrap gap-1">
          {showAbout && (
            <button type="button" className="dsh-key-btn" onClick={() => setSettingsPage('about')}>
              <Info size={16} /><span>{settingsRoutes.about.title}</span><span>{update}</span><CaretRight size={12} />
            </button>
          )}
          {showLayout && (
            <button type="button" className="dsh-key-btn" title="将左右侧栏恢复为默认宽度" onClick={resetLayoutWidths}>
              <SidebarSimple size={16} />恢复侧栏宽度<ArrowCounterClockwise size={13} />
            </button>
          )}
        </div>
      )}
    </>
  );
}
