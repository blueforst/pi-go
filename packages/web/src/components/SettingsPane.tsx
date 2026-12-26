import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowCircleDown,
  ArrowCircleUp,
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowLeft,
  Brain,
  CaretRight,
  Check,
  CloudArrowUp,
  Cpu,
  Database,
  Desktop,
  DeviceMobile,
  DownloadSimple,
  FolderSimple,
  HardDrives,
  Info,
  Layout,
  MagnifyingGlass,
  NotePencil,
  Palette,
  PencilSimple,
  Play,
  PuzzlePiece,
  ShieldCheck,
  SlidersHorizontal,
  Sparkle,
  Stop,
  TerminalWindow,
  TextAa,
  Trash,
  WarningCircle,
  X
} from '@phosphor-icons/react';
import {
  compareSemver,
  DEFAULT_PI_PACKAGE,
  DEFAULT_REASONING_THINKING_LEVELS,
  EXTENDED_THINKING_LEVELS,
  normalizeRelayHttpBase,
  type ProviderHeaderEntry,
  type ProviderTestResult,
  type RelayHostUpdateMode,
  type RelayHubSnapshot,
  type RelayRolloutStrategy
} from '@pi-go/protocol';
import { DEFAULT_HOST_LISTEN_PORT } from '../lib/platform';
import { isLocalHostRoute, localHostPort, relayAddress } from '../lib/connectionAddress';
import { DSH_PRESETS, getActiveAccent, resolveThemeMode } from '../lib/theme';
import { platformBridge, THINKING_LABELS, useAppStore } from '../store/useAppStore';
import { PiGoLogo } from './PiGoLogo';
import { MagicContextSettingsSubpage } from './MagicContextSettingsSubpage';
import { PiSettingsSubpage } from './PiSettingsSubpage';
import { shouldConfirmUnsavedBack, type SettingsHeaderSaveState } from './settingsSave';

const ALL_THINKING_LEVELS = EXTENDED_THINKING_LEVELS;

function maskHeaderVal(key: string, val: string): string {
  if (!val) return '';
  if (val.startsWith('$') || val.startsWith('!')) return val;
  if (/auth|key|token|secret|cookie/i.test(key)) {
    return val.length > 10 ? `${val.slice(0, 4)}…${val.slice(-3)}` : '••••••';
  }
  return val;
}

function ToggleSwitch({ on }: { on: boolean }) {
  return (
    <span
      className="dsh-toggle-track w-[42px] h-[25px] rounded-full p-[2.5px] inline-flex items-center shrink-0"
      style={{ background: on ? 'var(--dsh-accent)' : 'var(--dsh-pill-bg)' }}
    >
      <span
        className="dsh-toggle-knob w-5 h-5 rounded-full bg-white shadow-sm"
        style={{ transform: `translateX(${on ? '17px' : '0px'})` }}
      />
    </span>
  );
}

function HeadersEditor({
  rows,
  onChange
}: {
  rows: ProviderHeaderEntry[];
  onChange: (next: ProviderHeaderEntry[]) => void;
}) {
  return (
    <div className="space-y-1.5 pt-0.5">
      <div className="flex items-center justify-between text-[11px]">
        <span className="dsh-text-sec font-medium">自定义请求头（Headers · 支持 $ENV_VAR）</span>
        <button
          type="button"
          onClick={() => onChange([...rows, { key: '', value: '' }])}
          className="font-medium pressable"
          style={{ color: 'var(--dsh-accent)' }}
        >
          ＋ 添加请求头
        </button>
      </div>
      {rows.map((h, idx) => (
        <div key={idx} className="flex items-center gap-1.5">
          <input
            type="text"
            value={h.key}
            onChange={(e) => {
              const next = [...rows];
              next[idx] = { ...h, key: e.target.value };
              onChange(next);
            }}
            placeholder="Header 名称（如 HTTP-Referer）"
            className="w-[42%] rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <input
            type="text"
            value={h.value}
            onChange={(e) => {
              const next = [...rows];
              next[idx] = { ...h, value: e.target.value };
              onChange(next);
            }}
            placeholder="值（支持 $ENV_VAR）"
            className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <button
            type="button"
            onClick={() => onChange(rows.filter((_, i) => i !== idx))}
            className="w-7 h-7 rounded-full flex items-center justify-center text-xs shrink-0 hover:bg-[var(--dsh-pill-bg)] dsh-text-ter"
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function SettingsPane() {
  const {
    settingsPage,
    selectedProviderId,
    selectedModelId,
    themePref,
    accentSource,
    preset,
    customHue,
    motionLevel,
    chatFontSize,
    foldCompletedSteps,
    steerMode,
    hosts,
    activeHostId,
    providers,
    providerWarnings,
    providerSaving,
    defaultModelKey,
    titleSummaryModel,
    relayUrl,
    trustedDevices,
    hostFleetDeviceSync,
    relayFleetSyncEnabled,
    hostFleetSyncSaving,
    setHostFleetDeviceSync,
    enabledPlugins,
    magicContextConfig,
    closeSettings,
    setSettingsPage,
    setThemePref,
    setPreset,
    setCustomHue,
    cycleFontSize,
    cycleMotion,
    toggleFoldSteps,
    toggleSteerMode,
    resetLayoutWidths,
    selectHost,
    connectSavedHost,
    setRelayUrl,
    togglePinModel,
    setDefaultModel,
    setTitleSummaryModel,
    updateProviderConfig,
    testProvider,
    addCustomProvider,
    deleteCustomProvider,
    addCustomModel,
    updateModelConfig,
    deleteCustomModel,
    revokeDevice,
    revokingDevice,
    togglePlugin,
    fetchMagicContextConfig,
    updateMagicContextConfig,
    piSettings,
    piSettingsLoading,
    piSettingsSaving,
    fetchPiSettings,
    updateGlobalPiSettings,
    updateHostPiOverride,
    diskUsage,
    diskUsageLoading,
    fetchDiskUsage,
    clientUpdate,
    hostUpdate,
    checkClientUpdate,
    applyClientUpdate,
    fetchHostUpdateStatus,
    checkHostUpdate,
    applyHostUpdate,
    setHostAutoUpdate,
    desktopEnv,
    desktopEnvLoading,
    desktopHostBusy,
    desktopPiBusy,
    desktopInstallLog,
    hostPiInfo,
    hostPiLoading,
    hostPiUpdating,
    hostPiOutput,
    fetchDesktopEnvStatus,
    installDesktopLocalHost,
    installOrUpdateDesktopPi,
    pairHostWithShortCode,
    startDesktopLocalHost,
    stopDesktopLocalHost,
    fetchHostPiInfo,
    updateHostPi,
    setArchiveChat,
    deleteChat,
    restoreAllArchivedChats,
    deleteAllArchivedChats,
    blankWsId,
    setBlankWsId,
    startNewChatInWorkspace,
    renameWorkspace,
    removeWorkspace,
    connectedHostId,
    setActiveSheet,
    showToast
  } = useAppStore();

  const isDesktop = platformBridge.kind === 'desktop-tauri';
  const [desktopPiSpecDraft, setDesktopPiSpecDraft] = useState(`${DEFAULT_PI_PACKAGE}@latest`);
  const [desktopPiGlobal, setDesktopPiGlobal] = useState(false);
  const [desktopHostSpecDraft, setDesktopHostSpecDraft] = useState('');
  const [desktopHostPortDraft, setDesktopHostPortDraft] = useState('');
  const [desktopHostRelayDraft, setDesktopHostRelayDraft] = useState('');
  const [desktopHostSecretDraft, setDesktopHostSecretDraft] = useState('');
  const [desktopAdvancedOpen, setDesktopAdvancedOpen] = useState(false);
  const [pairingLocal, setPairingLocal] = useState(false);
  const [hostFromRelay, setHostFromRelay] = useState(false);
  const [hostDownloadRelay, setHostDownloadRelay] = useState('');
  const nodeTooOld = Boolean(desktopEnv?.nodeVersion && compareSemver(desktopEnv.nodeVersion, '22.0.0') < 0);
  const warnPiRuntime = Boolean(desktopEnv?.nodeVersion && compareSemver(desktopEnv.nodeVersion, '22.19.0') < 0);

  useEffect(() => {
    if (desktopEnv?.hostRunning || settingsPage !== 'local-env') {
      setDesktopHostSecretDraft('');
      setDesktopHostRelayDraft('');
    }
  }, [desktopEnv?.hostRunning, settingsPage]);

  const connectLocalHost = async () => {
    if (!platformBridge.pairLocalHost || pairingLocal) return;
    setPairingLocal(true);
    try {
      const pair = await platformBridge.pairLocalHost();
      if (!isLocalHostRoute(pair.directUrl) || !pair.hostSignPub) throw new Error('本机 Host 返回的配对信息无效');
      await pairHostWithShortCode({
        relayUrl: pair.directUrl,
        code: pair.code,
        expectedHostSignPub: pair.hostSignPub,
        onPaired: () => setPairingLocal(false),
        onError: (message) => {
          setPairingLocal(false);
          showToast(message);
        }
      });
    } catch (err) {
      setPairingLocal(false);
      showToast(`本机连接失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const [hostPiSpecDraft, setHostPiSpecDraft] = useState(`${DEFAULT_PI_PACKAGE}@latest`);
  const [hostPiAdvancedOpen, setHostPiAdvancedOpen] = useState(false);
  const [confirmArchiveDeleteId, setConfirmArchiveDeleteId] = useState<string | null>(null);
  const [confirmClearArchived, setConfirmClearArchived] = useState(false);
  const [wsQuery, setWsQuery] = useState('');
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  const [renameWsDraft, setRenameWsDraft] = useState('');
  const [confirmRemoveWsId, setConfirmRemoveWsId] = useState<string | null>(null);

  const [hubQuery, setHubQuery] = useState('');
  const [providerQuery, setProviderQuery] = useState('');
  const [modelQuery, setModelQuery] = useState('');

  // Add Custom Provider inline state
  const [addingProvider, setAddingProvider] = useState(false);
  const [newProvName, setNewProvName] = useState('');
  const [newProvId, setNewProvId] = useState('');
  const [newProvApi, setNewProvApi] = useState('openai-completions');
  const [newProvUrl, setNewProvUrl] = useState('');
  const [newProvKey, setNewProvKey] = useState('');
  const [newProvHeaders, setNewProvHeaders] = useState<ProviderHeaderEntry[]>([]);

  // Provider Detail edit auth & add model state
  const [editingAuth, setEditingAuth] = useState(false);
  const [editUrl, setEditUrl] = useState('');
  const [editKey, setEditKey] = useState('');
  const [editHeaders, setEditHeaders] = useState<ProviderHeaderEntry[]>([]);

  const [addingModel, setAddingModel] = useState(false);
  const [showAllModels, setShowAllModels] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelName, setNewModelName] = useState('');
  const [newModelCtx, setNewModelCtx] = useState('200K');
  const [newModelReasoning, setNewModelReasoning] = useState(true);
  const [newModelVision, setNewModelVision] = useState(true);

  // Level 3 Model Detail parameter editor state (empty string = keep default placeholder)
  const [editModelCtx, setEditModelCtx] = useState('');
  const [editModelMaxTokens, setEditModelMaxTokens] = useState('');
  const [editModelVision, setEditModelVision] = useState(false);
  const [editModelVideo, setEditModelVideo] = useState(false);
  const [editModelThinkingLevels, setEditModelThinkingLevels] = useState<string[]>(['off']);

  const [providerTests, setProviderTests] = useState<Record<string, { loading: boolean; result?: ProviderTestResult }>>({});
  const [modelTests, setModelTests] = useState<Record<string, { loading: boolean; result?: ProviderTestResult }>>({});

  // Title summary model config form state
  const [titleSummaryEnabled, setTitleSummaryEnabled] = useState(false);
  const [titleSummaryDraft, setTitleSummaryDraft] = useState('');
  const [titleSummarySaving, setTitleSummarySaving] = useState(false);

  const [relayDraft, setRelayDraft] = useState(relayUrl);
  const [subpageSaveState, setSubpageSaveState] = useState<SettingsHeaderSaveState | null>(null);
  const [unsavedConfirmOpen, setUnsavedConfirmOpen] = useState(false);
  const [confirmSaving, setConfirmSaving] = useState(false);

  useEffect(() => {
    setTitleSummaryEnabled(Boolean(titleSummaryModel));
    setTitleSummaryDraft(titleSummaryModel || '');
  }, [titleSummaryModel, settingsPage]);

  useEffect(() => {
    setRelayDraft(relayUrl);
  }, [relayUrl, settingsPage]);

  useEffect(() => {
    setUnsavedConfirmOpen(false);
    setConfirmSaving(false);
    if (settingsPage !== 'plugin-magic-context' && settingsPage !== 'pi-settings') {
      setSubpageSaveState(null);
    }
  }, [settingsPage]);

  useEffect(() => {
    if (settingsPage === 'data') {
      setConfirmArchiveDeleteId(null);
      setConfirmClearArchived(false);
      if (connectedHostId) void fetchDiskUsage();
    }
  }, [settingsPage, connectedHostId, fetchDiskUsage]);

  useEffect(() => {
    if (settingsPage === 'plugins' || settingsPage === 'plugin-magic-context') {
      void fetchMagicContextConfig();
    }
  }, [settingsPage, fetchMagicContextConfig]);

  const runProviderTest = async (params: {
    providerId: string;
    api?: string;
    baseUrl?: string;
    apiKey?: string;
    headers?: ProviderHeaderEntry[];
  }) => {
    setProviderTests((m) => ({ ...m, [params.providerId]: { loading: true } }));
    const res = await testProvider(params);
    setProviderTests((m) => ({ ...m, [params.providerId]: { loading: false, result: res } }));
  };

  const runModelTest = async (providerId: string, modelId: string) => {
    const key = `${providerId}/${modelId}`;
    setModelTests((m) => ({ ...m, [key]: { loading: true } }));
    const res = await testProvider({
      providerId,
      modelId,
      ...(editingAuth
        ? {
            baseUrl: editUrl || undefined,
            apiKey: editKey || undefined,
            headers: editHeaders.filter((h) => h.key.trim())
          }
        : {})
    });
    setModelTests((m) => ({ ...m, [key]: { loading: false, result: res } }));
  };

  const host = hosts.find((h) => h.id === activeHostId) ?? hosts[0] ?? null;
  const savedLocalPort = localHostPort(host?.relayUrl || '') ??
    localHostPort(hosts.find((h) => isLocalHostRoute(h.relayUrl || ''))?.relayUrl || '') ?? DEFAULT_HOST_LISTEN_PORT;
  const [hostRelayDraft, setHostRelayDraft] = useState('');
  useEffect(() => {
    setHostRelayDraft(host?.relayUrl ?? '');
  }, [host?.id, host?.relayUrl, settingsPage]);

  // Optional lightweight Relay Host Hub admin access (primarily CLI/agent-driven, available here on demand)
  const [hubOpen, setHubOpen] = useState(false);
  const [hubSecret, setHubSecret] = useState('');
  const [hubSnap, setHubSnap] = useState<RelayHubSnapshot | null>(null);
  const [hubBusy, setHubBusy] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);

  const activeRelayHttpBase = useMemo(() => {
    const raw = relayAddress(host?.relayUrl || '') || relayUrl;
    if (raw) return normalizeRelayHttpBase(raw);
    if (platformBridge.kind === 'web' && typeof window !== 'undefined' && window.location?.protocol?.startsWith('http')) {
      return new URL('./', window.location.href).href.replace(/\/+$/, '');
    }
    return '';
  }, [host?.relayUrl, relayUrl]);

  const callRelayHub = async (
    apiPath: string,
    init?: { method?: string; body?: unknown },
    toastMsg?: string
  ): Promise<void> => {
    const base = activeRelayHttpBase;
    const sec = hubSecret.trim();
    if (!base) {
      setHubError('未配置 Relay 地址');
      return;
    }
    if (!sec) {
      setHubError('请输入 RELAY_SECRET');
      return;
    }
    setHubBusy(true);
    setHubError(null);
    try {
      const res = await fetch(`${base}${apiPath}`, {
        method: init?.method ?? 'GET',
        headers: {
          'x-relay-secret': sec,
          ...(init?.body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {})
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        snapshot?: RelayHubSnapshot;
        relayTime?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (data.snapshot) {
        setHubSnap(data.snapshot);
      } else if (data.relayTime) {
        setHubSnap(data as unknown as RelayHubSnapshot);
      }
      if (toastMsg) showToast(toastMsg);
    } catch (err) {
      setHubError(err instanceof Error ? err.message : String(err));
    } finally {
      setHubBusy(false);
    }
  };

  const mode = resolveThemeMode(themePref);
  const isDark = mode === 'dark';
  const activeAccent = getActiveAccent(mode, accentSource, preset, customHue);
  const activeProv = providers.find((p) => p.id === selectedProviderId) ?? null;
  const activeModel = activeProv?.models.find((m) => m.id === selectedModelId) ?? null;

  const pinnedModels = useMemo(
    () =>
      providers.flatMap((p) =>
        p.authType === 'none'
          ? []
          : p.models.filter((m) => m.pinned).map((m) => ({ key: `${p.id}/${m.id}`, short: m.shortName || m.name, name: m.name }))
      ),
    [providers]
  );

  const selectableProviderModels = useMemo(() => {
    const configured = providers.filter((p) => p.authType !== 'none');
    const items: Array<{ key: string; label: string; providerName: string }> = [];
    for (const p of configured) {
      for (const m of p.models) {
        if (!m.pinned) continue;
        items.push({
          key: `${p.id}/${m.id}`,
          label: `${p.name} · ${m.name} (${p.id}/${m.id})`,
          providerName: p.name
        });
      }
    }
    return items;
  }, [providers]);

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

  const PAGE_TITLES: Record<string, string> = {
    hub: '设置',
    models: '模型与供应商',
    'title-summary': '标题总结模型',
    'pi-settings': 'Pi 配置',
    'provider-detail': activeProv?.name || '供应商详情',
    'model-detail': activeModel?.name || '模型详情',
    workspaces: '工作区目录',
    appearance: '主题',
    data: '数据管理',
    'local-env': '本机 Host 与 Pi 内核',
    hosts: '远程主机',
    relay: '自托管 Relay',
    devices: '已信任设备',
    plugins: '插件',
    'plugin-magic-context': 'Magic Context',
    about: '关于与更新'
  };

  useEffect(() => {
    if (settingsPage === 'local-env' && isDesktop) {
      void fetchDesktopEnvStatus({ checkLatest: true, silent: true });
    }
    if (settingsPage === 'pi-settings' && connectedHostId) {
      void fetchPiSettings({ silent: Boolean(piSettings) });
    }
    if (settingsPage === 'about' && connectedHostId) {
      void fetchHostUpdateStatus();
      void fetchHostPiInfo({ checkLatest: true, silent: true });
    }
  }, [settingsPage, isDesktop, connectedHostId, fetchDesktopEnvStatus, fetchPiSettings, fetchHostUpdateStatus, fetchHostPiInfo]);

  const archivedChats = useMemo(() => (host?.chats ?? []).filter((c) => c.archived), [host?.chats]);

  const fmtBytes = (bytes?: number) => {
    if (!bytes || bytes <= 0) return '0 B';
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
  };

  const fmtCtx = (n?: number) => {
    if (!n) return '';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
    if (n >= 1000) return `${Math.round(n / 1000)}K`;
    return String(n);
  };

  const parseTokenInput = (raw: string): number | undefined => {
    const s = raw.trim().toUpperCase();
    if (!s) return undefined;
    const match = s.match(/^(\d+(?:\.\d+)?)\s*([KM])?$/);
    if (!match) return undefined;
    const num = parseFloat(match[1]!);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    if (match[2] === 'M') return Math.round(num * 1_000_000);
    if (match[2] === 'K') return Math.round(num * 1000);
    return Math.round(num);
  };

  const savedTitleEnabled = Boolean(titleSummaryModel);
  const titleSummaryDirty =
    settingsPage === 'title-summary' &&
    (titleSummaryEnabled !== savedTitleEnabled ||
      (titleSummaryEnabled && titleSummaryDraft.trim() !== (titleSummaryModel || '')));

  const handleSaveTitleSummary = useCallback(async (): Promise<boolean> => {
    if (titleSummaryEnabled && !titleSummaryDraft.trim().includes('/')) {
      showToast('请选择模型或填写 provider/model-id 格式');
      return false;
    }
    setTitleSummarySaving(true);
    try {
      return await setTitleSummaryModel(titleSummaryEnabled ? titleSummaryDraft.trim() : '');
    } finally {
      setTitleSummarySaving(false);
    }
  }, [titleSummaryEnabled, titleSummaryDraft, showToast, setTitleSummaryModel]);

  const handleRevertTitleSummary = useCallback(() => {
    setTitleSummaryEnabled(Boolean(titleSummaryModel));
    setTitleSummaryDraft(titleSummaryModel || '');
  }, [titleSummaryModel]);

  const currentModelLevels = useMemo(() => {
    if (!activeModel) return ['off'];
    return activeModel.thinkingLevels && activeModel.thinkingLevels.length > 0
      ? activeModel.thinkingLevels
      : activeModel.reasoning
        ? [...DEFAULT_REASONING_THINKING_LEVELS]
        : ['off'];
  }, [activeModel]);

  const modelDetailDirty = useMemo(() => {
    if (settingsPage !== 'model-detail' || !activeModel) return false;
    const ctxTrimmed = editModelCtx.trim();
    const parsedCtx = ctxTrimmed ? parseTokenInput(ctxTrimmed) : undefined;
    const ctxChanged = ctxTrimmed.length > 0 && (parsedCtx === undefined || parsedCtx !== activeModel.contextWindow);
    const maxTrimmed = editModelMaxTokens.trim();
    const parsedMax = maxTrimmed ? parseTokenInput(maxTrimmed) : undefined;
    const maxChanged = maxTrimmed.length > 0 && (parsedMax === undefined || parsedMax !== activeModel.maxTokens);
    const visionChanged = editModelVision !== Boolean(activeModel.vision);
    const videoChanged = editModelVideo !== Boolean(activeModel.video);
    const levelsChanged = editModelThinkingLevels.join(',') !== currentModelLevels.join(',');
    return ctxChanged || maxChanged || visionChanged || videoChanged || levelsChanged;
  }, [
    settingsPage,
    activeModel,
    editModelCtx,
    editModelMaxTokens,
    editModelVision,
    editModelVideo,
    editModelThinkingLevels,
    currentModelLevels
  ]);

  const handleSaveModelDetail = useCallback(async (): Promise<boolean> => {
    if (!activeProv || !activeModel) return false;
    const levelsChanged = editModelThinkingLevels.join(',') !== currentModelLevels.join(',');
    const matchesPiDefault =
      Boolean(activeModel.defaultThinkingLevels) &&
      editModelThinkingLevels.join(',') === activeModel.defaultThinkingLevels!.join(',');

    const patch: {
      contextWindow?: number;
      maxTokens?: number;
      reasoning?: boolean;
      thinkingLevels?: string[];
      resetThinkingLevels?: boolean;
      vision?: boolean;
      video?: boolean;
    } = {
      vision: editModelVision,
      video: editModelVideo,
      ...(levelsChanged
        ? matchesPiDefault
          ? { resetThinkingLevels: true }
          : {
              reasoning: editModelThinkingLevels.some((l) => l !== 'off'),
              thinkingLevels: editModelThinkingLevels
            }
        : {})
    };

    if (editModelCtx.trim()) {
      const parsedCtx = parseTokenInput(editModelCtx);
      if (!parsedCtx) {
        showToast('上下文窗口格式无效，请填写如 128K、200K、1M 或正整数');
        return false;
      }
      patch.contextWindow = parsedCtx;
    }

    if (editModelMaxTokens.trim()) {
      const parsedMax = parseTokenInput(editModelMaxTokens);
      if (!parsedMax) {
        showToast('最大输出 Token 格式无效，请填写如 8K、16K、64K 或正整数');
        return false;
      }
      patch.maxTokens = parsedMax;
    }

    if (!await updateModelConfig(activeProv.id, activeModel.id, patch)) return false;
    setEditModelCtx('');
    setEditModelMaxTokens('');
    return true;
  }, [
    activeProv,
    activeModel,
    editModelThinkingLevels,
    currentModelLevels,
    editModelVision,
    editModelVideo,
    editModelCtx,
    editModelMaxTokens,
    showToast,
    updateModelConfig
  ]);

  const handleRevertModelDetail = useCallback(() => {
    if (!activeModel) return;
    setEditModelCtx('');
    setEditModelMaxTokens('');
    setEditModelVision(Boolean(activeModel.vision));
    setEditModelVideo(Boolean(activeModel.video));
    setEditModelThinkingLevels([...currentModelLevels]);
  }, [activeModel, currentModelLevels]);

  const providerAuthDirty = useMemo(() => {
    if (settingsPage !== 'provider-detail' || !activeProv || !editingAuth) return false;
    if (editUrl.trim() !== (activeProv.baseUrl || '').trim()) return true;
    if (editKey.trim().length > 0) return true;
    const normDraft = editHeaders
      .filter((h) => h.key.trim())
      .map((h) => ({ key: h.key.trim(), value: h.value }));
    const normSaved = activeProv.headers
      .filter((h) => h.key.trim())
      .map((h) => ({ key: h.key.trim(), value: h.value }));
    return JSON.stringify(normDraft) !== JSON.stringify(normSaved);
  }, [settingsPage, activeProv, editingAuth, editUrl, editKey, editHeaders]);

  const handleSaveProviderAuth = useCallback(async (): Promise<boolean> => {
    if (!activeProv) return false;
    const saved = await updateProviderConfig(activeProv.id, {
      baseUrl: editUrl,
      apiKey: editKey,
      headers: editHeaders.filter((h) => h.key.trim())
    });
    if (!saved) return false;
    setEditKey('');
    setEditingAuth(false);
    return true;
  }, [activeProv, editUrl, editKey, editHeaders, updateProviderConfig]);

  const handleRevertProviderAuth = useCallback(() => {
    if (!activeProv) return;
    setEditUrl(activeProv.baseUrl);
    setEditKey('');
    setEditHeaders(activeProv.headers.map((h) => ({ ...h })));
  }, [activeProv]);

  const relayDirty = useMemo(() => {
    if (settingsPage !== 'relay') return false;
    return relayDraft.trim().replace(/\/+$/, '') !== (relayUrl || '').trim().replace(/\/+$/, '');
  }, [settingsPage, relayDraft, relayUrl]);

  const handleSaveRelayUrl = useCallback((): boolean => {
    const clean = relayAddress(relayDraft);
    if (!clean && relayDraft.trim()) {
      showToast('请输入有效的 Relay 地址，例如 https://pi.example.com');
      return false;
    }
    setRelayUrl(clean);
    setRelayDraft(clean);
    showToast('已保存默认 Relay 地址');
    return true;
  }, [relayDraft, setRelayUrl, showToast]);

  const handleRevertRelayUrl = useCallback(() => {
    setRelayDraft(relayUrl);
  }, [relayUrl]);

  const activeSaveState: SettingsHeaderSaveState | null = useMemo(() => {
    if (settingsPage === 'plugin-magic-context' || settingsPage === 'pi-settings') {
      return subpageSaveState;
    }
    if (settingsPage === 'title-summary') {
      return {
        visible: true,
        dirty: titleSummaryDirty,
        saving: titleSummarySaving,
        label: '保存',
        onSave: handleSaveTitleSummary,
        onRevert: handleRevertTitleSummary
      };
    }
    if (settingsPage === 'model-detail' && activeProv && activeModel) {
      return {
        visible: true,
        dirty: modelDetailDirty,
        saving: providerSaving,
        label: '保存',
        onSave: handleSaveModelDetail,
        onRevert: handleRevertModelDetail
      };
    }
    if (settingsPage === 'provider-detail' && activeProv && editingAuth) {
      return {
        visible: true,
        dirty: providerAuthDirty,
        saving: providerSaving,
        label: '保存',
        onSave: handleSaveProviderAuth,
        onRevert: handleRevertProviderAuth
      };
    }
    if (settingsPage === 'relay') {
      return {
        visible: true,
        dirty: relayDirty,
        saving: false,
        label: '保存',
        onSave: handleSaveRelayUrl,
        onRevert: handleRevertRelayUrl
      };
    }
    return null;
  }, [
    settingsPage,
    subpageSaveState,
    titleSummaryDirty,
    titleSummarySaving,
    handleSaveTitleSummary,
    handleRevertTitleSummary,
    activeProv,
    activeModel,
    modelDetailDirty,
    handleSaveModelDetail,
    handleRevertModelDetail,
    editingAuth,
    providerAuthDirty,
    providerSaving,
    handleSaveProviderAuth,
    handleRevertProviderAuth,
    relayDirty,
    handleSaveRelayUrl,
    handleRevertRelayUrl
  ]);

  const performBack = useCallback(() => {
    setUnsavedConfirmOpen(false);
    setRenamingWsId(null);
    if (settingsPage === 'model-detail') {
      setSettingsPage('provider-detail');
    } else if (settingsPage === 'provider-detail') {
      setEditingAuth(false);
      setAddingModel(false);
      setSettingsPage('models');
    } else if (settingsPage === 'plugin-magic-context') {
      setSettingsPage('plugins');
    } else if (settingsPage !== 'hub') {
      setAddingProvider(false);
      setSettingsPage('hub');
    } else {
      closeSettings();
    }
  }, [settingsPage, setSettingsPage, closeSettings]);

  const handleBack = useCallback(() => {
    if (activeSaveState?.saving || confirmSaving || providerSaving) return;
    if (shouldConfirmUnsavedBack(activeSaveState)) {
      setUnsavedConfirmOpen(true);
      return;
    }
    performBack();
  }, [activeSaveState, confirmSaving, providerSaving, performBack]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const st = useAppStore.getState();
      if (st.activeSheet || st.pendingUiRequests.length > 0) return;

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        if (!unsavedConfirmOpen && activeSaveState?.visible) {
          e.preventDefault();
          if (activeSaveState.dirty && !activeSaveState.disabled && !activeSaveState.saving) {
            void activeSaveState.onSave();
          }
        }
        return;
      }

      if (e.key !== 'Escape') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (unsavedConfirmOpen) {
        e.preventDefault();
        if (!confirmSaving) setUnsavedConfirmOpen(false);
        return;
      }
      if (st.leftOpenOverlay) {
        e.preventDefault();
        st.setLeftOpenOverlay(false);
        return;
      }
      if (renamingWsId) {
        e.preventDefault();
        setRenamingWsId(null);
        return;
      }
      e.preventDefault();
      handleBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleBack, renamingWsId, unsavedConfirmOpen, confirmSaving, activeSaveState]);

  const HUE = {
    ai: isDark ? { bg: 'rgba(130, 152, 224, 0.18)', fg: '#A3B8F5' } : { bg: 'rgba(75, 103, 180, 0.13)', fg: '#415BA3' },
    plugins: isDark ? { bg: 'rgba(176, 154, 214, 0.18)', fg: '#C7B6E8' } : { bg: 'rgba(114, 98, 145, 0.14)', fg: '#635382' },
    appearance: isDark ? { bg: 'rgba(128, 188, 180, 0.18)', fg: '#9AD0C8' } : { bg: 'rgba(52, 118, 111, 0.13)', fg: '#2B6761' },
    data: isDark ? { bg: 'rgba(220, 168, 96, 0.18)', fg: '#E6BC82' } : { bg: 'rgba(184, 114, 29, 0.13)', fg: '#995D14' },
    hosts: isDark ? { bg: 'rgba(124, 174, 212, 0.18)', fg: '#9AC6E6' } : { bg: 'rgba(35, 97, 133, 0.13)', fg: '#1F5677' },
    help: isDark ? { bg: 'rgba(164, 172, 188, 0.16)', fg: '#B9C1D1' } : { bg: 'rgba(92, 99, 112, 0.12)', fg: '#505766' }
  };

  const openProvider = (provId: string) => {
    setModelQuery('');
    setEditingAuth(false);
    setAddingModel(false);
    setShowAllModels(false);
    setSettingsPage('provider-detail', provId, null);
  };

  const openModelDetail = (provId: string, model: (typeof providers)[number]['models'][number]) => {
    setEditModelCtx('');
    setEditModelMaxTokens('');
    setEditModelVision(Boolean(model.vision));
    setEditModelVideo(Boolean(model.video));
    setEditModelThinkingLevels(
      model.thinkingLevels && model.thinkingLevels.length > 0
        ? [...model.thinkingLevels]
        : model.reasoning
          ? [...DEFAULT_REASONING_THINKING_LEVELS]
          : ['off']
    );
    setSettingsPage('model-detail', provId, model.id);
  };

  // Configured providers ALWAYS sorted to top
  const pq = providerQuery.trim().toLowerCase();
  const matchedProvs = providers.filter(
    (p) => !pq || `${p.name} ${p.id} ${p.api} ${p.baseUrl} ${p.custom ? '自定义 custom' : '内置 builtin'}`.toLowerCase().includes(pq)
  );
  const configuredProvs = matchedProvs
    .filter((p) => p.authType !== 'none')
    .sort((a, b) => Number(b.models.some((m) => m.pinned)) - Number(a.models.some((m) => m.pinned)));
  const unconfiguredProvs = matchedProvs.filter((p) => p.authType === 'none');

  const mq = modelQuery.trim().toLowerCase();
  const filteredProvModels = (activeProv?.models ?? [])
    .filter((m) => {
      if (!mq) return true;
      const hay = `${m.name} ${m.id} ${m.reasoning ? '推理 reasoning' : ''} ${m.vision ? '图片 视觉 vision image' : ''} ${m.video ? '视频 video' : ''} ${m.custom ? '自定义 custom' : ''}`.toLowerCase();
      return hay.includes(mq);
    })
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  const visibleProvModels = mq || showAllModels ? filteredProvModels : filteredProvModels.slice(0, 50);

  const renderProviderRow = (prov: (typeof providers)[number], idx: number) => {
    const configured = prov.authType !== 'none';
    const pinnedCnt = prov.models.filter((m) => m.pinned && configured).length;
    const mono = prov.name
      .replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')
      .slice(0, 2)
      .toUpperCase();
    const shortStatus =
      prov.authType === 'oauth'
        ? 'OAuth'
        : prov.authType === 'env'
          ? 'ENV'
          : configured
            ? '已配置'
            : '未配置';

    return (
      <React.Fragment key={prov.id}>
        {idx > 0 && <div className="dsh-settings-divider" />}
        <button
          type="button"
          onClick={() => openProvider(prov.id)}
          className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row"
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span
              className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 text-[11px] font-bold font-mono tracking-tight"
              style={{
                background: configured ? 'color-mix(in srgb, var(--dsh-accent) 13%, transparent)' : 'var(--dsh-pill-bg)',
                color: configured ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
              }}
            >
              {mono || 'PI'}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[14.5px] font-medium truncate">{prov.name}</span>
                {prov.custom && (
                  <span
                    className="px-1.5 py-0.5 rounded-md text-[10px] font-medium shrink-0"
                    style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                  >
                    自定义
                  </span>
                )}
              </div>
              <div className="text-[12px] dsh-text-ter truncate mt-0.5 flex items-center gap-1.5">
                <span className="font-mono shrink-0">{prov.models.length} 个模型</span>
                {pinnedCnt > 0 && (
                  <span className="shrink-0 font-medium" style={{ color: 'var(--dsh-accent)' }}>
                    · 已勾 {pinnedCnt}
                  </span>
                )}
                <span className="font-mono truncate opacity-75">· {prov.id}</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-medium"
              style={{
                background: configured ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)' : 'var(--dsh-pill-bg)',
                color: configured ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
              }}
            >
              {shortStatus}
            </span>
            <CaretRight size={15} className="dsh-text-ter" />
          </div>
        </button>
      </React.Fragment>
    );
  };

  const PAGE_DEPTH: Record<string, number> = {
    hub: 0,
    models: 1,
    'title-summary': 1,
    'pi-settings': 1,
    workspaces: 1,
    appearance: 1,
    data: 1,
    'local-env': 1,
    hosts: 1,
    relay: 1,
    devices: 1,
    plugins: 1,
    about: 1,
    'provider-detail': 2,
    'plugin-magic-context': 2,
    'model-detail': 3
  };
  const prevPageRef = useRef({ page: settingsPage, depth: PAGE_DEPTH[settingsPage] ?? 0 });
  const navDirRef = useRef<'push' | 'pop' | 'none'>('none');
  const currentDepth = PAGE_DEPTH[settingsPage] ?? 0;
  if (prevPageRef.current.page !== settingsPage) {
    navDirRef.current = currentDepth < prevPageRef.current.depth ? 'pop' : 'push';
    prevPageRef.current = { page: settingsPage, depth: currentDepth };
  }
  const pageAnimClass =
    navDirRef.current === 'push' ? 'dsh-page-push' : navDirRef.current === 'pop' ? 'dsh-page-pop' : '';

  return (
    <div className="flex-1 flex flex-col min-w-0 relative h-full">
      <div className="absolute inset-x-0 top-0 h-14 dsh-top-fade z-10" />
      <header className="absolute inset-x-0 top-0 z-20 px-3 pt-2 flex items-center justify-between gap-2 pointer-events-none">
        <div className="flex items-center gap-2 pointer-events-auto min-w-0">
          <button
            type="button"
            onClick={handleBack}
            title={settingsPage === 'hub' ? '关闭设置 (Esc)' : '返回上一页 (Esc)'}
            aria-label={settingsPage === 'hub' ? '关闭设置' : '返回上一页'}
            className="w-8 h-8 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
          >
            <ArrowLeft size={18} />
          </button>
          <span className="h-8 px-3 rounded-full dsh-glass-pill flex items-center text-[13.5px] font-semibold overflow-hidden min-w-0 max-w-[260px] sm:max-w-[380px]">
            <span key={`${settingsPage}:${activeProv?.id ?? ''}:${activeModel?.id ?? ''}`} className="dsh-title-enter truncate">
              {PAGE_TITLES[settingsPage] || '设置'}
            </span>
          </span>
        </div>
        {settingsPage === 'hub' ? (
          <button
            type="button"
            onClick={closeSettings}
            title="关闭设置 (Esc)"
            className="dsh-glass-pill rounded-full px-2.5 py-1.5 text-xs font-medium pointer-events-auto pressable shrink-0"
          >
            完成
          </button>
        ) : activeSaveState?.visible ? (
          <div className="flex items-center gap-1.5 pointer-events-auto shrink-0">
            {activeSaveState.dirty && activeSaveState.onRevert && !activeSaveState.saving && (
              <button
                type="button"
                onClick={() => activeSaveState.onRevert?.()}
                title="撤销未保存的修改"
                className="h-8 px-2.5 rounded-full dsh-glass-pill text-xs font-medium dsh-text-sec inline-flex items-center gap-1 pressable"
              >
                <ArrowCounterClockwise size={13} />
                <span className="hidden sm:inline">撤销</span>
              </button>
            )}
            <button
              type="button"
              disabled={activeSaveState.saving || Boolean(activeSaveState.disabled) || !activeSaveState.dirty}
              onClick={() => void activeSaveState.onSave()}
              title={activeSaveState.dirty ? '保存更改 (⌘/Ctrl+S)' : '当前无未保存修改'}
              className={`h-8 px-3.5 rounded-full text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 pressable transition-all ${
                activeSaveState.dirty || activeSaveState.saving
                  ? 'dsh-accent-btn'
                  : 'dsh-glass-pill dsh-text-ter'
              } disabled:cursor-default disabled:opacity-55`}
            >
              {activeSaveState.saving ? (
                <span
                  className="quiet-arc"
                  style={{
                    width: 12,
                    height: 12,
                    borderColor: 'color-mix(in srgb, currentColor 28%, transparent)',
                    borderTopColor: 'currentColor'
                  }}
                />
              ) : activeSaveState.dirty ? (
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-90" />
              ) : (
                <Check size={12} weight="bold" />
              )}
              <span>{activeSaveState.saving ? '保存中…' : activeSaveState.label || '保存'}</span>
            </button>
          </div>
        ) : null}
      </header>

      <div className="flex-1 overflow-y-auto quiet-scroll px-3 pt-14 pb-8 overflow-x-hidden">
        <fieldset
          key={`${settingsPage}:${selectedProviderId ?? ''}:${selectedModelId ?? ''}`}
          disabled={providerSaving}
          aria-busy={providerSaving}
          className={`min-w-0 max-w-[640px] mx-auto space-y-3.5 ${pageAnimClass}`}
        >
          {/* 1. SETTINGS HUB */}
          {settingsPage === 'hub' && (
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
                            val: desktopEnv
                              ? desktopEnv.piUpdateAvailable && desktopEnv.piLatestVersion
                                ? `Pi 有新版 v${desktopEnv.piLatestVersion}`
                                : desktopEnv.hostRunning
                                  ? `Host 运行中${desktopEnv.piVersion ? ` · Pi v${desktopEnv.piVersion}` : ''}`
                                  : desktopEnv.hostInstalled && desktopEnv.piInstalled
                                    ? `已安装 · Pi v${desktopEnv.piVersion || '?'}`
                                    : '一键安装 Host 与 Pi'
                              : '安装与更新',
                            icon: <Cpu size={18} />,
                            onClick: () => setSettingsPage('local-env')
                          }
                        ]
                      : []),
                    { title: '远程主机', val: `${hosts.filter((h) => h.status === 'online').length} 台在线`, icon: <Desktop size={18} />, onClick: () => setSettingsPage('hosts') },
                    { title: '自托管 Relay', val: relayUrl.replace(/^https?:\/\//, '') || '未配置', icon: <CloudArrowUp size={18} />, onClick: () => setSettingsPage('relay') },
                    { title: '已信任设备', val: `${trustedDevices.length} 台`, icon: <DeviceMobile size={18} />, onClick: () => setSettingsPage('devices') }
                  ]
                },
                {
                  label: '数据与存储',
                  hue: HUE.data,
                  rows: [
                    {
                      title: '数据管理',
                      val:
                        archivedChats.length > 0
                          ? `已归档 ${archivedChats.length} 个`
                          : diskUsage
                            ? fmtBytes(diskUsage.totalBytes)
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
                  rows: g.rows.filter((r) => !hubQuery.trim() || r.title.toLowerCase().includes(hubQuery.trim().toLowerCase()))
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
          )}

          {/* 1B. WORKSPACES MANAGEMENT (DSH Go / ZCode style) */}
          {settingsPage === 'workspaces' && (
            <>
              {(() => {
                const wsList = host?.workspaces ?? [];
                const q = wsQuery.trim().toLowerCase();
                const filtered = wsList.filter(
                  (w) => !q || `${w.name} ${w.path}`.toLowerCase().includes(q)
                );
                const activeByWs = new Map<string, number>();
                const archivedByWs = new Map<string, number>();
                for (const c of host?.chats ?? []) {
                  if (!c.wsId) continue;
                  if (c.archived) {
                    archivedByWs.set(c.wsId, (archivedByWs.get(c.wsId) ?? 0) + 1);
                  } else {
                    activeByWs.set(c.wsId, (activeByWs.get(c.wsId) ?? 0) + 1);
                  }
                }

                return (
                  <>
                    <div className="dsh-glass-card rounded-[16px] p-3.5 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[14px] font-semibold truncate">
                          {host ? `${host.name} · 工作区目录` : '工作区目录'}
                        </div>
                        <div className="text-xs dsh-text-sec mt-0.5">
                          已注册 {wsList.length} 个去重目录 · 按宿主机独立管理
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setActiveSheet(host ? 'picker' : 'pair')}
                        className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold shrink-0"
                      >
                        ＋ 添加主机目录
                      </button>
                    </div>

                    {wsList.length >= 4 && (
                      <div className="flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
                        <MagnifyingGlass size={15} className="dsh-text-ter shrink-0" />
                        <input
                          type="text"
                          value={wsQuery}
                          onChange={(e) => setWsQuery(e.target.value)}
                          placeholder="搜索工作区名称或路径…"
                          className="w-full bg-transparent text-[13.5px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                        />
                        {wsQuery && (
                          <button type="button" onClick={() => setWsQuery('')} className="dsh-text-ter text-xs">
                            ✕
                          </button>
                        )}
                      </div>
                    )}

                    <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                      {filtered.length === 0 ? (
                        <div className="px-4 py-8 text-center space-y-2">
                          <div className="text-xs dsh-text-ter">
                            {q
                              ? `未找到匹配「${wsQuery.trim()}」的工作区`
                              : '当前宿主机还没有注册工作区目录'}
                          </div>
                          {!q && host && (
                            <button
                              type="button"
                              onClick={() => setActiveSheet('picker')}
                              className="px-3.5 py-1.5 rounded-full text-xs font-medium pressable"
                              style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                            >
                              浏览宿主机添加目录
                            </button>
                          )}
                        </div>
                      ) : (
                        filtered.map((w, idx) => {
                          const isDefault = w.id === blankWsId || (!blankWsId && idx === 0);
                          const activeCnt = activeByWs.get(w.id) ?? 0;
                          const archivedCnt = archivedByWs.get(w.id) ?? 0;
                          const isRenaming = renamingWsId === w.id;
                          const isConfirmRemove = confirmRemoveWsId === w.id;

                          const commitWsRename = async () => {
                            const trimmed = renameWsDraft.trim();
                            setRenamingWsId(null);
                            if (trimmed && trimmed !== w.name) {
                              await renameWorkspace(w.id, trimmed);
                            }
                          };

                          return (
                            <React.Fragment key={w.id}>
                              {idx > 0 && <div className="dsh-settings-divider" />}
                              <div className="px-3.5 py-3 space-y-2">
                                <div className="flex items-start justify-between gap-2.5">
                                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                    <div
                                      className="w-8 h-8 rounded-[10px] flex items-center justify-center shrink-0 mt-0.5"
                                      style={{ background: HUE.ai.bg, color: HUE.ai.fg }}
                                    >
                                      <FolderSimple size={17} />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      {isRenaming ? (
                                        <div className="flex items-center gap-1.5">
                                          <input
                                            type="text"
                                            value={renameWsDraft}
                                            autoFocus
                                            onChange={(e) => setRenameWsDraft(e.target.value)}
                                            onKeyDown={(e) => {
                                              if (e.key === 'Enter') {
                                                e.preventDefault();
                                                void commitWsRename();
                                              } else if (e.key === 'Escape') {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                setRenamingWsId(null);
                                              }
                                            }}
                                            className="flex-1 min-w-0 h-7 px-2 rounded-lg text-xs focus:outline-none"
                                            style={{
                                              background: 'var(--dsh-pill-bg)',
                                              boxShadow:
                                                'inset 0 0 0 1px color-mix(in srgb, var(--dsh-accent) 45%, transparent)'
                                            }}
                                          />
                                          <button
                                            type="button"
                                            onClick={() => void commitWsRename()}
                                            className="px-2.5 h-7 rounded-full dsh-accent-btn text-[11px] font-medium shrink-0"
                                          >
                                            保存
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setRenamingWsId(null)}
                                            className="px-2 h-7 rounded-full text-[11px] dsh-text-sec shrink-0"
                                            style={{ background: 'var(--dsh-pill-bg)' }}
                                          >
                                            取消
                                          </button>
                                        </div>
                                      ) : (
                                        <div className="flex items-center gap-1.5 flex-wrap">
                                          <span className="text-[13.5px] font-semibold truncate">{w.name}</span>
                                          {isDefault && (
                                            <span
                                              className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                                              style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                            >
                                              新对话默认
                                            </span>
                                          )}
                                          <span className="text-[11px] dsh-text-ter shrink-0">
                                            {activeCnt} 个对话
                                            {archivedCnt > 0 ? ` · ${archivedCnt} 已归档` : ''}
                                          </span>
                                        </div>
                                      )}
                                      <div
                                        className="text-[11px] font-mono dsh-text-ter truncate mt-0.5"
                                        title={w.path}
                                      >
                                        {w.path}
                                      </div>
                                    </div>
                                  </div>
                                </div>

                                {/* Action row */}
                                <div className="flex flex-wrap items-center justify-end gap-1.5 pl-10">
                                  {!isDefault && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setBlankWsId(w.id);
                                        showToast(`已将「${w.name}」设为新对话默认工作区`);
                                      }}
                                      className="h-7 px-2.5 rounded-full text-[11px] font-medium dsh-text-sec pressable hover:bg-[var(--dsh-pill-bg)]"
                                      style={{ background: 'var(--dsh-pill-bg)' }}
                                    >
                                      设为默认
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => startNewChatInWorkspace(w.id)}
                                    className="h-7 px-2.5 rounded-full text-[11px] font-medium pressable inline-flex items-center gap-1"
                                    style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                  >
                                    <NotePencil size={12} />
                                    <span>在此新建对话</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConfirmRemoveWsId(null);
                                      setRenamingWsId(w.id);
                                      setRenameWsDraft(w.name);
                                    }}
                                    className="h-7 px-2.5 rounded-full text-[11px] font-medium dsh-text-sec pressable inline-flex items-center gap-1"
                                    style={{ background: 'var(--dsh-pill-bg)' }}
                                  >
                                    <PencilSimple size={12} />
                                    <span>重命名</span>
                                  </button>
                                  {isConfirmRemove ? (
                                    <div className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={async () => {
                                          setConfirmRemoveWsId(null);
                                          await removeWorkspace(w.id);
                                        }}
                                        className="h-7 px-2.5 rounded-full text-[11px] font-semibold pressable"
                                        style={{
                                          background: 'color-mix(in srgb, var(--dsh-err) 14%, transparent)',
                                          color: 'var(--dsh-err)'
                                        }}
                                      >
                                        确认移除
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmRemoveWsId(null)}
                                        className="h-7 px-2 rounded-full text-[11px] dsh-text-sec pressable"
                                        style={{ background: 'var(--dsh-pill-bg)' }}
                                      >
                                        取消
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setRenamingWsId(null);
                                        setConfirmRemoveWsId(w.id);
                                      }}
                                      className="h-7 px-2.5 rounded-full text-[11px] font-medium pressable inline-flex items-center gap-1"
                                      style={{
                                        background: 'var(--dsh-pill-bg)',
                                        color: 'var(--dsh-err)'
                                      }}
                                    >
                                      <Trash size={12} />
                                      <span>移除</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            </React.Fragment>
                          );
                        })
                      )}
                    </div>

                    <div className="px-2 text-[11.5px] dsh-text-ter leading-relaxed">
                      每个会话独立绑定创建时选择的工作区目录，同一目录可并行多个会话；重命名或移除工作区仅修改列表记录，不会改动磁盘文件夹或历史对话。
                    </div>
                  </>
                );
              })()}
            </>
          )}

          {/* 2. PROVIDERS LIST (Level 1: Top Search + Add Custom + Configured-First) */}
          {settingsPage === 'models' && (
            <>
              {providerWarnings.length > 0 && (
                <div role="alert" className="dsh-glass-card rounded-[16px] px-3 py-2.5 text-xs leading-relaxed">
                  <div className="font-semibold">部分 Pi 配置无法读取</div>
                  {providerWarnings.map(message => <div key={message}>{message}</div>)}
                </div>
              )}
              <div>
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0 flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
                    <MagnifyingGlass size={16} className="dsh-text-ter shrink-0" />
                    <input
                      type="text"
                      value={providerQuery}
                      onChange={(e) => setProviderQuery(e.target.value)}
                      placeholder={providers.length > 0 ? `搜索 ${providers.length} 个供应商（名称、ID、协议）…` : '搜索供应商…'}
                      className="w-full bg-transparent text-[14px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                    />
                    {providerQuery && (
                      <button type="button" onClick={() => setProviderQuery('')} className="dsh-text-ter text-xs">
                        ✕
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => setAddingProvider((v) => !v)}
                    className="h-9 px-3 rounded-full dsh-glass-card text-xs font-semibold shrink-0 pressable"
                    style={{ color: 'var(--dsh-accent)' }}
                  >
                    {addingProvider ? '收起' : '＋ 自定义'}
                  </button>
                </div>

                <div className="dsh-collapse" data-open={addingProvider ? 'true' : 'false'}>
                  <div className="dsh-collapse-inner">
                    <div className="pt-2">
                      <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold">添加自定义供应商</span>
                          <span className="text-[11px] font-mono dsh-text-ter">~/.pi/agent/models.json</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                          <input value={newProvName} onChange={(e) => setNewProvName(e.target.value)} placeholder="显示名称（如 My Proxy）" className="rounded-xl px-3 py-2 text-xs focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                          <input value={newProvId} onChange={(e) => setNewProvId(e.target.value)} placeholder="Provider ID（如 my-proxy）" className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                          <select value={newProvApi} onChange={(e) => setNewProvApi(e.target.value)} className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }}>
                            <option value="openai-completions">openai-completions</option>
                            <option value="openai-responses">openai-responses</option>
                            <option value="anthropic-messages">anthropic-messages</option>
                          </select>
                          <input value={newProvUrl} onChange={(e) => setNewProvUrl(e.target.value)} placeholder="Base URL（https://.../v1）" className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                        </div>
                        <input type="password" value={newProvKey} onChange={(e) => setNewProvKey(e.target.value)} placeholder="API Key（可选）" className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                        <HeadersEditor rows={newProvHeaders} onChange={setNewProvHeaders} />
                        <div className="flex justify-end gap-2 pt-1">
                          <button type="button" onClick={() => setAddingProvider(false)} className="px-2.5 py-1.5 rounded-full text-xs dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>取消</button>
                          <button
                            type="button"
                            onClick={async () => {
                              if (!newProvName.trim() || !newProvUrl.trim()) {
                                showToast('请至少填写名称和 Base URL');
                                return;
                              }
                              const id = await addCustomProvider({
                                name: newProvName,
                                id: newProvId,
                                api: newProvApi,
                                baseUrl: newProvUrl,
                                apiKey: newProvKey,
                                headers: newProvHeaders.filter((h) => h.key.trim())
                              });
                              if (!id) return;
                              setAddingProvider(false);
                              setNewProvName('');
                              setNewProvId('');
                              setNewProvUrl('');
                              setNewProvKey('');
                              setNewProvHeaders([]);
                              openProvider(id);
                              setAddingModel(true);
                            }}
                            className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold"
                          >
                            创建并进入
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {!pq && pinnedModels.length > 0 && (
                <div className="dsh-glass-card rounded-[14px] p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold">主页快捷切换（{pinnedModels.length} 个）</span>
                    <span className="text-[11px] dsh-text-ter">点击设为默认</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {pinnedModels.map((m) => {
                      const isDef = m.key === defaultModelKey;
                      return (
                        <button
                          key={m.key}
                          type="button"
                          onClick={() => setDefaultModel(m.key)}
                          className="px-2.5 py-1 rounded-full text-xs font-medium pressable"
                          style={{
                            background: isDef ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                            color: isDef ? 'var(--dsh-accent)' : 'var(--dsh-text)'
                          }}
                        >
                          {isDef ? '★ ' : '✦ '}
                          {m.short}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {configuredProvs.length > 0 && (
                <div>
                  <div className="px-3 pb-1 flex items-center justify-between">
                    <span className="text-[13px] font-medium dsh-text-sec">已配置供应商</span>
                    <span className="text-xs dsh-text-ter">{configuredProvs.length} 个</span>
                  </div>
                  <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                    {configuredProvs.map(renderProviderRow)}
                  </div>
                </div>
              )}

              {unconfiguredProvs.length > 0 && (
                <div>
                  <div className="px-3 pb-1 flex items-center justify-between">
                    <span className="text-[13px] font-medium dsh-text-sec">Pi 内置供应商</span>
                    <span className="text-xs dsh-text-ter">{unconfiguredProvs.length} 个</span>
                  </div>
                  <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                    {unconfiguredProvs.map(renderProviderRow)}
                  </div>
                </div>
              )}

              {matchedProvs.length === 0 && (
                providers.length === 0 ? (
                  <div className="dsh-glass-card rounded-[14px] px-5 py-7 text-center space-y-3">
                    <div
                      className="w-10 h-10 mx-auto rounded-xl flex items-center justify-center"
                      style={{ background: 'color-mix(in srgb, var(--dsh-accent) 12%, transparent)', color: 'var(--dsh-accent)' }}
                    >
                      <Sparkle size={19} />
                    </div>
                    <div className="space-y-1">
                      <div className="text-[13.5px] font-semibold">还没有可用的供应商</div>
                      <div className="text-xs dsh-text-ter leading-relaxed [text-wrap:balance]">
                        连接宿主机后会同步 Pi 内置的全部供应商与模型，也可以先添加一个自定义的 OpenAI / Anthropic 兼容端点。
                      </div>
                    </div>
                    <div className="flex items-center justify-center gap-2 pt-0.5">
                      {!host && (
                        <button
                          type="button"
                          onClick={() => setActiveSheet('pair')}
                          className="h-8 px-3.5 rounded-full text-xs font-medium pressable"
                          style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                        >
                          连接宿主机
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setAddingProvider(true)}
                        className="h-8 px-3.5 rounded-full dsh-soft-btn text-xs font-medium"
                      >
                        添加自定义供应商
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="dsh-glass-card rounded-[14px] p-4 text-center text-xs dsh-text-ter">
                    未找到匹配「{providerQuery.trim()}」的供应商
                  </div>
                )
              )}
            </>
          )}

          {/* 3. PROVIDER DETAIL (Level 2: Auth & Headers + Model Search + Top Add Model) */}
          {settingsPage === 'provider-detail' && activeProv && (
            <>
              <div>
                <div className="px-3 pb-1 flex items-center justify-between">
                  <span className="text-[13px] font-medium dsh-text-sec">认证与连接</span>
                  <span className="text-[11px] font-mono dsh-text-ter">{activeProv.custom ? '自定义 · models.json' : `Pi 内置 · ${activeProv.id}`}</span>
                </div>
                <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                  <div className="px-3 py-2 flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[14.5px] font-medium">{activeProv.name}</span>
                        <span
                          className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                          style={{
                            background: activeProv.authType !== 'none' ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)' : 'var(--dsh-pill-bg)',
                            color: activeProv.authType !== 'none' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
                          }}
                        >
                          {activeProv.authLabel}
                        </span>
                        {(activeProv.builtinHeaders?.length ?? 0) > 0 && (
                          <span
                            className="px-2 py-0.5 rounded-full text-[11px]"
                            style={{ background: 'color-mix(in srgb, var(--dsh-accent) 11%, transparent)', color: 'var(--dsh-accent)' }}
                          >
                            内置 {activeProv.builtinHeaders!.length} 个请求头
                          </span>
                        )}
                        {activeProv.headers.length > 0 && (
                          <span className="px-2 py-0.5 rounded-full text-[11px]" style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}>
                            自定义 {activeProv.headers.length} 个请求头
                          </span>
                        )}
                      </div>
                      <div className="text-xs dsh-text-ter font-mono break-all">
                        {activeProv.baseUrl || '(默认端点)'}
                      </div>
                      <div className="text-[11px] dsh-text-ter font-mono">协议：{activeProv.api}</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {!editingAuth && activeProv.authType !== 'none' && (
                        <button
                          type="button"
                          disabled={providerTests[activeProv.id]?.loading}
                          onClick={() => void runProviderTest({ providerId: activeProv.id })}
                          className="px-3 py-1.5 rounded-full text-xs font-medium pressable inline-flex items-center gap-1.5 disabled:opacity-60"
                          style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                        >
                          {providerTests[activeProv.id]?.loading ? <span className="quiet-arc" /> : null}
                          <span>{providerTests[activeProv.id]?.loading ? '测试中' : '测试密钥'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          if (!editingAuth) {
                            setEditUrl(activeProv.baseUrl);
                            setEditKey('');
                            setEditHeaders(activeProv.headers.map((h) => ({ ...h })));
                          }
                          setEditingAuth((v) => !v);
                        }}
                        className="px-2.5 py-1.5 rounded-full text-xs font-medium pressable shrink-0"
                        style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-accent)' }}
                      >
                        {editingAuth ? '收起' : activeProv.authType !== 'none' ? '修改' : '配置密钥'}
                      </button>
                    </div>
                  </div>

                  {providerTests[activeProv.id]?.result && (
                    <div
                      className="px-3 py-2 dsh-hair-t flex items-center justify-between gap-2 text-xs dsh-tab-enter"
                      style={{
                        background: providerTests[activeProv.id]!.result!.ok
                          ? 'color-mix(in srgb, var(--dsh-ok) 10%, transparent)'
                          : 'color-mix(in srgb, var(--dsh-err) 10%, transparent)',
                        color: providerTests[activeProv.id]!.result!.ok ? 'var(--dsh-ok)' : 'var(--dsh-err)'
                      }}
                    >
                      <span className="truncate font-medium">
                        {providerTests[activeProv.id]!.result!.ok ? '✓ ' : '✕ '}
                        {providerTests[activeProv.id]!.result!.message}
                      </span>
                      <span className="font-mono text-[11px] tabular opacity-80 shrink-0">
                        {providerTests[activeProv.id]!.result!.latencyMs}ms
                      </span>
                    </div>
                  )}

                  {!editingAuth && (activeProv.builtinHeaders?.length ?? 0) > 0 && (
                    <div className="px-3 py-1.5 dsh-hair-t space-y-1">
                      <div className="text-[11px] font-medium dsh-text-ter">Pi 内置默认请求头（自动附带）</div>
                      {activeProv.builtinHeaders!.map((h, i) => {
                        const overridden = activeProv.headers.some((u) => u.key.trim().toLowerCase() === h.key.toLowerCase());
                        return (
                          <div key={i} className={`flex items-center justify-between gap-2 text-xs font-mono ${overridden ? 'opacity-50 line-through' : ''}`}>
                            <span className="dsh-text-sec truncate">{h.key}</span>
                            <span className="dsh-text-ter truncate">{maskHeaderVal(h.key, h.value)}</span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {!editingAuth && activeProv.headers.length > 0 && (
                    <div className="px-3 py-1.5 dsh-hair-t space-y-1">
                      <div className="text-[11px] font-medium dsh-text-ter">自定义 / 覆盖请求头（models.json headers）</div>
                      {activeProv.headers.map((h, i) => (
                        <div key={i} className="flex items-center justify-between gap-2 text-xs font-mono">
                          <span className="dsh-text-sec truncate">{h.key}</span>
                          <span className="dsh-text-ter truncate">{maskHeaderVal(h.key, h.value)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="dsh-collapse" data-open={editingAuth ? 'true' : 'false'}>
                    <div className="dsh-collapse-inner">
                      <div className="px-3 py-2 dsh-hair-t space-y-2" style={{ background: 'color-mix(in srgb, var(--dsh-accent) 4%, transparent)' }}>
                        <input value={editUrl} onChange={(e) => setEditUrl(e.target.value)} placeholder="Base URL（内置供应商可保持默认）" className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                        <input type="password" value={editKey} onChange={(e) => setEditKey(e.target.value)} placeholder="输入 API Key（留空保持原密钥）" className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                        {(activeProv.builtinHeaders?.length ?? 0) > 0 && (
                          <div className="rounded-xl p-2.5 space-y-1.5" style={{ background: 'var(--dsh-pill-bg)' }}>
                            <div className="text-[11px] dsh-text-ter">Pi 内置默认请求头（未覆盖时自动生效）</div>
                            {activeProv.builtinHeaders!.map((h, i) => {
                              const alreadyAdded = editHeaders.some((u) => u.key.trim().toLowerCase() === h.key.toLowerCase());
                              return (
                                <div key={i} className="flex items-center justify-between gap-2 text-[11.5px] font-mono">
                                  <span className="truncate dsh-text-sec">{h.key}: <span className="dsh-text-ter">{h.value}</span></span>
                                  <button
                                    type="button"
                                    disabled={alreadyAdded}
                                    onClick={() => setEditHeaders([...editHeaders, { key: h.key, value: h.value }])}
                                    className="px-2 py-0.5 rounded-full text-[10.5px] font-sans font-medium shrink-0 pressable disabled:opacity-45"
                                    style={{ background: 'var(--dsh-glass-bg)', color: 'var(--dsh-accent)' }}
                                  >
                                    {alreadyAdded ? '已覆盖' : '覆盖'}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        <HeadersEditor rows={editHeaders} onChange={setEditHeaders} />
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            disabled={providerTests[activeProv.id]?.loading}
                            onClick={() =>
                              void runProviderTest({
                                providerId: activeProv.id,
                                baseUrl: editUrl || undefined,
                                apiKey: editKey || undefined,
                                headers: editHeaders.filter((h) => h.key.trim())
                              })
                            }
                            className="px-2.5 py-1.5 rounded-full text-xs font-medium pressable inline-flex items-center gap-1.5 disabled:opacity-60"
                            style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-accent)' }}
                          >
                            {providerTests[activeProv.id]?.loading ? <span className="quiet-arc" /> : null}
                            <span>{providerTests[activeProv.id]?.loading ? '测试中…' : '测试密钥'}</span>
                          </button>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                handleRevertProviderAuth();
                                setEditingAuth(false);
                              }}
                              className="px-2.5 py-1.5 rounded-full text-xs dsh-text-sec pressable"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <div className="px-3 flex items-center justify-between">
                  <span className="text-[13px] font-medium dsh-text-sec">模型列表（勾选加入主页快捷切换）</span>
                  <span className="text-xs dsh-text-ter">
                    {mq ? `匹配 ${filteredProvModels.length} / ${activeProv.models.length}` : `共 ${activeProv.models.length} 个`}
                  </span>
                </div>

                <div>
                  <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0 flex items-center gap-1.5 px-3 h-9 rounded-full dsh-glass-card">
                      <MagnifyingGlass size={16} className="dsh-text-ter shrink-0" />
                      <input
                        type="text"
                        value={modelQuery}
                        onChange={(e) => setModelQuery(e.target.value)}
                        placeholder={`搜索 ${activeProv.name} 模型（名称、ID、推理/视觉）…`}
                        className="w-full bg-transparent text-[14px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                      />
                      {modelQuery && (
                        <button type="button" onClick={() => setModelQuery('')} className="dsh-text-ter text-xs">
                          ✕
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setAddingModel((v) => !v)}
                      className="h-9 px-3 rounded-full dsh-glass-card text-xs font-semibold shrink-0 pressable"
                      style={{ color: 'var(--dsh-accent)' }}
                    >
                      {addingModel ? '收起' : '＋ 添加模型'}
                    </button>
                  </div>

                  <div className="dsh-collapse" data-open={addingModel ? 'true' : 'false'}>
                    <div className="dsh-collapse-inner">
                      <div className="pt-2">
                        <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
                          <div className="text-xs font-semibold">向「{activeProv.name}」添加自定义模型</div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                            <input value={newModelId} onChange={(e) => setNewModelId(e.target.value)} placeholder="Model ID（如 claude-sonnet-4-5）" className="rounded-xl px-3 py-2 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                            <input value={newModelName} onChange={(e) => setNewModelName(e.target.value)} placeholder="显示名称（选填）" className="rounded-xl px-3 py-2 text-xs focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <label className="flex items-center gap-1.5">
                              <span className="dsh-text-sec">上下文</span>
                              <input value={newModelCtx} onChange={(e) => setNewModelCtx(e.target.value)} className="w-20 rounded-lg px-2 py-1 text-xs font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                            </label>
                            <label className="flex items-center gap-1.5 cursor-pointer">
                              <input type="checkbox" checked={newModelReasoning} onChange={(e) => setNewModelReasoning(e.target.checked)} />
                              <span>支持推理</span>
                            </label>
                            <label className="flex items-center gap-1.5 cursor-pointer">
                              <input type="checkbox" checked={newModelVision} onChange={(e) => setNewModelVision(e.target.checked)} />
                              <span>支持视觉</span>
                            </label>
                          </div>
                          <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => setAddingModel(false)} className="px-2.5 py-1.5 rounded-full text-xs dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>取消</button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (!newModelId.trim()) {
                                  showToast('请填写 Model ID');
                                  return;
                                }
                                const name = newModelName.trim() || newModelId.trim();
                                const saved = await addCustomModel(activeProv.id, {
                                  id: newModelId.trim(),
                                  name,
                                  shortName: name.slice(0, 16),
                                  contextWindow: parseInt(newModelCtx, 10) * 1000 || 128_000,
                                  reasoning: newModelReasoning,
                                  thinkingLevels: newModelReasoning ? [...DEFAULT_REASONING_THINKING_LEVELS] : ['off'],
                                  vision: newModelVision
                                });
                                if (!saved) return;
                                setNewModelId('');
                                setNewModelName('');
                                setAddingModel(false);
                                setModelQuery('');
                              }}
                              className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold"
                            >
                              添加并勾选
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                  {visibleProvModels.map((m, idx) => {
                    const key = `${activeProv.id}/${m.id}`;
                    const isDef = key === defaultModelKey;
                    const configured = activeProv.authType !== 'none';
                    const ctxLabel = fmtCtx(m.contextWindow);
                    const mTest = modelTests[key];
                    return (
                      <React.Fragment key={m.id}>
                        {idx > 0 && <div className="dsh-settings-divider" />}
                        <div className={`px-3 py-2 flex items-center gap-2 transition-colors hover:bg-[var(--dsh-pill-bg)] ${!configured ? 'opacity-65' : ''}`}>
                          <button
                            type="button"
                            onClick={() => togglePinModel(activeProv.id, m.id)}
                            className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 pressable"
                            title={m.pinned ? '取消主页快捷勾选' : '勾选加入主页快捷切换'}
                            aria-label={`勾选 ${m.name}`}
                          >
                            <span
                              className="w-5 h-5 rounded-full flex items-center justify-center transition-colors"
                              style={{
                                background: m.pinned && configured ? 'var(--dsh-accent)' : 'transparent',
                                border: `1.8px solid ${m.pinned && configured ? 'var(--dsh-accent)' : 'var(--dsh-text-tertiary)'}`,
                                color: '#fff'
                              }}
                            >
                              {m.pinned && configured && <Check size={11} weight="bold" className="dsh-check-pop" />}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => openModelDetail(activeProv.id, m)}
                            className="flex-1 min-w-0 flex items-center justify-between gap-1.5 text-left pressable"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[14px] font-medium truncate">{m.name}</span>
                                {m.custom && (
                                  <span className="px-1.5 py-0.5 rounded-md text-[10px] shrink-0" style={{ background: 'var(--dsh-pill-bg)' }}>
                                    自定义
                                  </span>
                                )}
                                {isDef && (
                                  <span
                                    className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0 dsh-check-pop"
                                    style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                  >
                                    默认
                                  </span>
                                )}
                              </div>
                              <div className="text-[11.5px] dsh-text-ter font-mono truncate mt-0.5">
                                {m.id}
                                {ctxLabel ? ` · ${ctxLabel}` : ''}
                                {m.maxTokens ? ` · 输出 ${fmtCtx(m.maxTokens)}` : ''}
                                {m.reasoning ? ' · 推理' : ''}
                                {m.vision ? ' · 图片' : ''}
                                {m.video ? ' · 视频' : ''}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {mTest?.result && (
                                <span
                                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular"
                                  style={{
                                    background: mTest.result.ok
                                      ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                                      : 'color-mix(in srgb, var(--dsh-err) 12%, transparent)',
                                    color: mTest.result.ok ? 'var(--dsh-ok)' : 'var(--dsh-err)'
                                  }}
                                >
                                  {mTest.result.ok ? `✓ ${mTest.result.latencyMs}ms` : '✕ 不可用'}
                                </span>
                              )}
                              <CaretRight size={15} className="dsh-text-ter" />
                            </div>
                          </button>
                        </div>
                      </React.Fragment>
                    );
                  })}

                  {!mq && !showAllModels && filteredProvModels.length > 50 && (
                    <>
                      <div className="dsh-settings-divider" />
                      <button
                        type="button"
                        onClick={() => setShowAllModels(true)}
                        className="w-full h-9 text-xs font-medium hover:bg-[var(--dsh-pill-bg)] pressable"
                        style={{ color: 'var(--dsh-accent)' }}
                      >
                        展开全部 {filteredProvModels.length} 个模型
                      </button>
                    </>
                  )}

                  {filteredProvModels.length === 0 && (
                    <div className="px-3 py-4 text-center space-y-2 text-xs dsh-text-ter">
                      <div>{mq ? `未找到匹配「${modelQuery.trim()}」的模型` : '该供应商下还没有模型'}</div>
                      {mq && (
                        <button
                          type="button"
                          onClick={() => {
                            setNewModelId(modelQuery.trim());
                            setAddingModel(true);
                          }}
                          className="px-3 py-1.5 rounded-full font-medium pressable"
                          style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                        >
                          ＋ 将「{modelQuery.trim()}」添加为自定义模型
                        </button>
                      )}
                    </div>
                  )}

                </div>
              </div>

              {activeProv.custom && (
                <button
                  type="button"
                  onClick={() => deleteCustomProvider(activeProv.id)}
                  className="w-full h-9 rounded-full text-xs font-medium pressable"
                  style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
                >
                  删除自定义供应商「{activeProv.name}」
                </button>
              )}
            </>
          )}

          {/* 3.5 MODEL DETAIL (Level 3: Availability Test + Quick Pin/Default + Context & Multimodal Editor) */}
          {settingsPage === 'model-detail' && activeProv && activeModel && (() => {
            const mKey = `${activeProv.id}/${activeModel.id}`;
            const isDef = mKey === defaultModelKey;
            const configured = activeProv.authType !== 'none';
            const mTest = modelTests[mKey];

            return (
              <>
                {/* Overview + Availability Test Card */}
                <div>
                  <div className="px-3 pb-1 flex items-center justify-between">
                    <span className="text-[13px] font-medium dsh-text-sec">模型概览与可用性测试</span>
                    <span className="text-[11px] font-mono dsh-text-ter">
                      {activeModel.custom ? '自定义模型' : 'Pi 内置模型'}
                    </span>
                  </div>
                  <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                    <div className="px-3 py-2 flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13.5px] font-semibold">{activeModel.name}</span>
                          {isDef && (
                            <span
                              className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold"
                              style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                            >
                              默认模型
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-mono dsh-text-ter break-all">{activeModel.id}</div>
                        <div className="text-[11.5px] dsh-text-sec flex items-center gap-1.5 flex-wrap pt-0.5">
                          <span>{activeProv.name}</span>
                          <span className="dsh-text-ter">·</span>
                          <span className="font-mono">{activeProv.api}</span>
                          {activeModel.contextWindow && (
                            <>
                              <span className="dsh-text-ter">·</span>
                              <span className="font-mono">上下文 {fmtCtx(activeModel.contextWindow)}</span>
                            </>
                          )}
                          {activeModel.maxTokens && (
                            <>
                              <span className="dsh-text-ter">·</span>
                              <span className="font-mono">最大输出 {fmtCtx(activeModel.maxTokens)}</span>
                            </>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={mTest?.loading}
                        onClick={() => void runModelTest(activeProv.id, activeModel.id)}
                        className="px-2.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold shrink-0 inline-flex items-center gap-1.5 disabled:opacity-65"
                      >
                        {mTest?.loading && <span className="quiet-arc" style={{ width: 12, height: 12, borderColor: 'color-mix(in srgb, currentColor 28%, transparent)', borderTopColor: 'currentColor' }} />}
                        <span>{mTest?.loading ? '测试中…' : '测试可用性'}</span>
                      </button>
                    </div>

                    {mTest?.result && (
                      <div
                        className="px-3 py-1.5 dsh-hair-t space-y-1 dsh-tab-enter"
                        style={{
                          background: mTest.result.ok
                            ? 'color-mix(in srgb, var(--dsh-ok) 10%, transparent)'
                            : 'color-mix(in srgb, var(--dsh-err) 10%, transparent)',
                          color: mTest.result.ok ? 'var(--dsh-ok)' : 'var(--dsh-err)'
                        }}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs font-medium">
                          <span className="break-all">
                            {mTest.result.ok ? '✓ ' : '✕ '}
                            {mTest.result.message}
                          </span>
                          <span className="font-mono text-[11px] tabular shrink-0 opacity-85">
                            {mTest.result.latencyMs}ms
                          </span>
                        </div>
                        {mTest.result.endpoint && (
                          <div className="text-[11px] font-mono opacity-75 break-all">{mTest.result.endpoint}</div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Quick Pin & Default Actions */}
                <div>
                  <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">快捷切换</div>
                  <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                    <button
                      type="button"
                      onClick={() => togglePinModel(activeProv.id, activeModel.id)}
                      className="w-full px-3 h-10 flex items-center justify-between gap-2 text-left pressable dsh-row"
                    >
                      <div className="min-w-0">
                        <div className="text-[14.5px]">加入主页快捷切换</div>
                        {!configured && <div className="text-[11px] dsh-text-ter">需先为 {activeProv.name} 配置密钥</div>}
                      </div>
                      <ToggleSwitch on={Boolean(activeModel.pinned && configured)} />
                    </button>
                    <div className="dsh-settings-divider" />
                    <button
                      type="button"
                      disabled={!configured || isDef}
                      onClick={() => void setDefaultModel(mKey)}
                      className="w-full px-3 h-10 flex items-center justify-between gap-2 text-left pressable dsh-row disabled:opacity-60"
                    >
                      <span className="text-[14.5px]">设为默认模型</span>
                      <span className="text-xs font-medium" style={{ color: isDef ? 'var(--dsh-ok)' : 'var(--dsh-accent)' }}>
                        {isDef ? '当前默认' : configured ? '设为默认' : '需先配置密钥'}
                      </span>
                    </button>
                  </div>
                </div>

                {/* Model Parameters, Multimodal & Reasoning Levels Editor */}
                <div>
                  <div className="px-3 pb-1 flex items-center justify-between">
                    <span className="text-[13px] font-medium dsh-text-sec">模型参数与能力</span>
                    <span className="text-[11px] font-mono dsh-text-ter">
                      {activeModel.custom ? 'models.json · models' : 'models.json · modelOverrides'}
                    </span>
                  </div>
                  <div className="dsh-glass-card rounded-[14px] p-3 space-y-2.5">
                    {/* 1 & 2. Context Window (default placeholder) & Max Output Tokens */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <label className="dsh-text-sec font-medium">上下文窗口</label>
                          <span className="text-[11px] font-mono dsh-text-ter">
                            当前 {fmtCtx(activeModel.contextWindow) || '128K'}
                          </span>
                        </div>
                        <input
                          value={editModelCtx}
                          onChange={(e) => setEditModelCtx(e.target.value)}
                          placeholder={`默认 ${fmtCtx(activeModel.contextWindow) || '128K'}（${activeModel.contextWindow ?? 128_000}）`}
                          className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                          style={{ background: 'var(--dsh-pill-bg)' }}
                        />
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {['64K', '128K', '200K', '256K', '1M'].map((presetCtx) => {
                            const active = editModelCtx.trim().toUpperCase() === presetCtx;
                            return (
                              <button
                                key={presetCtx}
                                type="button"
                                onClick={() => setEditModelCtx(active ? '' : presetCtx)}
                                className="px-2 py-0.5 rounded-full text-[10.5px] font-mono pressable"
                                style={{
                                  background: active ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                                  color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                                }}
                              >
                                {presetCtx}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <label className="dsh-text-sec font-medium">最大输出 Token</label>
                          <span className="text-[11px] font-mono dsh-text-ter">
                            {activeModel.maxTokens ? `当前 ${fmtCtx(activeModel.maxTokens)}` : '跟随模型'}
                          </span>
                        </div>
                        <input
                          value={editModelMaxTokens}
                          onChange={(e) => setEditModelMaxTokens(e.target.value)}
                          placeholder={
                            activeModel.maxTokens
                              ? `默认 ${fmtCtx(activeModel.maxTokens)}（${activeModel.maxTokens}）`
                              : '默认（跟随模型）'
                          }
                          className="w-full rounded-xl px-3 py-2 text-xs font-mono focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                          style={{ background: 'var(--dsh-pill-bg)' }}
                        />
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {['8K', '16K', '32K', '64K'].map((presetMax) => {
                            const active = editModelMaxTokens.trim().toUpperCase() === presetMax;
                            return (
                              <button
                                key={presetMax}
                                type="button"
                                onClick={() => setEditModelMaxTokens(active ? '' : presetMax)}
                                className="px-2 py-0.5 rounded-full text-[10.5px] font-mono pressable"
                                style={{
                                  background: active ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                                  color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                                }}
                              >
                                {presetMax}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    {/* 3. Multimodal Capabilities (Image & Video) */}
                    <div className="pt-2 dsh-hair-t space-y-2">
                      <div className="text-xs dsh-text-sec font-medium">模型多模态能力</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => setEditModelVision((v) => !v)}
                          className="px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left pressable"
                          style={{ background: 'var(--dsh-pill-bg)' }}
                        >
                          <div className="min-w-0">
                            <div className="text-[13.5px] font-medium">图片（Image）</div>
                            <div className="text-[11px] dsh-text-ter truncate">支持图像识别输入</div>
                          </div>
                          <ToggleSwitch on={editModelVision} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditModelVideo((v) => !v)}
                          className="px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left pressable"
                          style={{ background: 'var(--dsh-pill-bg)' }}
                        >
                          <div className="min-w-0">
                            <div className="text-[13.5px] font-medium">视频（Video）</div>
                            <div className="text-[11px] dsh-text-ter truncate">支持视频理解输入</div>
                          </div>
                          <ToggleSwitch on={editModelVideo} />
                        </button>
                      </div>
                    </div>

                    {/* 4. Reasoning Levels */}
                    <div className="pt-2 dsh-hair-t space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs dsh-text-sec font-medium">推理等级（Reasoning Levels）</span>
                        <div className="flex items-center gap-2">
                          {activeModel.defaultThinkingLevels &&
                            (activeModel.thinkingLevelsCustom ||
                              editModelThinkingLevels.join(',') !== activeModel.defaultThinkingLevels.join(',')) && (
                              <button
                                type="button"
                                onClick={async () => {
                                  if (activeModel.thinkingLevelsCustom &&
                                      !await updateModelConfig(activeProv.id, activeModel.id, { resetThinkingLevels: true })) return;
                                  setEditModelThinkingLevels([...(activeModel.defaultThinkingLevels ?? ['off'])]);
                                }}
                                className="text-[11px] font-medium pressable"
                                style={{ color: 'var(--dsh-accent)' }}
                              >
                                恢复 Pi 默认
                              </button>
                            )}
                          <span className="text-[11px] dsh-text-ter">
                            {editModelThinkingLevels.some((l) => l !== 'off')
                              ? `已选 ${editModelThinkingLevels.length} 档`
                              : '已关闭推理'}
                          </span>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {ALL_THINKING_LEVELS.map((lvl) => {
                          const selected = editModelThinkingLevels.includes(lvl);
                          return (
                            <button
                              key={lvl}
                              type="button"
                              onClick={() => {
                                setEditModelThinkingLevels((prev) => {
                                  if (prev.includes(lvl)) {
                                    const next = prev.filter((x) => x !== lvl);
                                    return next.length > 0 ? next : ['off'];
                                  }
                                  return ALL_THINKING_LEVELS.filter((x) => prev.includes(x) || x === lvl);
                                });
                              }}
                              className="px-3 py-1.5 rounded-full text-xs font-medium pressable inline-flex items-center gap-1"
                              style={{
                                background: selected ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                                color: selected ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                              }}
                            >
                              {selected && <Check size={11} weight="bold" />}
                              <span>{THINKING_LABELS[lvl] || lvl}</span>
                              <span className="text-[10.5px] font-mono opacity-65">{lvl}</span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="text-[11px] dsh-text-ter">
                        默认自动读取 Pi 模型定义
                        {activeModel.defaultThinkingLevels && activeModel.defaultThinkingLevels.length > 0
                          ? `（${activeModel.defaultThinkingLevels.map((l) => THINKING_LABELS[l] || l).join(' / ')}）`
                          : ''}
                        ；仅在手动调整时保存为自定义覆盖。
                      </div>
                    </div>
                  </div>
                </div>

                {activeModel.custom && (
                  <button
                    type="button"
                    onClick={async () => {
                      if (await deleteCustomModel(activeProv.id, activeModel.id)) setSettingsPage('provider-detail');
                    }}
                    className="w-full h-9 rounded-full text-xs font-medium pressable"
                    style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
                  >
                    删除自定义模型「{activeModel.name}」
                  </button>
                )}
              </>
            );
          })()}

          {/* 4. APPEARANCE PAGE (Live OKLCH full-canvas preview) */}
          {settingsPage === 'appearance' && (
            <>
              <div>
                <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">明暗</div>
                <div className="dsh-glass-card rounded-[14px] p-3 grid grid-cols-3 gap-2">
                  {([
                    { id: 'light', label: '浅色', bg: '#F2F4FA', card: '#FFFFFF', bar: '#4B67B4' },
                    { id: 'dark', label: '深色', bg: '#141720', card: '#1F2433', bar: '#97B1F0' },
                    { id: 'system', label: '跟随系统', bg: 'linear-gradient(135deg,#F2F4FA 50%,#141720 50%)', card: '#FFFFFF', bar: '#4B67B4' }
                  ] as const).map((m) => {
                    const active = themePref === m.id;
                    return (
                      <button key={m.id} type="button" onClick={() => setThemePref(m.id)} className="flex flex-col items-center gap-2 pressable">
                        <div className="w-full aspect-[4/3] rounded-xl p-2 flex flex-col justify-between overflow-hidden transition-colors" style={{ background: `${m.bg} border-box`, border: `2px solid ${active ? 'var(--dsh-accent)' : 'var(--dsh-hairline)'}` }}>
                          <div className="w-8 h-1.5 rounded-full" style={{ background: m.bar, opacity: 0.75 }} />
                          <div className="space-y-1">
                            <div className="w-3/4 h-2 rounded-full ml-auto" style={{ background: m.bar, opacity: 0.28 }} />
                            <div className="w-full h-2.5 rounded-full" style={{ background: m.card, opacity: 0.85 }} />
                          </div>
                        </div>
                        <span className="text-xs font-medium transition-colors" style={{ color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)' }}>{m.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="px-3 pb-1 text-[13px] font-medium dsh-text-sec">配色</div>
                <div className="dsh-glass-card rounded-[14px] p-3 space-y-3">
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                    {DSH_PRESETS.map((p) => {
                      const active = accentSource === 'preset' && preset === p.id;
                      const dot = mode === 'light' ? p.light : p.dark;
                      return (
                        <button key={p.id} type="button" onClick={() => setPreset(p.id)} className="flex flex-col items-center gap-2 pressable py-1">
                          <span
                            className="dsh-swatch w-8 h-8 rounded-full flex items-center justify-center"
                            style={{
                              background: dot,
                              boxShadow: active ? `0 0 0 3px var(--dsh-bg-top), 0 0 0 5px ${dot}` : 'inset 0 0 0 1px rgba(0,0,0,0.08)'
                            }}
                          >
                            {active && <Check size={15} weight="bold" color="#fff" className="dsh-check-pop" />}
                          </span>
                          <span className={`text-xs ${active ? 'font-semibold' : 'dsh-text-sec'}`}>{p.name}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="pt-4 dsh-hair-t space-y-1.5">
                    <div className="flex justify-between text-xs">
                      <span className="font-medium">自定义色相（OKLCH 对比度守卫）</span>
                      <span className="font-mono dsh-text-sec">{accentSource === 'custom' ? `${customHue}°` : '拖动启用'}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={360}
                      value={customHue}
                      onChange={(e) => setCustomHue(Number(e.target.value))}
                      className="dsh-hue-slider"
                    />
                  </div>
                  <div className="pt-3 dsh-hair-t flex items-center justify-between text-xs">
                    <span className="dsh-text-sec">当前主色</span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-3 h-3 rounded-full" style={{ background: activeAccent, boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.08)' }} />
                      <span className="font-mono text-[11.5px] dsh-text-sec uppercase">{activeAccent}</span>
                    </span>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* 5. LOCAL-ENV (Desktop) / HOSTS / RELAY / DEVICES / PLUGINS / ABOUT */}
          {settingsPage === 'local-env' && (
            <div className="space-y-3">
              {/* Runtime Prerequisites */}
              <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-semibold">本机运行环境</div>
                    <div className="text-[11.5px] dsh-text-ter mt-0.5 truncate font-mono">
                      托管目录：{desktopEnv?.runtimeDir || '~/.pi-go/runtime'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void fetchDesktopEnvStatus({
                        checkLatest: true,
                        piPackage: desktopPiSpecDraft.trim() || undefined
                      })
                    }
                    disabled={desktopEnvLoading}
                    className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                  >
                    <ArrowClockwise size={13} className={desktopEnvLoading ? 'animate-spin' : ''} />
                    <span>重新检测</span>
                  </button>
                </div>

                {!isDesktop ? (
                  <div className="text-xs dsh-text-ter">
                    当前运行在 {platformBridge.kind} 环境下，本机 Host 与 Pi 一键安装仅在桌面端（Tauri v2）可用；若需更新已连接远程宿主机的 Pi 内核，请前往「关于与更新」。
                  </div>
                ) : (
                  <div className="flex items-center gap-2 flex-wrap text-[11.5px]">
                    <span
                      className="px-2 py-0.5 rounded-full font-mono"
                      style={{
                        background: desktopEnv?.nodeInstalled
                          ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                          : 'color-mix(in srgb, var(--dsh-err) 12%, transparent)',
                        color: desktopEnv?.nodeInstalled ? 'var(--dsh-ok)' : 'var(--dsh-err)'
                      }}
                    >
                      Node {desktopEnv?.nodeInstalled ? `v${desktopEnv.nodeVersion || '?'}` : '未检测到'}
                    </span>
                    <span
                      className="px-2 py-0.5 rounded-full font-mono"
                      style={{
                        background: desktopEnv?.npmInstalled
                          ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                          : 'color-mix(in srgb, var(--dsh-err) 12%, transparent)',
                        color: desktopEnv?.npmInstalled ? 'var(--dsh-ok)' : 'var(--dsh-err)'
                      }}
                    >
                      npm {desktopEnv?.npmInstalled ? `v${desktopEnv.npmVersion || '?'}` : '未检测到'}
                    </span>
                  </div>
                )}

                {isDesktop && desktopEnv && (!desktopEnv.nodeInstalled || warnPiRuntime) && (
                  <div
                    className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                    style={{
                      color: 'var(--dsh-warn)',
                      background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
                    }}
                  >
                    <WarningCircle size={14} className="shrink-0 mt-0.5" />
                    <span>
                      {!desktopEnv.nodeInstalled ? '未检测到可运行的 Node.js。' : nodeTooOld ? '本机 Host 需要 Node.js 22 或更高版本。' : ''}
                      Pi 1.11 和 1.12 需要 Node.js 22.19.0 或更高版本。建议安装 Node.js 24 LTS 后重启桌面端。
                    </span>
                  </div>
                )}
              </div>

              {/* Local Host Card */}
              {isDesktop && (
                <div className="space-y-1.5">
                  <div className="px-3 text-[12.5px] font-medium dsh-text-sec">本机 Host（pi-go-host）</div>
                  <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                          <span>Pi-Go Host</span>
                          <span
                            className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                            style={{
                              background: desktopEnv?.hostRunning
                                ? 'color-mix(in srgb, var(--dsh-ok) 14%, transparent)'
                                : desktopEnv?.hostInstalled
                                  ? 'color-mix(in srgb, var(--dsh-accent) 13%, transparent)'
                                  : 'var(--dsh-pill-bg)',
                              color: desktopEnv?.hostRunning
                                ? 'var(--dsh-ok)'
                                : desktopEnv?.hostInstalled
                                  ? 'var(--dsh-accent)'
                                  : 'var(--dsh-text-tertiary)'
                            }}
                          >
                            {desktopEnv?.hostRunning
                              ? `运行中${desktopEnv.hostPid ? ` · PID ${desktopEnv.hostPid}` : ''}`
                              : desktopEnv?.hostInstalled
                                ? `已安装${desktopEnv.hostVersion ? ` v${desktopEnv.hostVersion}` : ''}`
                                : '未安装'}
                          </span>
                        </div>
                        <div className="text-[11.5px] dsh-text-ter mt-1 break-all font-mono">
                          {desktopEnv?.hostPath
                            ? `${desktopEnv.hostManaged ? '托管安装 · ' : '系统 PATH · '}${desktopEnv.hostPath}`
                            : '桌面端已内置 Host，安装后可直接连接本机。远程使用时可在高级选项中配置 Relay。'}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        disabled={desktopHostBusy || desktopPiBusy || desktopEnv?.hostRunning || !desktopEnv?.nodeInstalled || nodeTooOld}
                        onClick={() => {
                          const source = hostFromRelay ? (hostDownloadRelay.trim() || relayUrl) : undefined;
                          if (hostFromRelay && !source) {
                            showToast('请先填写 Relay 地址');
                            return;
                          }
                          void installDesktopLocalHost({
                            relayUrl: source,
                            packageSpec: hostFromRelay ? undefined : desktopHostSpecDraft.trim() || undefined
                          });
                        }}
                        className="flex-1 min-w-[140px] h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable disabled:opacity-50"
                        style={{ background: 'var(--dsh-accent)' }}
                      >
                        <DownloadSimple size={14} className={desktopHostBusy ? 'animate-pulse' : ''} />
                        <span>
                          {desktopHostBusy
                            ? '正在处理 Host…'
                            : hostFromRelay ? '从 Relay 安装 Host'
                              : desktopHostSpecDraft.trim() ? '安装自定义 Host'
                              : desktopEnv?.hostInstalled ? '重新安装内置 Host' : '安装内置 Host'}
                        </span>
                      </button>

                      {desktopEnv?.hostInstalled && (
                        <button
                          type="button"
                          disabled={desktopHostBusy || pairingLocal || (!desktopEnv.hostRunning && (desktopPiBusy || nodeTooOld || !desktopEnv.nodeInstalled))}
                          onClick={() => {
                            if (desktopEnv.hostRunning) {
                              void stopDesktopLocalHost();
                            } else {
                              const parsedPort = Number(desktopHostPortDraft.trim() || savedLocalPort);
                              if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
                                showToast('监听端口必须是 1 到 65535 的整数');
                                return;
                              }
                              if (Boolean(desktopHostRelayDraft.trim()) !== Boolean(desktopHostSecretDraft.trim())) {
                                showToast('注册本机 Host 请同时填写 Relay 地址和 RELAY_SECRET。仅沿用已保存的配置时请将两项留空。');
                                return;
                              }
                              void startDesktopLocalHost({
                                relayUrl: desktopHostRelayDraft.trim() || undefined,
                                port: parsedPort,
                                relaySecret: desktopHostSecretDraft.trim() || undefined
                              });
                            }
                          }}
                          className="dsh-key-btn h-9 px-3.5 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
                          style={{
                            color: desktopEnv.hostRunning ? 'var(--dsh-err)' : 'var(--dsh-ok)',
                            background: desktopEnv.hostRunning
                              ? 'color-mix(in srgb, var(--dsh-err) 11%, transparent)'
                              : 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                          }}
                        >
                          {desktopEnv.hostRunning ? <Stop size={13} weight="fill" /> : <Play size={13} weight="fill" />}
                          <span>{desktopEnv.hostRunning ? '停止 Host' : '启动本机 Host'}</span>
                        </button>
                      )}
                      {desktopEnv?.hostRunning && platformBridge.pairLocalHost && (
                        <button
                          type="button"
                          disabled={desktopHostBusy || pairingLocal}
                          onClick={() => void connectLocalHost()}
                          className="flex-1 min-w-[120px] h-9 rounded-xl text-xs font-semibold pressable dsh-accent-btn disabled:opacity-50"
                        >
                          {pairingLocal ? '正在连接…' : '直连本机'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Local Pi Kernel Card */}
              {isDesktop && (
                <div className="space-y-1.5">
                  <div className="px-3 text-[12.5px] font-medium dsh-text-sec">本机 Pi 内核（pi-coding-agent）</div>
                  <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                          <span>Pi 内核</span>
                          <span
                            className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                            style={{
                              background: desktopEnv?.piUpdateAvailable
                                ? 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)'
                                : desktopEnv?.piInstalled
                                  ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                                  : 'var(--dsh-pill-bg)',
                              color: desktopEnv?.piUpdateAvailable
                                ? 'var(--dsh-accent)'
                                : desktopEnv?.piInstalled
                                  ? 'var(--dsh-ok)'
                                  : 'var(--dsh-text-tertiary)'
                            }}
                          >
                            {desktopEnv?.piInstalled
                              ? desktopEnv.piUpdateAvailable && desktopEnv.piLatestVersion
                                ? `v${desktopEnv.piVersion || '?'} → 可更新至 v${desktopEnv.piLatestVersion}`
                                : desktopEnv.piLatestVersion
                                  ? `v${desktopEnv.piVersion || '?'} · 已是最新`
                                  : `已安装 v${desktopEnv.piVersion || '?'}`
                              : desktopEnv?.piPath ? '无法启动，请检查 Node.js 或重新安装' : '未安装'}
                          </span>
                        </div>
                        <div className="text-[11.5px] dsh-text-ter mt-1 break-all font-mono">
                          {desktopEnv?.piPath
                            ? `${desktopEnv.piManaged ? '托管目录 · ' : '系统 PATH · '}${desktopEnv.piPath}`
                            : '默认免 sudo 安装到 ~/.pi-go/runtime/pi，启动本机 Host 时自动注入 PATH。'}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={desktopEnvLoading || desktopPiBusy}
                        onClick={() =>
                          void fetchDesktopEnvStatus({
                            checkLatest: true,
                            piPackage: desktopPiSpecDraft.trim() || undefined
                          })
                        }
                        className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                      >
                        <ArrowClockwise size={13} className={desktopEnvLoading ? 'animate-spin' : ''} />
                        <span>检查</span>
                      </button>
                    </div>

                    {(desktopPiBusy || !desktopEnv?.piInstalled || desktopEnv.piUpdateAvailable) && (
                      <div className="flex items-center gap-2 flex-wrap">
                        <button
                          type="button"
                          disabled={desktopPiBusy || desktopHostBusy || !desktopEnv?.npmInstalled}
                          onClick={() =>
                            void installOrUpdateDesktopPi({
                              packageSpec: desktopPiSpecDraft.trim() || `${DEFAULT_PI_PACKAGE}@latest`,
                              globalInstall: desktopPiGlobal
                            })
                          }
                          className="flex-1 h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable disabled:opacity-50"
                          style={{ background: 'var(--dsh-accent)' }}
                        >
                          {desktopEnv?.piInstalled ? (
                            <ArrowCircleUp size={15} weight="fill" className={desktopPiBusy ? 'animate-pulse' : ''} />
                          ) : (
                            <DownloadSimple size={14} className={desktopPiBusy ? 'animate-pulse' : ''} />
                          )}
                          <span>
                            {desktopPiBusy
                              ? '正在安装/更新 Pi 内核…'
                              : desktopEnv?.piInstalled && desktopEnv.piLatestVersion
                                ? `更新 Pi 内核至 v${desktopEnv.piLatestVersion}`
                                : desktopEnv?.piInstalled
                                  ? '更新 Pi 内核'
                                  : '一键安装 Pi 内核'}
                          </span>
                        </button>
                      </div>
                    )}

                    {/* Advanced options toggle */}
                    <button
                      type="button"
                      onClick={() => setDesktopAdvancedOpen((v) => !v)}
                      className="text-[11.5px] dsh-text-ter hover:underline inline-flex items-center gap-1"
                    >
                      <CaretRight size={11} className={`dsh-chevron ${desktopAdvancedOpen ? 'rotate-90' : ''}`} />
                      <span>高级安装与启动选项（内核包源 / 版本 / Relay 绑定）</span>
                    </button>

                    {desktopAdvancedOpen && (
                      <div className="space-y-2.5 pt-1 text-xs">
                        <div className="space-y-1">
                          <label className="dsh-text-sec font-medium">Pi 内核包与版本</label>
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={desktopPiSpecDraft}
                              onChange={(e) => setDesktopPiSpecDraft(e.target.value)}
                              placeholder={`${DEFAULT_PI_PACKAGE}@latest`}
                              className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                            <button
                              type="button"
                              disabled={desktopPiBusy || desktopHostBusy || !desktopEnv?.npmInstalled}
                              onClick={() =>
                                void installOrUpdateDesktopPi({
                                  packageSpec: desktopPiSpecDraft.trim() || `${DEFAULT_PI_PACKAGE}@latest`,
                                  globalInstall: desktopPiGlobal
                                })
                              }
                              className="dsh-key-btn h-8 px-2.5 text-xs font-medium shrink-0 disabled:opacity-50"
                            >
                              安装指定版本
                            </button>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setDesktopPiGlobal((v) => !v)}
                          className="w-full flex items-center justify-between gap-2 py-1 text-left"
                        >
                          <span className="dsh-text-sec">使用 npm 全局安装（-g，默认免 sudo 安装到用户托管目录）</span>
                          <ToggleSwitch on={desktopPiGlobal} />
                        </button>
                        <button type="button" onClick={() => setHostFromRelay(v => !v)}
                          className="w-full flex items-center justify-between gap-2 py-1 text-left">
                          <span className="dsh-text-sec">从自托管 Relay 安装 Host（未发布时使用内置包）</span>
                          <ToggleSwitch on={hostFromRelay} />
                        </button>
                        {hostFromRelay && (
                          <label className="block space-y-1">
                            <span className="dsh-text-sec font-medium">Host 下载地址（仅用于安装）</span>
                            <input
                              type="url"
                              value={hostDownloadRelay}
                              onChange={(e) => setHostDownloadRelay(e.target.value)}
                              placeholder={relayUrl || 'https://pi.example.com'}
                              className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                          </label>
                        )}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <label className="dsh-text-sec font-medium">本机 Host 监听端口</label>
                            <input
                              type="text"
                              value={desktopHostPortDraft}
                              onChange={(e) => setDesktopHostPortDraft(e.target.value)}
                              placeholder={String(savedLocalPort)}
                              className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="dsh-text-sec font-medium">自定义 npm 包名（留空使用内置 Host）</label>
                            <input
                              type="text"
                              disabled={hostFromRelay}
                              value={desktopHostSpecDraft}
                              onChange={(e) => setDesktopHostSpecDraft(e.target.value)}
                              placeholder="可选，使用已配置的 npm 源"
                              className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <div className="space-y-1">
                            <label className="dsh-text-sec font-medium">本机 Host 连接的 Relay 地址（可选）</label>
                            <input
                              type="text"
                              value={desktopHostRelayDraft}
                              onChange={(e) => setDesktopHostRelayDraft(e.target.value)}
                              placeholder="注册时填写 https://pi.example.com"
                              className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="dsh-text-sec font-medium">RELAY_SECRET（可选）</label>
                            <input
                              type="password"
                              value={desktopHostSecretDraft}
                              onChange={(e) => setDesktopHostSecretDraft(e.target.value)}
                              autoComplete="off"
                              placeholder="注册时填写，两项留空沿用原配置"
                              className="w-full rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Installation Log */}
              {desktopInstallLog && (
                <div className="dsh-glass-card rounded-[16px] p-3 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11.5px] font-medium dsh-text-sec">
                    <TerminalWindow size={13} />
                    <span>最近一次安装/更新输出</span>
                  </div>
                  <pre
                    className="text-[11px] font-mono dsh-text-sec whitespace-pre-wrap break-all max-h-40 overflow-y-auto quiet-scroll rounded-xl p-2.5 select-text"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  >
                    {desktopInstallLog}
                  </pre>
                </div>
              )}
            </div>
          )}

          {settingsPage === 'hosts' && (
            <>
              {isDesktop && (
                <button
                  type="button"
                  onClick={() => setSettingsPage('local-env')}
                  className="w-full dsh-glass-card rounded-[14px] px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
                      style={{ background: HUE.hosts.bg, color: HUE.hosts.fg }}
                    >
                      <Cpu size={17} />
                    </span>
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-medium truncate">本机 Host 与 Pi 内核管理</div>
                      <div className="text-[11.5px] dsh-text-ter truncate">
                        一键安装/启停本机 pi-go-host，安装或更新 Pi 内核
                      </div>
                    </div>
                  </div>
                  <CaretRight size={15} className="dsh-text-ter shrink-0" />
                </button>
              )}
              <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                {hosts.map((h, i) => {
                  const isCurrent = h.id === host?.id;
                  const statusColor =
                    h.status === 'online'
                      ? 'var(--dsh-ok)'
                      : h.status === 'connecting'
                        ? 'var(--dsh-brand-blue)'
                        : 'var(--dsh-text-tertiary)';
                  return (
                    <React.Fragment key={h.id}>
                      {i > 0 && <div className="dsh-settings-divider" />}
                      <button type="button" onClick={() => selectHost(h.id)} className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row">
                        <div className="flex items-center gap-2 min-w-0">
                          <Desktop size={20} className="dsh-text-sec shrink-0" />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusColor }} />
                              <span className="text-[13.5px] font-medium truncate">{h.name}</span>
                              {h.shortStatus && (
                                <span
                                  className="text-[10.5px] font-medium px-1.5 py-0.5 rounded-full shrink-0"
                                  style={{
                                    background: `color-mix(in srgb, ${statusColor} 13%, transparent)`,
                                    color: statusColor
                                  }}
                                >
                                  {h.shortStatus}
                                </span>
                              )}
                            </div>
                            <div className="text-xs dsh-text-ter truncate">{h.detail}</div>
                          </div>
                        </div>
                        <span className="text-xs font-medium shrink-0" style={{ color: isCurrent ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)' }}>
                          {isCurrent ? '当前' : '切换'}
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
              <button type="button" onClick={() => setActiveSheet('pair')} className="w-full h-12 rounded-full dsh-accent-btn text-sm font-semibold">
                ＋ 连接新主机（8 位码 / 扫码 / 链接）
              </button>
            </>
          )}

          {settingsPage === 'relay' && (
            <div className="space-y-3">
              <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
                <div className="text-xs font-semibold">新设备默认 Relay 地址</div>
                <input aria-label="新设备默认 Relay 地址" placeholder="https://pi.example.com" value={relayDraft} onChange={(e) => setRelayDraft(e.target.value)} className="w-full rounded-xl px-2.5 py-1.5 text-sm font-mono focus:outline-none" style={{ background: 'var(--dsh-pill-bg)' }} />
                <div className="flex items-center justify-between gap-2 text-xs dsh-text-ter">
                  <span>只用于新配对，已绑定主机保留各自的地址</span>
                  <span className="text-[11px] shrink-0 opacity-80">右上角保存</span>
                </div>
                {host && (
                  <div className="space-y-2 pt-3">
                    <label htmlFor="host-relay" className="text-xs font-semibold">{host.name} 的连接地址</label>
                    <input id="host-relay" value={hostRelayDraft} onChange={e => setHostRelayDraft(e.target.value)}
                      className="w-full rounded-xl px-2.5 py-1.5 text-sm font-mono" style={{ background: 'var(--dsh-pill-bg)' }} />
                    <div className="flex items-center justify-between gap-2 text-xs dsh-text-ter">
                      <span>连接并同步成功后才会保存新地址</span>
                      <button type="button" className="shrink-0 px-3 py-1.5 rounded-full dsh-accent-btn font-semibold"
                        onClick={() => {
                          const next = isLocalHostRoute(hostRelayDraft) ? hostRelayDraft : relayAddress(hostRelayDraft);
                          if (!next) {
                            showToast('请输入有效的 Relay 地址，例如 https://pi.example.com');
                            return;
                          }
                          void connectSavedHost(host.id, next);
                        }}>
                        {hostRelayDraft === host.relayUrl ? '重新连接' : '连接并保存'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Compact optional Relay Host Hub drawer (CLI/Agent primary, UI available on demand) */}
              <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setHubOpen((v) => !v)}
                  className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
                >
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-medium flex items-center gap-1.5">
                      <span>Relay Host 中枢（管理员）</span>
                      {hubSnap && (
                        <span
                          className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                          style={{
                            background: 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)',
                            color: 'var(--dsh-ok)'
                          }}
                        >
                          {hubSnap.hosts.length} 台在线
                        </span>
                      )}
                    </div>
                    <div className="text-[11.5px] dsh-text-ter truncate mt-0.5">
                      统一查看在线 Host、切换滚动更新策略或批量更新 Pi 内核（也支持 CLI 远程操作）
                    </div>
                  </div>
                  <CaretRight size={14} className={`dsh-chevron dsh-text-ter shrink-0 ${hubOpen ? 'rotate-90' : ''}`} />
                </button>

                {hubOpen && (
                  <div className="px-3 pb-3 pt-2 dsh-hair-t space-y-2.5">
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        value={hubSecret}
                        onChange={(e) => setHubSecret(e.target.value)}
                        placeholder="输入 RELAY_SECRET 解锁中枢管理"
                        className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      />
                      <button
                        type="button"
                        disabled={hubBusy}
                        onClick={() => void callRelayHub('/api/hub/status')}
                        className="h-8 px-3 rounded-xl text-xs font-semibold text-white shrink-0 pressable disabled:opacity-50"
                        style={{ background: 'var(--dsh-accent)' }}
                      >
                        {hubBusy ? '连接中…' : hubSnap ? '刷新' : '连接'}
                      </button>
                    </div>

                    {hubError && (
                      <div
                        className="text-xs rounded-xl px-2.5 py-1.5 flex items-start gap-1.5"
                        style={{
                          color: 'var(--dsh-err)',
                          background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
                        }}
                      >
                        <WarningCircle size={13} className="shrink-0 mt-0.5" />
                        <span className="break-all">{hubError}</span>
                      </div>
                    )}

                    {hubSnap && (
                      <div className="space-y-2.5 pt-1">
                        {/* Policy Controls */}
                        <div className="rounded-xl p-2.5 space-y-2" style={{ background: 'var(--dsh-pill-bg)' }}>
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium dsh-text-sec">Host 全局更新模式</span>
                            <div className="inline-flex items-center gap-1">
                              {(['auto', 'manual', 'paused'] as RelayHostUpdateMode[]).map((m) => {
                                const active = hubSnap.policy.hostUpdateMode === m;
                                const label = m === 'auto' ? '自动' : m === 'manual' ? '仅通知' : '暂停';
                                return (
                                  <button
                                    key={m}
                                    type="button"
                                    disabled={hubBusy}
                                    onClick={() =>
                                      void callRelayHub(
                                        '/api/hub/policy',
                                        { method: 'PATCH', body: { hostUpdateMode: m } },
                                        `已切换 Relay 更新模式：${label}`
                                      )
                                    }
                                    className="px-2 py-0.5 rounded-lg text-[11px] font-medium pressable"
                                    style={{
                                      background: active ? 'var(--dsh-accent)' : 'transparent',
                                      color: active ? '#fff' : 'var(--dsh-text-secondary)'
                                    }}
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium dsh-text-sec">集群调度策略</span>
                            <div className="inline-flex items-center gap-1">
                              {(['rolling', 'parallel'] as RelayRolloutStrategy[]).map((s) => {
                                const active = hubSnap.policy.rolloutStrategy === s;
                                const label = s === 'rolling' ? '逐台滚动' : '并行全量';
                                return (
                                  <button
                                    key={s}
                                    type="button"
                                    disabled={hubBusy}
                                    onClick={() =>
                                      void callRelayHub(
                                        '/api/hub/policy',
                                        { method: 'PATCH', body: { rolloutStrategy: s } },
                                        `已切换调度策略：${label}`
                                      )
                                    }
                                    className="px-2 py-0.5 rounded-lg text-[11px] font-medium pressable"
                                    style={{
                                      background: active ? 'var(--dsh-accent)' : 'transparent',
                                      color: active ? '#fff' : 'var(--dsh-text-secondary)'
                                    }}
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium dsh-text-sec">同 Relay 设备互通</span>
                            <div className="inline-flex items-center gap-1">
                              {([true, false] as const).map((enabled) => {
                                const active = (hubSnap.policy.fleetDeviceSync !== false) === enabled;
                                const label = enabled ? '开启' : '关闭';
                                return (
                                  <button
                                    key={String(enabled)}
                                    type="button"
                                    disabled={hubBusy}
                                    onClick={() =>
                                      void callRelayHub(
                                        '/api/hub/policy',
                                        { method: 'PATCH', body: { fleetDeviceSync: enabled } },
                                        enabled ? '已开启同 Relay 信任设备同步与发现' : '已关闭同 Relay 信任设备同步'
                                      )
                                    }
                                    className="px-2 py-0.5 rounded-lg text-[11px] font-medium pressable"
                                    style={{
                                      background: active ? 'var(--dsh-accent)' : 'transparent',
                                      color: active ? '#fff' : 'var(--dsh-text-secondary)'
                                    }}
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2 text-[11px] dsh-text-ter font-mono pt-0.5">
                            <span>
                              Host 包：{hubSnap.catalog.targets.host
                                ? `v${hubSnap.catalog.targets.host.version}/${hubSnap.catalog.targets.host.buildId}`
                                : '未发布'}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={hubBusy || !hubSnap.catalog.targets.host}
                                onClick={() =>
                                  void callRelayHub('/api/hub/rollout', { method: 'POST', body: {} }, '已触发 Host 滚动更新')
                                }
                                className="dsh-key-btn px-2 py-0.5 text-[11px] font-sans font-medium disabled:opacity-40"
                              >
                                推全量 Host
                              </button>
                              <button
                                type="button"
                                disabled={hubBusy || hubSnap.hosts.length === 0}
                                onClick={() =>
                                  void callRelayHub(
                                    '/api/hub/hosts/command',
                                    { method: 'POST', body: { command: { action: 'pi_update' } } },
                                    '已完成在线 Host Pi 内核批量更新'
                                  )
                                }
                                className="dsh-key-btn px-2 py-0.5 text-[11px] font-sans font-medium disabled:opacity-40"
                              >
                                全量升 Pi
                              </button>
                            </div>
                          </div>
                        </div>

                        {hubSnap.policy.pausedReleaseId && (
                          <div
                            className="text-xs rounded-xl px-2.5 py-2 flex items-center justify-between gap-2"
                            style={{
                              color: 'var(--dsh-warn)',
                              background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
                            }}
                          >
                            <span className="min-w-0">
                              熔断暂停：{hubSnap.policy.pausedReason || hubSnap.policy.pausedReleaseId}
                            </span>
                            <button
                              type="button"
                              disabled={hubBusy}
                              onClick={() =>
                                void callRelayHub(
                                  '/api/hub/rollout',
                                  { method: 'POST', body: { clearCircuitBreaker: true } },
                                  '已解除熔断并继续滚动推送'
                                )
                              }
                              className="dsh-key-btn px-2 py-1 text-[11px] shrink-0"
                            >
                              解除熔断
                            </button>
                          </div>
                        )}

                        {/* Online Hosts Fleet */}
                        <div className="space-y-1.5">
                          {hubSnap.hosts.length === 0 ? (
                            <div className="text-xs dsh-text-ter px-1">当前没有在线 Host 连接到该 Relay</div>
                          ) : (
                            hubSnap.hosts.map((h) => (
                              <div
                                key={h.hostId}
                                className="rounded-xl px-2.5 py-2 flex items-center justify-between gap-2"
                                style={{ background: 'var(--dsh-pill-bg)' }}
                              >
                                <div className="min-w-0">
                                  <div className="text-xs font-semibold truncate flex items-center gap-1.5">
                                    <span>{h.hostName}</span>
                                    <span className="font-mono text-[10.5px] dsh-text-ter">
                                      {h.telemetry ? `v${h.telemetry.hostVersion}/${h.telemetry.hostBuildId}` : '未知'}
                                    </span>
                                  </div>
                                  <div className="text-[11px] dsh-text-ter font-mono truncate mt-0.5">
                                    {h.telemetry
                                      ? `${h.telemetry.updateState} · Pi ${h.telemetry.piVersion || '?'} · 会话 ${h.telemetry.activeWorkerCount}`
                                      : '等待上报遥测…'}
                                  </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    disabled={hubBusy}
                                    onClick={() =>
                                      void callRelayHub(
                                        '/api/hub/hosts/command',
                                        {
                                          method: 'POST',
                                          body: {
                                            hostIds: [h.hostId],
                                            command: { action: 'host_check_update', applyIfAvailable: true }
                                          }
                                        },
                                        `已向 ${h.hostName} 下发更新检查`
                                      )
                                    }
                                    className="dsh-key-btn px-2 py-1 text-[11px]"
                                  >
                                    更新 Host
                                  </button>
                                  <button
                                    type="button"
                                    disabled={hubBusy}
                                    onClick={() =>
                                      void callRelayHub(
                                        '/api/hub/hosts/command',
                                        {
                                          method: 'POST',
                                          body: { hostIds: [h.hostId], command: { action: 'pi_update' } }
                                        },
                                        `已向 ${h.hostName} 下发 Pi 内核更新`
                                      )
                                    }
                                    className="dsh-key-btn px-2 py-1 text-[11px]"
                                  >
                                    升 Pi
                                  </button>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {settingsPage === 'devices' && (
            <div className="space-y-3">
              <div className="dsh-glass-card rounded-[14px] p-3 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-medium">同 Relay 信任设备自动同步</div>
                    <div className="text-xs dsh-text-ter mt-0.5 leading-relaxed">
                      开启后，配对任意一台同 Relay 主机即可自动发现并连接其他已开启同步的主机；吊销设备也会同步生效。
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={!connectedHostId || hostFleetSyncSaving}
                    onClick={() => void setHostFleetDeviceSync(!hostFleetDeviceSync)}
                    aria-label="开关同 Relay 信任设备自动同步"
                    className="pressable shrink-0 disabled:opacity-45"
                  >
                    <ToggleSwitch on={hostFleetDeviceSync} />
                  </button>
                </div>
                {connectedHostId && !relayFleetSyncEnabled && (
                  <div
                    className="text-xs rounded-xl px-2.5 py-1.5 flex items-start gap-1.5"
                    style={{
                      color: 'var(--dsh-warn)',
                      background: 'color-mix(in srgb, var(--dsh-warn) 11%, transparent)'
                    }}
                  >
                    <WarningCircle size={13} className="shrink-0 mt-0.5" />
                    <span>当前 Relay 管理员已全局关闭“同 Relay 设备互通”，本机同步暂未生效。</span>
                  </div>
                )}
              </div>

              <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                {trustedDevices.length === 0 ? (
                  <div className="px-3 py-4 text-xs dsh-text-ter text-center">
                    {connectedHostId ? '当前主机暂无已信任设备' : '连接宿主机后可查看与管理已信任设备'}
                  </div>
                ) : (
                  trustedDevices.map((d, i) => (
                    <React.Fragment key={d.id}>
                      {i > 0 && <div className="dsh-settings-divider" />}
                      <div className="px-3 py-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-[13.5px] font-medium truncate">{d.name}</div>
                          <div className="text-xs dsh-text-ter font-mono truncate">{d.platform} · {d.publicKey}</div>
                        </div>
                        {!d.name.includes('当前') && (
                          <button type="button" disabled={Boolean(revokingDevice)} onClick={() => void revokeDevice(d.id)} className="px-3 py-1.5 rounded-full text-xs font-medium shrink-0 pressable" style={{ background: 'color-mix(in srgb, var(--dsh-err) 12%, transparent)', color: 'var(--dsh-err)' }}>
                            {revokingDevice?.id === d.id ? '吊销中…' : '吊销'}
                          </button>
                        )}
                      </div>
                    </React.Fragment>
                  ))
                )}
              </div>
            </div>
          )}

          {settingsPage === 'plugins' && (
            <>
              <div className="space-y-1.5">
                <div className="px-3 text-[13px] font-medium dsh-text-sec">扩展插件</div>
                <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                  <div className="px-3 py-2.5 flex items-center justify-between gap-2.5">
                    <button
                      type="button"
                      onClick={() => setSettingsPage('plugin-magic-context')}
                      className="flex items-center gap-2.5 min-w-0 flex-1 text-left pressable"
                    >
                      <span
                        className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
                        style={{ background: HUE.plugins.bg, color: HUE.plugins.fg }}
                      >
                        <Brain size={19} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[14px] font-medium truncate">Magic Context</span>
                          <span
                            className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                            style={{
                              background: magicContextConfig?.installed
                                ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                                : 'var(--dsh-pill-bg)',
                              color: magicContextConfig?.installed ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
                            }}
                          >
                            {magicContextConfig?.installed ? '宿主机已安装' : '未检测到'}
                          </span>
                        </div>
                        <div className="text-[11.5px] dsh-text-ter truncate mt-0.5 font-mono">
                          {magicContextConfig?.historianModel
                            ? `摘要：${magicContextConfig.historianModel}${magicContextConfig.settings?.historian.twoPass ? ' · two_pass' : ''}`
                            : '点击配置 Historian、压缩策略、Dreamer、记忆检索与 JSONC'}
                        </div>
                      </div>
                    </button>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => togglePlugin('magicContext')}
                        aria-label="开关 Magic Context 插件"
                        className="pressable"
                      >
                        <ToggleSwitch on={Boolean(enabledPlugins.magicContext)} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setSettingsPage('plugin-magic-context')}
                        className="w-7 h-7 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] dsh-text-ter"
                        title="配置 Magic Context"
                      >
                        <CaretRight size={15} />
                      </button>
                    </div>
                  </div>
                </div>
                <div className="px-3 text-[11px] dsh-text-ter leading-relaxed">
                  启用 Magic Context 后，右侧概览将自动添加 Magic Context 组件，并替换对话详情中的原生「上下文」页签以展示实时{' '}
                  <span className="font-mono">/ctx-status</span> 状态。点击插件行可配置完整参数。
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="px-3 text-[13px] font-medium dsh-text-sec">对话详情页签</div>
                <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                  {[
                    { key: 'trajectory', name: '执行轨迹', desc: '步骤耗时与调用明细（内置）' },
                    {
                      key: 'context',
                      name: '上下文',
                      desc: enabledPlugins.magicContext
                        ? '已由 Magic Context 插件接管并展示 /ctx-status'
                        : '上下文窗口占用、压缩与轮次增长（内置）'
                    },
                    { key: 'changes', name: '代码改动 Diff', desc: '工作区文件增删与宽幅 Diff（内置）' },
                    { key: 'files', name: '工作区文件树', desc: '远端目录浏览与代码预览（内置）' },
                    { key: 'tree', name: 'Git 分支', desc: '查看与切换工作区 Git 分支及最近提交（内置）' },
                    { key: 'usage', name: '用量统计', desc: 'Token 累计消耗、缓存命中率与生成速率（内置）' }
                  ].map((p, i) => (
                    <React.Fragment key={p.key}>
                      {i > 0 && <div className="dsh-settings-divider" />}
                      <button
                        type="button"
                        onClick={() => togglePlugin(p.key)}
                        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable dsh-row"
                      >
                        <div className="min-w-0">
                          <div className="text-[13.5px] font-medium truncate">{p.name}</div>
                          <div className="text-xs dsh-text-ter truncate mt-0.5">{p.desc}</div>
                        </div>
                        <ToggleSwitch on={Boolean(enabledPlugins[p.key])} />
                      </button>
                    </React.Fragment>
                  ))}
                </div>
              </div>
            </>
          )}

          {settingsPage === 'plugin-magic-context' && (
            <MagicContextSettingsSubpage
              pluginUiEnabled={Boolean(enabledPlugins.magicContext)}
              onTogglePluginUi={() => togglePlugin('magicContext')}
              config={magicContextConfig}
              connected={Boolean(connectedHostId)}
              selectableModels={selectableProviderModels}
              onRefresh={fetchMagicContextConfig}
              onSave={updateMagicContextConfig}
              onShowToast={showToast}
              onHeaderSaveStateChange={setSubpageSaveState}
            />
          )}

          {settingsPage === 'title-summary' && (
            <>
              <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                <button
                  type="button"
                  onClick={() => {
                    const next = !titleSummaryEnabled;
                    setTitleSummaryEnabled(next);
                    if (next && !titleSummaryDraft.trim()) {
                      const fallback = pinnedModels[0]?.key || '';
                      if (fallback) setTitleSummaryDraft(fallback);
                    }
                  }}
                  className="w-full px-3 py-2.5 flex items-center justify-between gap-2 text-left pressable dsh-row"
                >
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold">自动总结新会话标题</div>
                    <div className="text-[11.5px] dsh-text-ter mt-0.5">
                      新会话发送首句提示词时在后台自动提炼简短标题
                    </div>
                  </div>
                  <ToggleSwitch on={titleSummaryEnabled} />
                </button>
              </div>

              <div className="space-y-1.5">
                <div className="px-3 text-[13px] font-medium dsh-text-sec">选择总结模型</div>
                <div className="dsh-glass-card rounded-[14px] p-3 space-y-2.5">
                  <div className="text-[11.5px] dsh-text-ter leading-relaxed">
                    推荐使用响应快的轻量或免费模型（如 <span className="font-mono">opencode-go/iceman-contributor-free</span>）。标题生成异步在宿主机执行，不会阻塞首轮对话流式输出。
                  </div>

                  {selectableProviderModels.length > 0 && (
                    <select
                      disabled={!titleSummaryEnabled}
                      value={selectableProviderModels.some((m) => m.key === titleSummaryDraft) ? titleSummaryDraft : ''}
                      onChange={(e) => {
                        if (e.target.value) setTitleSummaryDraft(e.target.value);
                      }}
                      className="w-full h-9 rounded-xl px-2.5 text-xs focus:outline-none disabled:opacity-50"
                      style={{ background: 'var(--dsh-pill-bg)' }}
                    >
                      <option value="">从已选模型中选择…</option>
                      {selectableProviderModels.map((m) => (
                        <option key={m.key} value={m.key}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  )}

                  <input
                    type="text"
                    disabled={!titleSummaryEnabled}
                    value={titleSummaryDraft}
                    onChange={(e) => setTitleSummaryDraft(e.target.value)}
                    placeholder="provider/model-id（如 opencode-go/iceman-contributor-free）"
                    className="w-full h-9 rounded-xl px-2.5 text-xs font-mono focus:outline-none disabled:opacity-50"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  />

                  <div className="flex items-center justify-between gap-2 pt-2 dsh-hair-t text-[11px] dsh-text-ter">
                    <span className="truncate">
                      当前生效：{titleSummaryModel ? <span className="font-mono">{titleSummaryModel}</span> : '未启用'}
                    </span>
                    <span className="shrink-0 opacity-80">修改后点击右上角保存</span>
                  </div>
                </div>
              </div>
            </>
          )}

          {settingsPage === 'pi-settings' && (
            <PiSettingsSubpage
              hostName={host?.name || piSettings?.hostName || '宿主机'}
              connected={Boolean(connectedHostId)}
              piSettings={piSettings}
              loading={piSettingsLoading}
              saving={piSettingsSaving}
              onRefresh={() => void fetchPiSettings()}
              onConnectHost={() => setActiveSheet('pair')}
              onSaveGlobal={updateGlobalPiSettings}
              onSaveHostOverride={updateHostPiOverride}
              onHeaderSaveStateChange={setSubpageSaveState}
            />
          )}

          {settingsPage === 'data' && (() => {
            const catColors: Record<string, string> = {
              sessions: 'var(--dsh-accent)',
              'pi-agent': 'var(--dsh-ok)',
              'magic-context': '#9B7BD8',
              'pigo-config': 'var(--dsh-warn)'
            };
            const totalBytes = diskUsage?.totalBytes ?? 0;

            return (
              <>
                {/* 1. Pi Disk Usage Breakdown */}
                <div className="space-y-1.5">
                  <div className="px-3 flex items-center justify-between text-[13px]">
                    <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
                      <HardDrives size={14} className="opacity-75" />
                      <span>Pi 磁盘占用</span>
                    </span>
                    {connectedHostId && (
                      <button
                        type="button"
                        disabled={diskUsageLoading}
                        onClick={() => void fetchDiskUsage()}
                        className="dsh-key-btn px-2 h-7 text-[11.5px] inline-flex items-center gap-1 disabled:opacity-50"
                        title="重新统计宿主机 Pi 磁盘占用"
                      >
                        <ArrowClockwise size={12} className={diskUsageLoading ? 'animate-spin' : ''} />
                        <span>刷新</span>
                      </button>
                    )}
                  </div>

                  <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                    {!connectedHostId ? (
                      <div className="px-4 py-6 text-center space-y-2">
                        <div className="text-xs dsh-text-ter">连接宿主机后可查看 Pi 会话、配置与扩展的实时磁盘占用</div>
                        <button
                          type="button"
                          onClick={() => setActiveSheet('pair')}
                          className="h-8 px-3.5 rounded-full text-xs font-medium pressable"
                          style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                        >
                          连接宿主机
                        </button>
                      </div>
                    ) : diskUsageLoading && !diskUsage ? (
                      <div className="px-4 py-6 flex items-center justify-center gap-2 text-xs dsh-text-ter">
                        <span className="quiet-arc" />
                        <span>正在统计宿主机 Pi 磁盘占用…</span>
                      </div>
                    ) : diskUsage ? (
                      <>
                        <div className="px-4 pt-3.5 pb-3 space-y-2.5">
                          <div className="flex items-baseline justify-between gap-2">
                            <div>
                              <div className="text-[22px] font-semibold tabular tracking-tight leading-none">
                                {fmtBytes(totalBytes)}
                              </div>
                              <div className="text-[11px] dsh-text-ter mt-1 tabular">
                                {diskUsage.sessionCount} 个会话 · {archivedChats.length} 个已归档
                              </div>
                            </div>
                            <span className="text-[11px] dsh-text-ter tabular">
                              {host?.name || '宿主机'}
                            </span>
                          </div>

                          {/* Proportional multi-segment storage bar */}
                          <div
                            className="h-[6px] rounded-full overflow-hidden flex gap-[2px]"
                            style={{ background: 'var(--dsh-pill-bg)' }}
                          >
                            {totalBytes > 0 &&
                              diskUsage.categories
                                .filter((c) => c.bytes > 0)
                                .map((c) => {
                                  const pct = Math.max(2, (c.bytes / totalBytes) * 100);
                                  return (
                                    <div
                                      key={c.key}
                                      title={`${c.label}：${fmtBytes(c.bytes)}`}
                                      className="h-full first:rounded-l-full last:rounded-r-full dsh-bar-fill"
                                      style={{
                                        width: `${pct}%`,
                                        background: catColors[c.key] || 'var(--dsh-accent)'
                                      }}
                                    />
                                  );
                                })}
                          </div>
                        </div>

                        <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

                        <div>
                          {diskUsage.categories.map((cat, idx) => (
                            <React.Fragment key={cat.key}>
                              {idx > 0 && (
                                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                              )}
                              <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <span
                                    className="w-2 h-2 rounded-full shrink-0"
                                    style={{ background: catColors[cat.key] || 'var(--dsh-accent)' }}
                                  />
                                  <div className="min-w-0">
                                    <div className="text-[13px] font-medium truncate">{cat.label}</div>
                                    <div className="text-[10.5px] font-mono dsh-text-ter truncate mt-0.5" title={cat.path}>
                                      {cat.path}
                                    </div>
                                  </div>
                                </div>
                                <div className="text-right shrink-0">
                                  <div className="text-[13px] font-medium tabular">{fmtBytes(cat.bytes)}</div>
                                  <div className="text-[10.5px] dsh-text-ter tabular">{cat.fileCount} 个文件</div>
                                </div>
                              </div>
                            </React.Fragment>
                          ))}
                        </div>
                      </>
                    ) : (
                      <div className="px-4 py-5 text-center text-xs dsh-text-ter">
                        暂未获取到宿主机磁盘信息，点击右上角刷新重试
                      </div>
                    )}
                  </div>
                </div>

                {/* 2. Archived Sessions Management */}
                <div className="space-y-1.5">
                  <div className="px-3 flex items-center justify-between gap-2 text-[13px]">
                    <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
                      <Archive size={14} className="opacity-75" />
                      <span>已归档会话 · {archivedChats.length}</span>
                    </span>
                    {archivedChats.length > 0 && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmClearArchived(false);
                            restoreAllArchivedChats();
                          }}
                          className="dsh-key-btn px-2 h-7 text-[11.5px] font-medium"
                        >
                          全部复原
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (confirmClearArchived) {
                              deleteAllArchivedChats();
                              setConfirmClearArchived(false);
                            } else {
                              setConfirmClearArchived(true);
                            }
                          }}
                          className="dsh-key-btn px-2 h-7 text-[11.5px] font-medium"
                          style={{
                            color: 'var(--dsh-err)',
                            background: confirmClearArchived
                              ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                              : undefined
                          }}
                        >
                          {confirmClearArchived ? '确认清空' : '清空'}
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                    {archivedChats.length === 0 ? (
                      <div className="px-5 py-7 text-center space-y-2">
                        <div
                          className="w-10 h-10 mx-auto rounded-xl flex items-center justify-center"
                          style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-tertiary)' }}
                        >
                          <Archive size={18} />
                        </div>
                        <div className="text-[13px] font-medium">暂无已归档会话</div>
                        <div className="text-xs dsh-text-ter leading-relaxed [text-wrap:balance]">
                          在左侧边栏点击会话右侧的归档图标可将对话移至此页，随时复原或永久删除以释放磁盘空间。
                        </div>
                      </div>
                    ) : (
                      <div>
                        {archivedChats.map((c, idx) => {
                          const ws = host?.workspaces.find((w) => w.id === c.wsId);
                          const confirming = confirmArchiveDeleteId === c.id;
                          return (
                            <React.Fragment key={c.id}>
                              {idx > 0 && (
                                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                              )}
                              <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                                <div className="min-w-0 flex-1">
                                  <div className="text-[13px] font-medium truncate">{c.title}</div>
                                  <div className="text-[11px] dsh-text-ter truncate mt-0.5 tabular">
                                    {ws ? ws.name : '未分组'}
                                    {c.sizeBytes ? ` · ${fmtBytes(c.sizeBytes)}` : ''}
                                    {c.group ? ` · ${c.group}` : ''}
                                  </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setConfirmArchiveDeleteId(null);
                                      setArchiveChat(c.id, false);
                                    }}
                                    className="dsh-key-btn h-7 px-2.5 text-[11.5px] font-medium inline-flex items-center gap-1"
                                    style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                    title="复原到左侧边栏"
                                  >
                                    <ArrowCounterClockwise size={12} />
                                    <span>复原</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (confirming) {
                                        deleteChat(c.id);
                                        setConfirmArchiveDeleteId(null);
                                      } else {
                                        setConfirmArchiveDeleteId(c.id);
                                      }
                                    }}
                                    className="dsh-key-btn h-7 px-2 text-[11.5px] font-medium inline-flex items-center gap-1"
                                    style={{
                                      color: 'var(--dsh-err)',
                                      background: confirming
                                        ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                                        : undefined
                                    }}
                                    title="永久删除会话文件"
                                  >
                                    <Trash size={12} />
                                    <span>{confirming ? '确认删除' : '删除'}</span>
                                  </button>
                                </div>
                              </div>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </>
            );
          })()}

          {settingsPage === 'about' && (() => {
            const platformLabel =
              clientUpdate.platform === 'desktop-tauri'
                ? '桌面端 (Tauri v2)'
                : clientUpdate.platform === 'mobile-capacitor'
                  ? '移动端 (Capacitor)'
                  : 'Web / PWA';

            const hostStateLabel: Record<string, string> = {
              disabled: '未启用（需配置签名公钥）',
              idle: '已是最新',
              checking: '检查中…',
              available: '发现新版本',
              downloading: '正在下载并验签…',
              staged: '新版本已就绪',
              waiting_idle: '已就绪 · 等待会话空闲后自动重启',
              restarting: '正在切换版本并重启…',
              error: '更新异常'
            };

            const clientActionLabel =
              clientUpdate.phase === 'native_required'
                ? clientUpdate.downloadUrl
                  ? '下载新版本安装包'
                  : '需要更新原生客户端'
                : clientUpdate.platform === 'desktop-tauri'
                  ? '点击安装并重启'
                  : clientUpdate.platform === 'mobile-capacitor'
                    ? '立即应用热更新'
                    : '刷新加载新版本';

            return (
              <div className="space-y-3">
                <div className="dsh-glass-card rounded-[16px] p-4 text-center space-y-2">
                  <PiGoLogo size={60} className="mx-auto drop-shadow-sm" />
                  <div className="text-lg font-bold">Pi-Go</div>
                  <div className="text-xs dsh-text-sec">Web · Mobile (Capacitor) · Desktop (Tauri v2) 统一客户端</div>
                  <div className="text-xs font-mono dsh-text-ter">
                    v{clientUpdate.currentVersion} ({clientUpdate.currentBuildId}) · {platformLabel}
                  </div>
                </div>

                {/* Client Update Card */}
                <div className="space-y-1.5">
                  <div className="px-3 text-[12.5px] font-medium dsh-text-sec">客户端更新（经由 Relay 分发）</div>
                  <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold">
                          {clientUpdate.phase === 'ready'
                            ? `新版本 v${clientUpdate.availableVersion} 已就绪`
                            : clientUpdate.phase === 'downloading'
                              ? `正在后台下载 v${clientUpdate.availableVersion} (${clientUpdate.progressPct ?? 0}%)`
                              : clientUpdate.phase === 'native_required'
                                ? `发现新版本 v${clientUpdate.availableVersion}（需升级原生壳）`
                                : clientUpdate.phase === 'checking'
                                  ? '正在向 Relay 检查更新…'
                                  : clientUpdate.phase === 'installing'
                                    ? '正在应用更新…'
                                    : clientUpdate.phase === 'error'
                                      ? '检查更新失败'
                                      : `当前版本 v${clientUpdate.currentVersion}`}
                        </div>
                        <div className="text-[11.5px] dsh-text-ter mt-0.5">
                          {clientUpdate.platform === 'desktop-tauri'
                            ? '桌面端检测到更新后会自动后台下载并校验 SHA-256，点击即可安装并重启。'
                            : clientUpdate.platform === 'mobile-capacitor'
                              ? '移动端支持从 Relay 热更新 Web 资源包（启动失败自动回滚）；原生壳升级时提供 APK/商店入口。'
                              : 'Web / PWA 端通过 Relay 的 /version.json 自动感知发版，点击刷新即可加载最新版本。'}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void checkClientUpdate({ silent: false })}
                        disabled={clientUpdate.phase === 'checking' || clientUpdate.phase === 'downloading'}
                        className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                      >
                        <ArrowClockwise
                          size={13}
                          className={clientUpdate.phase === 'checking' ? 'animate-spin' : ''}
                        />
                        <span>检查更新</span>
                      </button>
                    </div>

                    {clientUpdate.phase === 'downloading' && (
                      <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                        <div
                          className="h-full rounded-full transition-all"
                          style={{
                            width: `${clientUpdate.progressPct ?? 10}%`,
                            background: 'var(--dsh-accent)'
                          }}
                        />
                      </div>
                    )}

                    {clientUpdate.notes && (
                      <div
                        className="text-xs rounded-xl px-3 py-2 dsh-text-sec whitespace-pre-wrap"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      >
                        {clientUpdate.notes}
                      </div>
                    )}

                    {clientUpdate.lastError && (
                      <div
                        className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                        style={{
                          color: 'var(--dsh-err)',
                          background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
                        }}
                      >
                        <WarningCircle size={14} className="shrink-0 mt-0.5" />
                        <span className="break-all">{clientUpdate.lastError}</span>
                      </div>
                    )}

                    {(clientUpdate.phase === 'ready' || clientUpdate.phase === 'native_required') && (
                      <button
                        type="button"
                        onClick={() => void applyClientUpdate()}
                        className="w-full h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable"
                        style={{ background: 'var(--dsh-accent)' }}
                      >
                        {clientUpdate.phase === 'native_required' ? (
                          <ArrowCircleDown size={15} />
                        ) : (
                          <ArrowCircleUp size={15} weight="fill" />
                        )}
                        <span>{clientActionLabel}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Host Daemon Self-Update Card */}
                <div className="space-y-1.5">
                  <div className="px-3 text-[12.5px] font-medium dsh-text-sec">宿主机 Host 自动更新</div>
                  <div className="dsh-glass-card rounded-[16px] overflow-hidden">
                    {!connectedHostId || !hostUpdate ? (
                      <div className="p-3.5 text-xs dsh-text-ter">
                        {connectedHostId ? '正在读取宿主机更新状态…' : '连接宿主机后可查看并管理 Host 自动更新'}
                      </div>
                    ) : (
                      <>
                        <div className="p-3.5 space-y-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                                <span>
                                  Host v{hostUpdate.currentVersion} ({hostUpdate.currentBuildId})
                                </span>
                                <span
                                  className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                                  style={{
                                    background:
                                      hostUpdate.state === 'error'
                                        ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                                        : hostUpdate.state === 'staged' || hostUpdate.state === 'waiting_idle'
                                          ? 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)'
                                          : 'var(--dsh-pill-bg)',
                                    color:
                                      hostUpdate.state === 'error'
                                        ? 'var(--dsh-err)'
                                        : hostUpdate.state === 'staged' || hostUpdate.state === 'waiting_idle'
                                          ? 'var(--dsh-accent)'
                                          : 'var(--dsh-text-sec)'
                                  }}
                                >
                                  {hostStateLabel[hostUpdate.state] ?? hostUpdate.state}
                                </span>
                              </div>
                              <div className="text-[11.5px] dsh-text-ter mt-1 flex items-center gap-2 flex-wrap">
                                <span className="inline-flex items-center gap-1">
                                  <ShieldCheck size={13} />
                                  {hostUpdate.trustMode === 'signed'
                                    ? `离线验签公钥：${hostUpdate.trustedPublicKeysCount} 把`
                                    : 'Relay 直信模式（SHA-256 校验）'}
                                </span>
                                <span>·</span>
                                <span>
                                  {hostUpdate.managedBySupervisor ? 'Supervisor 托管（支持自动切换回滚）' : '单进程模式（需以 supervisor 运行以自动重启）'}
                                </span>
                                {hostUpdate.relayManaged && (
                                  <>
                                    <span>·</span>
                                    <span>
                                      Relay 中枢策略：
                                      {hostUpdate.relayPolicyMode === 'paused'
                                        ? '已暂停'
                                        : hostUpdate.relayPolicyMode === 'manual'
                                          ? '仅通知'
                                          : '自动调度'}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => void checkHostUpdate(false)}
                              disabled={hostUpdate.state === 'checking' || hostUpdate.state === 'downloading'}
                              className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                            >
                              <ArrowClockwise
                                size={13}
                                className={hostUpdate.state === 'checking' ? 'animate-spin' : ''}
                              />
                              <span>检查</span>
                            </button>
                          </div>

                          {hostUpdate.rollbackFrom && (
                            <div
                              className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                              style={{
                                color: 'var(--dsh-warn)',
                                background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
                              }}
                            >
                              <WarningCircle size={14} className="shrink-0 mt-0.5" />
                              <span>
                                版本 <code className="font-mono">{hostUpdate.rollbackFrom}</code> 上次启动失败，Supervisor 已自动回滚至当前稳定版本。
                              </span>
                            </div>
                          )}

                          {hostUpdate.lastError && (
                            <div
                              className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                              style={{
                                color: 'var(--dsh-err)',
                                background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
                              }}
                            >
                              <WarningCircle size={14} className="shrink-0 mt-0.5" />
                              <span className="break-all">{hostUpdate.lastError}</span>
                            </div>
                          )}

                          {hostUpdate.managedBySupervisor && (hostUpdate.state === 'staged' ||
                            hostUpdate.state === 'waiting_idle' ||
                            hostUpdate.state === 'available') && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void applyHostUpdate(hostUpdate.state === 'waiting_idle')}
                                className="flex-1 h-8 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable"
                                style={{ background: 'var(--dsh-accent)' }}
                              >
                                <ArrowCircleUp size={14} weight="fill" />
                                <span>
                                  {hostUpdate.state === 'waiting_idle'
                                    ? `强制立即切换至 v${hostUpdate.stagedVersion}`
                                    : `立即应用 v${hostUpdate.stagedVersion || hostUpdate.availableVersion} 并重启`}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="dsh-settings-divider" />
                        {hostUpdate.relayManaged ? (
                          <button
                            type="button"
                            onClick={() => {
                              setHubOpen(true);
                              setSettingsPage('relay');
                            }}
                            className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
                          >
                            <div className="min-w-0">
                              <div className="text-[13px] font-medium">由 Relay 中枢统一调度</div>
                              <div className="text-[11px] dsh-text-ter mt-0.5">
                                当前更新模式与滚动策略由 Relay 统一控制（可通过 CLI 或点击进入 Relay 中枢管理）
                              </div>
                            </div>
                            <CaretRight size={15} className="dsh-text-ter shrink-0" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void setHostAutoUpdate(!hostUpdate.autoUpdate)}
                            className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
                          >
                            <div className="min-w-0">
                              <div className="text-[13px] font-medium">空闲时自动更新宿主机</div>
                              <div className="text-[11px] dsh-text-ter mt-0.5">
                                收到 Relay 更新后在所有 Pi 会话空闲时自动切换重启（启动失败自动回滚）
                              </div>
                            </div>
                            <ToggleSwitch on={hostUpdate.autoUpdate} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Connected Host Pi Kernel Card */}
                <div className="space-y-1.5">
                  <div className="px-3 text-[12.5px] font-medium dsh-text-sec">宿主机 Pi 内核</div>
                  <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-2.5">
                    {!connectedHostId ? (
                      <div className="text-xs dsh-text-ter">连接宿主机后可查看并管理宿主机 Pi 内核版本</div>
                    ) : (
                      <>
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                              <span>
                                Pi {hostPiInfo?.currentVersion ? `v${hostPiInfo.currentVersion}` : hostPiInfo?.installed ? '已安装' : hostPiLoading ? '检测中…' : '未检测到'}
                              </span>
                              {hostPiInfo?.updateAvailable && hostPiInfo.latestVersion ? (
                                <span
                                  className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                                  style={{
                                    background: 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)',
                                    color: 'var(--dsh-accent)'
                                  }}
                                >
                                  可更新至 v{hostPiInfo.latestVersion}
                                </span>
                              ) : hostPiInfo?.installed && hostPiInfo.updateAvailable === false ? (
                                <span
                                  className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                                  style={{
                                    background: 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)',
                                    color: 'var(--dsh-ok)'
                                  }}
                                >
                                  已是最新
                                </span>
                              ) : hostPiLoading ? (
                                <span
                                  className="text-[10.5px] font-medium px-2 py-0.5 rounded-full"
                                  style={{
                                    background: 'var(--dsh-pill-bg)',
                                    color: 'var(--dsh-text-sec)'
                                  }}
                                >
                                  检查中…
                                </span>
                              ) : null}
                            </div>
                            <div className="text-[11.5px] dsh-text-ter mt-0.5 break-all font-mono">
                              {hostPiInfo?.binaryPath
                                ? `${hostPiInfo.managed ? '宿主机持久化托管 · ' : '系统路径 · '}${hostPiInfo.binaryPath}`
                                : `包源：${hostPiInfo?.packageName || DEFAULT_PI_PACKAGE}`}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={hostPiLoading || hostPiUpdating}
                            onClick={() =>
                              void fetchHostPiInfo({
                                checkLatest: true,
                                packageName: hostPiSpecDraft.trim() || undefined
                              })
                            }
                            className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
                          >
                            <ArrowClockwise size={13} className={hostPiLoading ? 'animate-spin' : ''} />
                            <span>检查</span>
                          </button>
                        </div>

                        {(hostPiUpdating || (hostPiInfo && (!hostPiInfo.installed || hostPiInfo.updateAvailable))) && (
                          <button
                            type="button"
                            disabled={hostPiUpdating}
                            onClick={() => void updateHostPi(hostPiSpecDraft.trim() || undefined)}
                            className="w-full h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable disabled:opacity-50"
                            style={{ background: 'var(--dsh-accent)' }}
                          >
                            {hostPiInfo?.installed ? (
                              <ArrowCircleUp size={15} weight="fill" className={hostPiUpdating ? 'animate-pulse' : ''} />
                            ) : (
                              <DownloadSimple size={14} className={hostPiUpdating ? 'animate-pulse' : ''} />
                            )}
                            <span>
                              {hostPiUpdating
                                ? '正在更新 Pi 内核…'
                                : !hostPiInfo?.installed
                                  ? '一键安装 Pi 内核'
                                  : hostPiInfo.latestVersion
                                    ? `更新 Pi 内核至 v${hostPiInfo.latestVersion}`
                                    : '更新 Pi 内核'}
                            </span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => setHostPiAdvancedOpen((v) => !v)}
                          className="text-[11.5px] dsh-text-ter hover:underline inline-flex items-center gap-1"
                        >
                          <CaretRight size={11} className={`dsh-chevron ${hostPiAdvancedOpen ? 'rotate-90' : ''}`} />
                          <span>自定义包源 / 指定版本</span>
                        </button>

                        {hostPiAdvancedOpen && (
                          <div className="flex items-center gap-2">
                            <input
                              type="text"
                              value={hostPiSpecDraft}
                              onChange={(e) => setHostPiSpecDraft(e.target.value)}
                              placeholder={`${DEFAULT_PI_PACKAGE}@latest`}
                              className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none"
                              style={{ background: 'var(--dsh-pill-bg)' }}
                            />
                            <button
                              type="button"
                              disabled={hostPiUpdating}
                              onClick={() => void updateHostPi(hostPiSpecDraft.trim() || undefined)}
                              className="dsh-key-btn h-8 px-2.5 text-xs font-medium shrink-0 disabled:opacity-50"
                            >
                              {hostPiUpdating ? '安装中…' : '安装指定版本'}
                            </button>
                          </div>
                        )}

                        {hostPiInfo?.error && (
                          <div
                            className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5"
                            style={{
                              color: 'var(--dsh-err)',
                              background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)'
                            }}
                          >
                            <WarningCircle size={14} className="shrink-0 mt-0.5" />
                            <span className="break-all">{hostPiInfo.error}</span>
                          </div>
                        )}

                        {hostPiOutput && (
                          <pre
                            className="text-[11px] font-mono dsh-text-sec whitespace-pre-wrap break-all max-h-32 overflow-y-auto quiet-scroll rounded-xl p-2 select-text"
                            style={{ background: 'var(--dsh-pill-bg)' }}
                          >
                            {hostPiOutput}
                          </pre>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}
        </fieldset>
      </div>

      {unsavedConfirmOpen && activeSaveState && (
        <div
          className="dsh-modal-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3"
          style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
          onClick={() => {
            if (!confirmSaving) setUnsavedConfirmOpen(false);
          }}
        >
          <div
            className="dsh-modal-sheet dsh-composer rounded-[20px] w-full max-w-[380px] p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="settings-unsaved-title"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <WarningCircle size={18} weight="fill" className="shrink-0" style={{ color: 'var(--dsh-warn)' }} />
                <span id="settings-unsaved-title" className="text-[14.5px] font-semibold truncate">
                  有未保存的更改
                </span>
              </div>
              <button
                type="button"
                disabled={confirmSaving}
                onClick={() => setUnsavedConfirmOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center pressable disabled:opacity-45 shrink-0"
                style={{ background: 'var(--dsh-pill-bg)' }}
                aria-label="继续编辑"
              >
                <X size={14} />
              </button>
            </div>
            <div className="text-[12.5px] dsh-text-sec leading-relaxed">
              「{PAGE_TITLES[settingsPage] || '当前页面'}」还有未保存的修改，返回上一级前是否保存？
            </div>
            {activeSaveState.disabled && (
              <div
                className="text-[11.5px] rounded-xl px-2.5 py-1.5"
                style={{
                  color: 'var(--dsh-warn)',
                  background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)'
                }}
              >
                当前存在校验错误或未连接宿主机，暂无法保存；可继续编辑或放弃更改。
              </div>
            )}
            <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
              <button
                type="button"
                disabled={confirmSaving}
                onClick={() => setUnsavedConfirmOpen(false)}
                className="h-8 px-3 rounded-full text-xs font-medium dsh-text-sec pressable disabled:opacity-50"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                继续编辑
              </button>
              <button
                type="button"
                disabled={confirmSaving}
                onClick={() => {
                  activeSaveState.onRevert?.();
                  performBack();
                }}
                className="h-8 px-3 rounded-full text-xs font-medium pressable disabled:opacity-50"
                style={{
                  background: 'color-mix(in srgb, var(--dsh-err) 12%, transparent)',
                  color: 'var(--dsh-err)'
                }}
              >
                放弃更改
              </button>
              <button
                type="button"
                disabled={confirmSaving || activeSaveState.saving || Boolean(activeSaveState.disabled)}
                onClick={() => {
                  void (async () => {
                    setConfirmSaving(true);
                    try {
                      const ok = await activeSaveState.onSave();
                      if (ok) {
                        performBack();
                      } else {
                        setUnsavedConfirmOpen(false);
                      }
                    } finally {
                      setConfirmSaving(false);
                    }
                  })();
                }}
                className="h-8 px-3.5 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center gap-1.5 pressable disabled:opacity-50"
              >
                {confirmSaving && (
                  <span
                    className="quiet-arc"
                    style={{
                      width: 12,
                      height: 12,
                      borderColor: 'color-mix(in srgb, currentColor 28%, transparent)',
                      borderTopColor: 'currentColor'
                    }}
                  />
                )}
                <span>{confirmSaving ? '保存中…' : '保存并返回'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
