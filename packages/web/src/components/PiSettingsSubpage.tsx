import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  CloudArrowUp,
  Desktop,
  PuzzlePiece,
  ShieldCheck,
  SlidersHorizontal,
  TerminalWindow,
  WarningCircle
} from '@phosphor-icons/react';
import {
  arePiRuntimeProfilesEqual,
  clonePiRuntimeProfile,
  DEFAULT_PI_RUNTIME_PROFILE,
  normalizePiRuntimeProfile,
  type PiBuiltinExtensionName,
  type PiBuiltinToolName,
  type PiCacheWarmingMode,
  type PiCodemodeMode,
  type PiProjectTrustMode,
  type PiQueueMode,
  type PiRuntimeProfile,
  type PiSettingsState,
  type PiTransportMode
} from '@pi-go/protocol';
import type { SettingsHeaderSaveState } from './settingsSave';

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

interface ToolMeta {
  id: PiBuiltinToolName;
  label: string;
  desc: string;
  badge?: string;
  windowsOnly?: boolean;
}

const TOOL_ITEMS: ToolMeta[] = [
  { id: 'read', label: '读取文件', desc: '查看工作区文件内容与代码上下文', badge: '默认' },
  { id: 'bash', label: 'Shell 命令', desc: '在工作区执行终端命令、构建与测试', badge: '默认' },
  { id: 'edit', label: '局部编辑', desc: '精确查找替换修改现有文件', badge: '默认' },
  { id: 'write', label: '写入文件', desc: '创建新文件或覆写已有文件', badge: '默认' },
  { id: 'grep', label: '内容搜索', desc: '按关键词或正则搜索文件内容（只读）' },
  { id: 'find', label: '文件查找', desc: '按通配符检索工作区文件路径（只读）' },
  { id: 'ls', label: '目录列表', desc: '列出指定目录下的文件与子目录（只读）' },
  { id: 'codemode', label: 'CodeMode', desc: '通过脚本批量编排与调用工具', badge: '扩展' },
  { id: 'tool_search', label: 'Tool Search', desc: '大规模工具场景下按需检索工具定义', badge: '扩展' },
  { id: 'powershell', label: 'PowerShell', desc: '在 Windows 宿主机执行 PowerShell 命令', windowsOnly: true }
];

const BUILTIN_EXT_ITEMS: Array<{ id: PiBuiltinExtensionName; label: string; desc: string }> = [
  { id: 'mcp', label: 'MCP 服务器支持', desc: '连接并暴露配置的 MCP 工具与资源' },
  { id: 'codemode', label: 'CodeMode 扩展', desc: '启用内置脚本化工具调用运行时' },
  { id: 'tool-search', label: 'Tool Search 扩展', desc: '启用内置工具动态索引与按需加载' },
  { id: 'llama.cpp', label: 'llama.cpp 本地发现', desc: '自动发现本机或局域网 llama.cpp 模型服务' }
];

const STANDARD_TOOLS: PiBuiltinToolName[] = ['read', 'bash', 'edit', 'write'];
const READONLY_TOOLS: PiBuiltinToolName[] = ['read', 'grep', 'find', 'ls'];
const ALL_UNIX_TOOLS: PiBuiltinToolName[] = [
  'read',
  'bash',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
  'codemode',
  'tool_search'
];

function parseExcludeInput(raw: string): string[] {
  return raw
    .split(/[,，\n\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function SegmentedRow<T extends string>({
  label,
  desc,
  value,
  options,
  disabled,
  onChange
}: {
  label: string;
  desc?: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <div className="px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{label}</div>
        {desc && <div className="text-[11px] dsh-text-ter mt-0.5">{desc}</div>}
      </div>
      <div
        className="p-0.5 rounded-full inline-flex items-center gap-0.5 shrink-0"
        style={{ background: 'var(--dsh-pill-bg)' }}
      >
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              disabled={disabled}
              onClick={() => onChange(opt.value)}
              className="px-2.5 py-1 rounded-full text-[11px] font-medium pressable whitespace-nowrap disabled:opacity-50"
              style={{
                background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface PiSettingsSubpageProps {
  hostName: string;
  connected: boolean;
  piSettings: PiSettingsState | null;
  loading: boolean;
  saving: boolean;
  onRefresh: () => void;
  onConnectHost: () => void;
  onSaveGlobal: (profile: PiRuntimeProfile) => Promise<unknown>;
  onSaveHostOverride: (overrideEnabled: boolean, profile?: PiRuntimeProfile | null) => Promise<unknown>;
  onHeaderSaveStateChange?: (state: SettingsHeaderSaveState | null) => void;
}

export function PiSettingsSubpage({
  hostName,
  connected,
  piSettings,
  loading,
  saving,
  onRefresh,
  onConnectHost,
  onSaveGlobal,
  onSaveHostOverride,
  onHeaderSaveStateChange
}: PiSettingsSubpageProps) {
  const [scope, setScope] = useState<'global' | 'host'>('global');
  const initializedHostRef = useRef<string | null>(null);

  const serverGlobal = useMemo(
    () => normalizePiRuntimeProfile(piSettings?.globalDefaults?.profile ?? DEFAULT_PI_RUNTIME_PROFILE),
    [piSettings?.globalDefaults?.profile]
  );
  const serverHost = useMemo(
    () => normalizePiRuntimeProfile(piSettings?.hostOverride ?? serverGlobal),
    [piSettings?.hostOverride, serverGlobal]
  );

  const [globalDraft, setGlobalDraft] = useState<PiRuntimeProfile>(() => clonePiRuntimeProfile(serverGlobal));
  const [hostDraft, setHostDraft] = useState<PiRuntimeProfile>(() => clonePiRuntimeProfile(serverHost));
  const [globalExcludeInput, setGlobalExcludeInput] = useState(() => serverGlobal.excludeTools.join(', '));
  const [hostExcludeInput, setHostExcludeInput] = useState(() => serverHost.excludeTools.join(', '));

  // Choose initial tab once per connected host (if host already overrides, land on host tab)
  useEffect(() => {
    if (!piSettings) return;
    if (initializedHostRef.current !== piSettings.hostId) {
      initializedHostRef.current = piSettings.hostId;
      setScope(piSettings.overrideEnabled ? 'host' : 'global');
    }
  }, [piSettings]);

  // Sync drafts whenever authoritative server state changes
  useEffect(() => {
    if (!piSettings) return;
    setGlobalDraft(clonePiRuntimeProfile(serverGlobal));
    setGlobalExcludeInput(serverGlobal.excludeTools.join(', '));
  }, [piSettings?.hostId, piSettings?.globalDefaults?.revision, piSettings?.globalDefaults?.updatedAt, serverGlobal]);

  useEffect(() => {
    if (!piSettings) return;
    setHostDraft(clonePiRuntimeProfile(serverHost));
    setHostExcludeInput(serverHost.excludeTools.join(', '));
  }, [piSettings?.hostId, piSettings?.overrideEnabled, serverHost]);

  const isHostScope = scope === 'host';
  const draft = isHostScope ? hostDraft : globalDraft;
  const excludeInput = isHostScope ? hostExcludeInput : globalExcludeInput;
  const setDraft = isHostScope ? setHostDraft : setGlobalDraft;
  const setExcludeInput = isHostScope ? setHostExcludeInput : setGlobalExcludeInput;
  const serverBaseline = isHostScope ? serverHost : serverGlobal;

  const isHostInheriting = Boolean(piSettings) && isHostScope && !piSettings!.overrideEnabled;
  const controlsDisabled = saving || isHostInheriting;
  const effectiveDraft = useMemo(
    () =>
      normalizePiRuntimeProfile({
        ...draft,
        excludeTools: parseExcludeInput(excludeInput)
      }),
    [draft, excludeInput]
  );
  const isDirty = Boolean(connected && piSettings && !isHostInheriting && !arePiRuntimeProfilesEqual(effectiveDraft, serverBaseline));

  const handleSave = async (): Promise<boolean> => {
    if (!connected || !piSettings || isHostInheriting) return false;
    const finalProfile = normalizePiRuntimeProfile({
      ...draft,
      excludeTools: parseExcludeInput(excludeInput)
    });
    const res = isHostScope ? await onSaveHostOverride(true, finalProfile) : await onSaveGlobal(finalProfile);
    return Boolean(res);
  };

  const headerVisible = Boolean(connected && piSettings && !isHostInheriting);
  const saveActionRef = useRef<() => Promise<boolean>>(async () => false);
  const revertActionRef = useRef<() => void>(() => {});
  saveActionRef.current = handleSave;
  revertActionRef.current = () => {
    setDraft(clonePiRuntimeProfile(serverBaseline));
    setExcludeInput(serverBaseline.excludeTools.join(', '));
  };

  useEffect(() => {
    onHeaderSaveStateChange?.({
      visible: headerVisible,
      dirty: isDirty,
      saving,
      disabled: controlsDisabled,
      label: isHostScope ? '保存' : piSettings?.relaySynced ? '保存并同步' : '保存',
      onSave: () => saveActionRef.current(),
      onRevert: () => revertActionRef.current()
    });
  }, [onHeaderSaveStateChange, headerVisible, isDirty, saving, controlsDisabled, isHostScope, piSettings?.relaySynced]);

  useEffect(() => () => onHeaderSaveStateChange?.(null), [onHeaderSaveStateChange]);

  if (!connected) {
    return (
      <div className="dsh-glass-card rounded-[16px] p-6 text-center space-y-2.5">
        <div className="text-[13.5px] font-semibold">未连接到宿主机</div>
        <div className="text-xs dsh-text-ter leading-relaxed">
          连接宿主机后，可统一配置所有宿主机的默认 Pi 开关与工具集，也可为单台宿主机开启独立覆盖。
        </div>
        <button
          type="button"
          onClick={onConnectHost}
          className="h-9 px-4 rounded-full dsh-accent-btn text-xs font-semibold"
        >
          连接宿主机
        </button>
      </div>
    );
  }

  if (!piSettings && loading) {
    return (
      <div className="dsh-glass-card rounded-[16px] p-6 flex items-center justify-center gap-2 text-xs dsh-text-ter">
        <span className="quiet-arc" />
        <span>正在读取宿主机 Pi 配置…</span>
      </div>
    );
  }

  if (!piSettings) {
    return (
      <div className="dsh-glass-card rounded-[16px] p-6 text-center space-y-2.5">
        <div className="text-xs dsh-text-ter">暂未获取到宿主机 Pi 配置（请确认宿主机已升级至最新版本）</div>
        <button
          type="button"
          onClick={onRefresh}
          className="dsh-key-btn h-8 px-3 text-xs font-medium inline-flex items-center gap-1.5"
        >
          <ArrowClockwise size={13} />
          <span>重新读取</span>
        </button>
      </div>
    );
  }

  const updateDraft = (updater: (prev: PiRuntimeProfile) => PiRuntimeProfile) => {
    if (controlsDisabled) return;
    setDraft((prev) => normalizePiRuntimeProfile(updater(clonePiRuntimeProfile(prev))));
  };

  const toggleTool = (tool: PiBuiltinToolName) => {
    updateDraft((prev) => {
      const has = prev.enabledTools.includes(tool);
      return {
        ...prev,
        enabledTools: has ? prev.enabledTools.filter((t) => t !== tool) : [...prev.enabledTools, tool]
      };
    });
  };

  const applyToolPreset = (tools: PiBuiltinToolName[]) => {
    updateDraft((prev) => ({ ...prev, toolsEnabled: true, enabledTools: [...tools] }));
  };

  const visibleTools = TOOL_ITEMS.filter(
    (t) => !t.windowsOnly || piSettings.platform === 'win32' || draft.enabledTools.includes(t.id)
  );

  const handleToggleHostOverride = async () => {
    if (saving) return;
    const nextEnabled = !piSettings.overrideEnabled;
    if (nextEnabled) {
      const seed = piSettings.hostOverride
        ? clonePiRuntimeProfile(piSettings.hostOverride)
        : clonePiRuntimeProfile(serverGlobal);
      setHostDraft(seed);
      setHostExcludeInput(seed.excludeTools.join(', '));
      await onSaveHostOverride(true, seed);
    } else {
      await onSaveHostOverride(false);
    }
  };

  const fmtUpdated = (iso?: string) => {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
      return new Date(ts).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return '';
    }
  };

  return (
    <div className="space-y-3.5 pb-4">
      {/* Top Scope Switcher: All Hosts Default vs Current Host Override */}
      <div
        className="p-1 rounded-[14px] grid grid-cols-2 gap-1"
        style={{ background: 'var(--dsh-pill-bg)' }}
      >
        <button
          type="button"
          onClick={() => setScope('global')}
          className="h-9 px-2.5 rounded-[11px] text-xs font-semibold inline-flex items-center justify-center gap-1.5 pressable"
          style={{
            background: !isHostScope ? 'var(--dsh-glass-strong)' : 'transparent',
            color: !isHostScope ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)',
            boxShadow: !isHostScope ? '0 1px 3px rgba(0,0,0,0.06)' : undefined
          }}
        >
          <CloudArrowUp size={14} className="shrink-0" />
          <span className="truncate">所有宿主机默认</span>
        </button>
        <button
          type="button"
          onClick={() => setScope('host')}
          className="h-9 px-2.5 rounded-[11px] text-xs font-semibold inline-flex items-center justify-center gap-1.5 pressable"
          style={{
            background: isHostScope ? 'var(--dsh-glass-strong)' : 'transparent',
            color: isHostScope ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)',
            boxShadow: isHostScope ? '0 1px 3px rgba(0,0,0,0.06)' : undefined
          }}
        >
          <Desktop size={14} className="shrink-0" />
          <span className="truncate">当前宿主机 · {hostName}</span>
          {piSettings.overrideEnabled && (
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ background: 'var(--dsh-accent)' }}
              title="已启用独立覆盖"
            />
          )}
        </button>
      </div>

      {/* Scope Context Banner */}
      {!isHostScope ? (
        <div className="dsh-glass-card rounded-[14px] p-3.5 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[13.5px] font-semibold">全局默认 Pi 配置</span>
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                  style={{
                    background: piSettings.relaySynced
                      ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                      : 'var(--dsh-pill-bg)',
                    color: piSettings.relaySynced ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
                  }}
                >
                  {piSettings.relaySynced ? 'Relay 实时同步' : '直连本机'}
                </span>
              </div>
              <div className="text-[11.5px] dsh-text-ter mt-1 leading-relaxed">
                {piSettings.relaySynced
                  ? '保存后将通过 Relay 广播至所有未开启独立覆盖的宿主机；后续新连接或重连的宿主机也会自动继承。'
                  : '当前宿主机未连接 Relay，默认配置保存在本机；接入 Relay 后可自动同步到多台宿主机。'}
              </div>
              {piSettings.globalConfigured && piSettings.globalDefaults.revision > 0 && (
                <div className="text-[11px] font-mono dsh-text-ter mt-1">
                  版本 #{piSettings.globalDefaults.revision}
                  {piSettings.globalDefaults.updatedByHostName
                    ? ` · 更新自 ${piSettings.globalDefaults.updatedByHostName}`
                    : ''}
                  {fmtUpdated(piSettings.globalDefaults.updatedAt)
                    ? ` · ${fmtUpdated(piSettings.globalDefaults.updatedAt)}`
                    : ''}
                </div>
              )}
            </div>
            <button
              type="button"
              disabled={loading || saving}
              onClick={onRefresh}
              className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
              title="重新读取宿主机 Pi 配置"
            >
              <ArrowClockwise size={13} className={loading ? 'animate-spin' : ''} />
              <span>刷新</span>
            </button>
          </div>
          {piSettings.overrideEnabled && (
            <div
              className="rounded-xl px-2.5 py-2 text-[11.5px] flex items-start gap-1.5"
              style={{
                background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)',
                color: 'var(--dsh-warn)'
              }}
            >
              <WarningCircle size={14} className="shrink-0 mt-0.5" />
              <span>
                当前宿主机「{hostName}」已开启独立覆盖，此页修改仅同步至其他跟随默认的宿主机，不会覆盖本机设置。
              </span>
            </div>
          )}
        </div>
      ) : (
        <div className="dsh-glass-card rounded-[14px] p-3.5 space-y-2.5">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleToggleHostOverride()}
            className="w-full flex items-center justify-between gap-3 text-left pressable disabled:opacity-60"
          >
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                <span>为「{hostName}」启用独立配置</span>
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                  style={{
                    background: piSettings.overrideEnabled
                      ? 'color-mix(in srgb, var(--dsh-accent) 14%, transparent)'
                      : 'var(--dsh-pill-bg)',
                    color: piSettings.overrideEnabled ? 'var(--dsh-accent)' : 'var(--dsh-text-tertiary)'
                  }}
                >
                  {piSettings.overrideEnabled ? '独立覆盖' : '跟随全局默认'}
                </span>
              </div>
              <div className="text-[11.5px] dsh-text-ter mt-1 leading-relaxed">
                {piSettings.overrideEnabled
                  ? '此宿主机使用独立 Pi 配置，不受全局同步覆盖。关闭此开关即可一键恢复跟随全局默认。'
                  : '当前正继承「所有宿主机默认」配置。开启开关即可基于全局默认单独调整此宿主机的工具与行为。'}
              </div>
            </div>
            <ToggleSwitch on={piSettings.overrideEnabled} />
          </button>

          {piSettings.overrideEnabled && (
            <div className="pt-2 dsh-hair-t flex items-center justify-between gap-2 text-[11.5px]">
              <span className="dsh-text-ter">想以最新全局默认为起点重新微调？</span>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setHostDraft(clonePiRuntimeProfile(serverGlobal));
                  setHostExcludeInput(serverGlobal.excludeTools.join(', '));
                }}
                className="dsh-key-btn px-2.5 h-7 text-[11.5px] font-medium inline-flex items-center gap-1 shrink-0"
              >
                <ArrowCounterClockwise size={12} />
                <span>复制全局默认</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Controls (dimmed read-only when viewing Current Host while inheriting global defaults) */}
      <div className={isHostInheriting ? 'space-y-3.5 opacity-60 pointer-events-none select-none' : 'space-y-3.5'}>
        {/* 1. Pi Tools Master Switch & Individual Built-in Tools */}
        <div className="space-y-1.5">
          <div className="px-3 flex items-center justify-between gap-2 text-[13px]">
            <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
              <TerminalWindow size={14} className="opacity-75" />
              <span>Pi 工具开关</span>
            </span>
            <span className="text-[11px] font-mono dsh-text-ter">
              {draft.toolsEnabled ? `已启用 ${draft.enabledTools.length} 项` : '已全部禁用 (--no-tools)'}
            </span>
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, toolsEnabled: !p.toolsEnabled }))}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-semibold">启用 Pi 工具</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">
                  关闭后将传递 <span className="font-mono">--no-tools</span>，禁用所有内置、扩展与 MCP 工具（纯对话模式）
                </div>
              </div>
              <ToggleSwitch on={draft.toolsEnabled} />
            </button>

            {draft.toolsEnabled && (
              <>
                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-2 flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[11.5px] dsh-text-ter">快捷预设</span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() => applyToolPreset(STANDARD_TOOLS)}
                      className="dsh-key-btn px-2.5 h-7 text-[11px] font-medium"
                    >
                      标准编程
                    </button>
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() => applyToolPreset(READONLY_TOOLS)}
                      className="dsh-key-btn px-2.5 h-7 text-[11px] font-medium"
                    >
                      只读审查
                    </button>
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() =>
                        applyToolPreset(
                          piSettings.platform === 'win32'
                            ? [...ALL_UNIX_TOOLS, 'powershell']
                            : ALL_UNIX_TOOLS
                        )
                      }
                      className="dsh-key-btn px-2.5 h-7 text-[11px] font-medium"
                    >
                      全部开启
                    </button>
                  </div>
                </div>

                {visibleTools.map((tool) => {
                  const enabled = draft.enabledTools.includes(tool.id);
                  return (
                    <React.Fragment key={tool.id}>
                      <div className="dsh-settings-divider" />
                      <button
                        type="button"
                        disabled={controlsDisabled}
                        onClick={() => toggleTool(tool.id)}
                        className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[13px] font-medium">{tool.label}</span>
                            <span
                              className="px-1.5 py-0.5 rounded-md text-[10px] font-mono"
                              style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                            >
                              {tool.id}
                            </span>
                            {tool.badge && (
                              <span
                                className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium"
                                style={{
                                  background:
                                    tool.badge === '默认'
                                      ? 'color-mix(in srgb, var(--dsh-accent) 12%, transparent)'
                                      : 'var(--dsh-pill-bg)',
                                  color:
                                    tool.badge === '默认' ? 'var(--dsh-accent)' : 'var(--dsh-text-tertiary)'
                                }}
                              >
                                {tool.badge}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] dsh-text-ter mt-0.5 truncate">{tool.desc}</div>
                        </div>
                        <ToggleSwitch on={enabled} />
                      </button>
                    </React.Fragment>
                  );
                })}

                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-2.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium">排除工具黑名单 (--exclude-tools)</span>
                    <span className="text-[10.5px] dsh-text-ter">支持通配符 *，逗号分隔</span>
                  </div>
                  <input
                    type="text"
                    disabled={controlsDisabled}
                    value={excludeInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setExcludeInput(val);
                      updateDraft((p) => ({ ...p, excludeTools: parseExcludeInput(val) }));
                    }}
                    placeholder="如：ask_question, mcp__prod__*"
                    className="w-full h-8 rounded-xl px-2.5 text-xs font-mono focus:outline-none"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  />
                </div>
              </>
            )}
          </div>
        </div>

        {/* 2. Built-in Extensions & Resource Discovery */}
        <div className="space-y-1.5">
          <div className="px-3 text-[13px] font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <PuzzlePiece size={14} className="opacity-75" />
            <span>内置扩展与上下文发现</span>
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, extensionsEnabled: !p.extensionsEnabled }))}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-semibold">启用扩展发现</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">
                  关闭后传递 <span className="font-mono">--no-extensions</span>，停用全部内置与外部扩展
                </div>
              </div>
              <ToggleSwitch on={draft.extensionsEnabled} />
            </button>

            {draft.extensionsEnabled && (
              <>
                {BUILTIN_EXT_ITEMS.map((ext) => (
                  <React.Fragment key={ext.id}>
                    <div className="dsh-settings-divider" />
                    <button
                      type="button"
                      disabled={controlsDisabled}
                      onClick={() =>
                        updateDraft((p) => ({
                          ...p,
                          builtinExtensions: {
                            ...p.builtinExtensions,
                            [ext.id]: !p.builtinExtensions[ext.id]
                          }
                        }))
                      }
                      className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[13px] font-medium">{ext.label}</span>
                          <span
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-mono"
                            style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-tertiary)' }}
                          >
                            builtin:{ext.id}
                          </span>
                        </div>
                        <div className="text-[11px] dsh-text-ter mt-0.5 truncate">{ext.desc}</div>
                      </div>
                      <ToggleSwitch on={draft.builtinExtensions[ext.id]} />
                    </button>
                  </React.Fragment>
                ))}

                {draft.builtinExtensions.codemode && (
                  <>
                    <div className="dsh-settings-divider" />
                    <SegmentedRow<PiCodemodeMode>
                      label="CodeMode 暴露方式"
                      desc="常规保留原生工具声明；仅 CodeMode 会隐藏常规工具并统一经脚本调用"
                      value={draft.codemodeMode}
                      disabled={controlsDisabled}
                      options={[
                        { value: 'on', label: '常规 (on)' },
                        { value: 'only', label: '仅脚本 (only)' }
                      ]}
                      onChange={(codemodeMode) => updateDraft((p) => ({ ...p, codemodeMode }))}
                    />
                  </>
                )}
              </>
            )}

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, skillsEnabled: !p.skillsEnabled }))}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">Skills 技能发现</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">自动加载工作区与用户目录中的 Skills</div>
              </div>
              <ToggleSwitch on={draft.skillsEnabled} />
            </button>

            {draft.skillsEnabled && (
              <>
                <div className="dsh-settings-divider" />
                <button
                  type="button"
                  disabled={controlsDisabled}
                  onClick={() => updateDraft((p) => ({ ...p, enableSkillCommands: !p.enableSkillCommands }))}
                  className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium">注册 /skill: 快捷斜杠命令</div>
                    <div className="text-[11px] dsh-text-ter mt-0.5">在输入框 `/` 浮窗中直接触发已加载技能</div>
                  </div>
                  <ToggleSwitch on={draft.enableSkillCommands} />
                </button>
              </>
            )}

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() =>
                updateDraft((p) => ({ ...p, promptTemplatesEnabled: !p.promptTemplatesEnabled }))
              }
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">Prompt 模板发现</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">加载 `.pi/prompts` 与用户目录提示词模板</div>
              </div>
              <ToggleSwitch on={draft.promptTemplatesEnabled} />
            </button>

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, contextFilesEnabled: !p.contextFilesEnabled }))}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">项目上下文文件 (AGENTS.md / CLAUDE.md)</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">启动时自动发现并注入仓库规则文档</div>
              </div>
              <ToggleSwitch on={draft.contextFilesEnabled} />
            </button>
          </div>
        </div>

        {/* 3. Compaction, Cache, Retries & Network */}
        <div className="space-y-1.5">
          <div className="px-3 text-[13px] font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <SlidersHorizontal size={14} className="opacity-75" />
            <span>上下文压缩、缓存与连接</span>
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, autoCompaction: !p.autoCompaction }))}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">自动压缩上下文 (compaction.enabled)</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">
                  {piSettings.magicContextInstalled
                    ? '检测到宿主机已安装 Magic Context 扩展，建议保持关闭以避免与扩展压缩冲突'
                    : '上下文窗口接近上限时自动摘要压缩历史轮次'}
                </div>
              </div>
              <ToggleSwitch on={draft.autoCompaction} />
            </button>

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, autoRetry: !p.autoRetry }))}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">瞬时故障自动重试 (retry.enabled)</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">遇到网络抖动或限流时自动指数退避重试</div>
              </div>
              <ToggleSwitch on={draft.autoRetry} />
            </button>

            {draft.autoRetry && (
              <>
                <div className="dsh-settings-divider" />
                <div className="px-3.5 py-2 flex items-center justify-between gap-3">
                  <div className="text-[13px] font-medium">最大重试次数</div>
                  <div
                    className="p-0.5 rounded-full inline-flex items-center gap-0.5"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                  >
                    {[1, 2, 3, 5].map((n) => {
                      const active = draft.maxRetries === n;
                      return (
                        <button
                          key={n}
                          type="button"
                          disabled={controlsDisabled}
                          onClick={() => updateDraft((p) => ({ ...p, maxRetries: n }))}
                          className="px-2.5 py-1 rounded-full text-[11px] font-medium tabular pressable"
                          style={{
                            background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                            color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
                          }}
                        >
                          {n} 次
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            <div className="dsh-settings-divider" />
            <SegmentedRow<PiCacheWarmingMode>
              label="Prompt 缓存预热"
              desc="在支持缓存生命周期的模型上自动保活，降低长对话重复计费"
              value={draft.cacheWarming}
              disabled={controlsDisabled}
              options={[
                { value: 'off', label: '关闭' },
                { value: 'streaming', label: '运行中' },
                { value: 'idle', label: '空闲保活' }
              ]}
              onChange={(cacheWarming) => updateDraft((p) => ({ ...p, cacheWarming }))}
            />

            <div className="dsh-settings-divider" />
            <SegmentedRow<PiTransportMode>
              label="模型通信传输协议"
              value={draft.transport}
              disabled={controlsDisabled}
              options={[
                { value: 'auto', label: '自动' },
                { value: 'sse', label: 'SSE' },
                { value: 'websocket', label: 'WS' },
                { value: 'websocket-cached', label: 'WS 缓存' }
              ]}
              onChange={(transport) => updateDraft((p) => ({ ...p, transport }))}
            />

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, offline: !p.offline }))}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">离线启动模式 (--offline)</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">禁用 Pi 启动时的远程网络与包源检查</div>
              </div>
              <ToggleSwitch on={draft.offline} />
            </button>
          </div>
        </div>

        {/* 4. Trust, Images & Queue Delivery */}
        <div className="space-y-1.5">
          <div className="px-3 text-[13px] font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <ShieldCheck size={14} className="opacity-75" />
            <span>安全信任、图片与队列投递</span>
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            <SegmentedRow<PiProjectTrustMode>
              label="项目本地配置信任"
              desc="工作区 `.pi/` 扩展与配置默认信任策略"
              value={draft.defaultProjectTrust}
              disabled={controlsDisabled}
              options={[
                { value: 'ask', label: '询问' },
                { value: 'always', label: '始终信任' },
                { value: 'never', label: '忽略' }
              ]}
              onChange={(defaultProjectTrust) => updateDraft((p) => ({ ...p, defaultProjectTrust }))}
            />

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, autoResizeImages: !p.autoResizeImages }))}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">发送前自动缩放图片</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">将超大图片自动缩放至 2000×2000 像素以内</div>
              </div>
              <ToggleSwitch on={draft.autoResizeImages} />
            </button>

            <div className="dsh-settings-divider" />
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => updateDraft((p) => ({ ...p, blockImages: !p.blockImages }))}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left pressable dsh-row"
            >
              <div className="min-w-0">
                <div className="text-[13px] font-medium">禁止向模型发送图片</div>
                <div className="text-[11px] dsh-text-ter mt-0.5">拦截会话中的图片内容，避免非视觉模型报错</div>
              </div>
              <ToggleSwitch on={draft.blockImages} />
            </button>

            <div className="dsh-settings-divider" />
            <SegmentedRow<PiQueueMode>
              label="插话消息投递 (steeringMode)"
              value={draft.steeringMode}
              disabled={controlsDisabled}
              options={[
                { value: 'one-at-a-time', label: '逐条' },
                { value: 'all', label: '合并全部' }
              ]}
              onChange={(steeringMode) => updateDraft((p) => ({ ...p, steeringMode }))}
            />

            <div className="dsh-settings-divider" />
            <SegmentedRow<PiQueueMode>
              label="排队消息投递 (followUpMode)"
              value={draft.followUpMode}
              disabled={controlsDisabled}
              options={[
                { value: 'one-at-a-time', label: '逐条' },
                { value: 'all', label: '合并全部' }
              ]}
              onChange={(followUpMode) => updateDraft((p) => ({ ...p, followUpMode }))}
            />
          </div>
        </div>
      </div>

      {/* Subtle Secondary Footer (Primary Save is pinned in the top-right header) */}
      {!isHostInheriting && (
        <div className="px-2 pt-1 flex items-center justify-between gap-2 flex-wrap">
          <span className="text-[11px] dsh-text-ter leading-relaxed">
            通过右上角保存后写入宿主机 <span className="font-mono">~/.pi/agent/settings.json</span>，空闲会话立即刷新。
          </span>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              const reset = clonePiRuntimeProfile(DEFAULT_PI_RUNTIME_PROFILE);
              setDraft(reset);
              setExcludeInput('');
            }}
            className="dsh-key-btn h-7 px-2.5 text-[11px] font-medium inline-flex items-center gap-1 disabled:opacity-50 shrink-0"
          >
            <ArrowCounterClockwise size={11} />
            <span>恢复 Pi 默认</span>
          </button>
        </div>
      )}
    </div>
  );
}
