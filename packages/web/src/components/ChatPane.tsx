import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowCounterClockwise,
  ArrowUp,
  CaretDown,
  CaretRight,
  Check,
  CheckCircle,
  Copy,
  DotsThree,
  FilePlus,
  FileText,
  GitDiff,
  GitFork,
  Lightbulb,
  List,
  Paperclip,
  PencilSimple,
  SidebarSimple,
  Sparkle,
  Stop,
  TerminalWindow
} from '@phosphor-icons/react';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { pluginRegistry } from '../lib/plugins';
import {
  BUILTIN_SLASH_COMMANDS,
  THINKING_LABELS,
  useAppStore,
  type ChatStep
} from '../store/useAppStore';
import { AssistantMarkdown } from './AssistantMarkdown';

const STEP_LABELS: Record<ChatStep['kind'], string> = {
  read: '读取',
  edit: '编辑',
  run: '运行',
  think: '思考'
};

export function ChatPane({
  plan,
  onToggleLeft,
  onToggleRight
}: {
  plan: AdaptiveLayoutPlan;
  onToggleLeft: () => void;
  onToggleRight: () => void;
}) {
  const {
    hosts,
    connectedHostId,
    activeHostId,
    activeChatId,
    blankWsId,
    hostCommands,
    providers,
    activeModelKey,
    activeThinking,
    steerMode,
    chatFontSize,
    foldCompletedSteps,
    setBlankWsId,
    selectModel,
    toggleSteerMode,
    sendMessageOrCommand,
    abortActiveChat,
    openSettings,
    setRightOpen,
    setRightView,
    setRightExpanded,
    setDetailTab,
    setActiveSheet,
    showToast
  } = useAppStore();

  const host = hosts.find((h) => h.id === activeHostId) ?? hosts[0] ?? null;
  const isLiveConnected = Boolean(host && connectedHostId === host.id);
  const chat = host?.chats.find((c) => c.id === activeChatId) ?? null;
  const ws = host?.workspaces.find((w) => w.id === (chat?.wsId ?? blankWsId)) ?? host?.workspaces[0] ?? null;

  const [inputText, setInputText] = useState('');
  const [modelPopOpen, setModelPopOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(!foldCompletedSteps);
  const [openStepKeys, setOpenStepKeys] = useState<Record<string, boolean>>({});
  const [copiedReply, setCopiedReply] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const pinnedModels = useMemo(
    () =>
      providers.flatMap((p) =>
        p.authType === 'none'
          ? []
          : p.models
              .filter((m) => m.pinned)
              .map((m) => ({
                key: `${p.id}/${m.id}`,
                providerName: p.name,
                ...m
              }))
      ),
    [providers]
  );

  const currentModelObj = useMemo(() => {
    const all = providers.flatMap((p) =>
      p.models.map((m) => ({ key: `${p.id}/${m.id}`, providerName: p.name, ...m }))
    );
    return all.find((x) => x.key === activeModelKey) ?? all[0];
  }, [providers, activeModelKey]);

  const allCommands = useMemo(() => {
    const seen = new Set<string>();
    const merged = [...BUILTIN_SLASH_COMMANDS, ...hostCommands, ...pluginRegistry.getComposerCommands()];
    return merged.filter((c) => {
      if (seen.has(c.name)) return false;
      seen.add(c.name);
      return true;
    });
  }, [hostCommands]);

  const slashQuery = inputText.startsWith('/') && !inputText.includes(' ') ? inputText.toLowerCase() : null;
  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    return allCommands.filter(
      (c) => c.name.toLowerCase().includes(slashQuery) || c.description.toLowerCase().includes(slashQuery.slice(1))
    );
  }, [slashQuery, allCommands]);
  const lastSlashMatchesRef = useRef(slashMatches);
  if (slashMatches.length > 0) lastSlashMatchesRef.current = slashMatches;
  const slashDisplayMatches = slashMatches.length > 0 ? slashMatches : lastSlashMatchesRef.current;

  const isRunning = chat?.status === 'running';
  const showStop = Boolean(isRunning && !inputText.trim());
  const replyFontClass =
    chatFontSize === 'compact' ? 'text-[13.5px]' : chatFontSize === 'large' ? 'text-[16.5px]' : 'text-[15px]';

  const handleSubmit = () => {
    if (showStop) {
      abortActiveChat();
      return;
    }
    const text = inputText.trim();
    if (!text) return;
    if (text === '/model') {
      setInputText('');
      setModelPopOpen(true);
      return;
    }
    sendMessageOrCommand(text);
    setInputText('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const picked = slashMatches[slashIdx];
        if (picked) setInputText(`${picked.name} `);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setInputText('');
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const picked = slashMatches[slashIdx];
        if (picked) {
          if (picked.name === '/name') {
            setInputText('/name ');
          } else if (picked.name === '/model') {
            setInputText('');
            setModelPopOpen(true);
          } else {
            sendMessageOrCommand(picked.name);
            setInputText('');
          }
        }
        return;
      }
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSubmit();
    }
  };

  const openChangesTab = () => {
    setRightOpen(true);
    setRightView('detail');
    setDetailTab('changes');
    if (plan.tier !== 'phone') setRightExpanded(true);
  };

  const renderStepIcon = (kind: ChatStep['kind']) => {
    if (kind === 'read') return <FileText size={16} style={{ color: 'var(--dsh-accent)' }} />;
    if (kind === 'edit') return <PencilSimple size={16} style={{ color: 'var(--dsh-warn)' }} />;
    if (kind === 'run') return <TerminalWindow size={16} className="dsh-text-sec" />;
    return <Lightbulb size={16} style={{ color: 'var(--dsh-brand-blue)' }} />;
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 relative h-full">
      {/* TopFade + Floating Glass Header */}
      <div className="absolute inset-x-0 top-0 h-20 dsh-top-fade z-10" />
      <header className="absolute inset-x-0 top-0 z-20 px-3 sm:px-5 pt-3 flex items-center justify-between gap-2 pointer-events-none">
        <div className="flex items-center gap-2 min-w-0 pointer-events-auto">
          {plan.leftMode !== 'rail' && (
            <button
              type="button"
              onClick={onToggleLeft}
              className="w-10 h-10 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
              title="切换侧边栏"
            >
              <List size={18} />
            </button>
          )}
          <button
            type="button"
            onClick={() => (host ? onToggleRight() : setActiveSheet('pair'))}
            className="h-10 px-3.5 rounded-full dsh-glass-pill flex items-center gap-2 min-w-0 pressable"
          >
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                background: isRunning
                  ? 'var(--dsh-brand-blue)'
                  : isLiveConnected
                    ? 'var(--dsh-ok)'
                    : 'var(--dsh-text-tertiary)'
              }}
            />
            <div className="min-w-0 text-left">
              <div className="text-[13px] font-semibold truncate max-w-[160px] sm:max-w-[260px]">
                {chat ? chat.title : host ? '新对话' : '未连接宿主机'}
              </div>
              <div className="text-[10.5px] dsh-text-ter truncate leading-none">
                {isRunning
                  ? '生成中'
                  : host
                    ? `${host.name} · ${ws?.name || host.shortStatus}`
                    : '点击输入 8 位配对码'}
              </div>
            </div>
          </button>
        </div>

        <div className="flex items-center gap-1.5 pointer-events-auto relative">
          <button
            type="button"
            onClick={() => setModelPopOpen((v) => !v)}
            className="h-10 px-3 rounded-full dsh-glass-pill flex items-center gap-1.5 text-xs font-medium pressable"
          >
            <Sparkle size={14} style={{ color: 'var(--dsh-accent)' }} />
            <span className="truncate max-w-[84px] sm:max-w-[130px]">
              {chat?.model ||
                (currentModelObj
                  ? `${currentModelObj.shortName || currentModelObj.name} · ${THINKING_LABELS[activeThinking] || activeThinking}`
                  : '选择模型')}
            </span>
            <CaretDown size={12} className={`dsh-text-ter shrink-0 dsh-chevron ${modelPopOpen ? 'rotate-180' : ''}`} />
          </button>

          <button
            type="button"
            onClick={onToggleRight}
            className="w-10 h-10 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
            style={{ color: plan.effectiveRightOpen ? 'var(--dsh-accent)' : undefined }}
            title="对话概览与详情"
          >
            <SidebarSimple size={18} />
          </button>

          {/* Pinned-Only Model Quick Switcher Popover */}
          <div
            aria-hidden={!modelPopOpen}
            data-open={modelPopOpen ? 'true' : 'false'}
            className="dsh-popover dsh-popover-top-right absolute right-0 top-12 w-72 dsh-composer rounded-[22px] p-3 space-y-2.5 z-40"
          >
            <div className="px-2 flex items-center justify-between text-[11px] dsh-text-ter">
              <span>快捷模型（来自设置勾选）</span>
              <span className="font-mono">{pinnedModels.length} 个</span>
            </div>
            <div className="space-y-0.5 max-h-[210px] overflow-y-auto quiet-scroll">
              {pinnedModels.map((m) => {
                const active = m.key === activeModelKey;
                return (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => {
                      selectModel(m.key, activeThinking);
                      setModelPopOpen(false);
                      showToast(`已切换模型：${m.name}`);
                    }}
                    className="w-full px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 text-left pressable hover:bg-[var(--dsh-pill-bg)]"
                    style={{ background: active ? 'var(--dsh-active-row)' : 'transparent' }}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold truncate">{m.name}</div>
                      <div className="text-[11px] dsh-text-ter truncate">{m.providerName}</div>
                    </div>
                    {active && <Check size={14} weight="bold" className="dsh-check-pop" style={{ color: 'var(--dsh-accent)' }} />}
                  </button>
                );
              })}
              {pinnedModels.length === 0 && (
                <div className="py-4 text-center text-xs dsh-text-ter">
                  {isLiveConnected ? '还没有配置并勾选快捷模型' : '连接宿主机后将同步 Pi 模型配置'}
                </div>
              )}
            </div>

            {currentModelObj && (currentModelObj.thinkingLevels?.length ?? 0) > 1 && (
              <div className="pt-2 dsh-hair-t space-y-1.5">
                <div className="px-2 text-[11px] dsh-text-ter">思考深度</div>
                <div className="p-1 rounded-full flex items-center gap-0.5" style={{ background: 'var(--dsh-pill-bg)' }}>
                  {(currentModelObj.thinkingLevels ?? []).map((lvl) => {
                    const active = lvl === activeThinking;
                    return (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => selectModel(activeModelKey, lvl)}
                        className="flex-1 py-1 rounded-full text-[11px] font-medium pressable"
                        style={{
                          background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                          color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
                        }}
                      >
                        {THINKING_LABELS[lvl] || lvl}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="pt-1.5 dsh-hair-t">
              <button
                type="button"
                onClick={() => {
                  setModelPopOpen(false);
                  openSettings('models');
                }}
                className="w-full px-2.5 py-2 rounded-xl flex items-center justify-between text-xs font-medium pressable hover:bg-[var(--dsh-pill-bg)]"
                style={{ color: 'var(--dsh-accent)' }}
              >
                <span>管理 Pi 供应商与勾选模型</span>
                <CaretRight size={14} />
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Main Scrollable Stream */}
      <div
        className="flex-1 overflow-y-auto quiet-scroll px-4 sm:px-6 pt-20 pb-32"
        onClick={() => modelPopOpen && setModelPopOpen(false)}
      >
        {!host || !isLiveConnected ? (
          /* Real Unpaired / Connecting Onboarding State (Zero Demo Data) */
          <div key="onboarding" className="max-w-[460px] mx-auto pt-14 text-center space-y-5 dsh-turn-enter">
            <div
              className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center text-xl font-bold"
              style={{ background: 'color-mix(in srgb, var(--dsh-text) 9%, transparent)' }}
            >
              π
            </div>
            <div className="space-y-1.5">
              <h1 className="text-xl font-bold tracking-tight">
                {host ? `正在连接 ${host.name}` : '连接你的 Pi-Go 宿主机'}
              </h1>
              <p className="text-xs sm:text-sm dsh-text-sec leading-relaxed">
                {host
                  ? `${host.shortStatus} · 若宿主机已重置，请重新输入 8 位配对码绑定。`
                  : '端到端加密直连宿主机上的 Pi Coding Agent。首次访问输入一次性 8 位配对码即可自动完成绑定。'}
              </p>
            </div>
            <div className="dsh-glass-card rounded-[22px] p-4 text-left space-y-2.5 text-xs dsh-text-sec">
              <div className="font-semibold text-[var(--dsh-text)]">配对步骤</div>
              <div>
                1. 在宿主机运行 <code className="dsh-inline-code">pi-go pair</code>（Docker 环境运行{' '}
                <code className="dsh-inline-code">docker exec -it pi-go-host node packages/host/dist/cli.js pair</code>）
              </div>
              <div>2. 点击下方按钮填入一次性 8 位短码，立即完成 E2EE 加密绑定（用后即失效）</div>
            </div>
            <button
              type="button"
              onClick={() => setActiveSheet('pair')}
              className="h-11 px-6 rounded-full dsh-accent-btn text-sm font-semibold"
            >
              输入 8 位配对码连接宿主机
            </button>
          </div>
        ) : !chat ? (
          /* Real Connected Blank New Chat View (DSH Go Style) */
          <div key="blank-chat" className="max-w-[520px] mx-auto pt-12 text-center space-y-5 dsh-turn-enter">
            <div
              className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center text-xl font-bold"
              style={{ background: 'color-mix(in srgb, var(--dsh-text) 9%, transparent)' }}
            >
              π
            </div>
            <div className="space-y-1">
              <h1 className="text-xl font-bold tracking-tight">Pi · {host.name}</h1>
              <p className="text-xs sm:text-sm dsh-text-sec">选择工作区并开始对话</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5 text-xs dsh-text-sec">
              <button
                type="button"
                onClick={() => {
                  if (host.workspaces.length > 1) {
                    const idx = host.workspaces.findIndex((w) => w.id === blankWsId);
                    const next = host.workspaces[(idx + 1) % host.workspaces.length]!;
                    setBlankWsId(next.id);
                  } else {
                    setActiveSheet('picker');
                  }
                }}
                className="px-3 py-1.5 rounded-full pressable"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                工作区：{ws?.name || '选择工作区'} ▾
              </button>
              <button
                type="button"
                onClick={() => setActiveSheet('picker')}
                className="px-3 py-1.5 rounded-full pressable"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                ＋ 浏览主机目录
              </button>
              {pinnedModels.length === 0 && (
                <button
                  type="button"
                  onClick={() => openSettings('models')}
                  className="px-3 py-1.5 rounded-full pressable font-medium"
                  style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                >
                  配置模型 API Key →
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2.5 pt-2 text-left">
              {[
                { t: '讲讲这个工作区', s: '检查目录结构与入口' },
                { t: '排查当前代码问题', s: '定位根因并验证修复' },
                { t: '补充自动化测试', s: '覆盖关键边界条件' },
                { t: '检查 git 状态与改动', s: '查看最近提交与本地变更' }
              ].map((card) => (
                <button
                  key={card.t}
                  type="button"
                  onClick={() => {
                    setInputText(card.t);
                    inputRef.current?.focus();
                  }}
                  className="dsh-glass-card rounded-2xl p-3.5 space-y-1 pressable text-left hover:bg-[var(--dsh-pill-bg)]"
                >
                  <div className="text-[13px] font-semibold">{card.t}</div>
                  <div className="text-xs dsh-text-sec">{card.s}</div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          /* Real Active Multi-Turn Conversation */
          <div key={chat.id} className="max-w-[720px] mx-auto space-y-6 dsh-tab-enter">
            {chat.turns.map((turn, turnIdx) => {
              const isLastTurn = turnIdx === chat.turns.length - 1;
              const turnRunning = isRunning && isLastTurn;
              const totalAdd = turn.changedFiles.reduce((s, f) => s + (parseInt(f.add.replace('+', ''), 10) || 0), 0);
              const totalDel = turn.changedFiles.reduce((s, f) => s + (parseInt(f.del.replace('-', ''), 10) || 0), 0);

              return (
                <div key={turn.id} className="space-y-4 dsh-turn-enter">
                  {turn.userText && (
                    <div className="flex justify-end">
                      <div className="dsh-user-bubble rounded-[22px] rounded-br-[6px] px-4 py-2.5 text-[14.5px] max-w-[82%] leading-[1.62] select-text">
                        {turn.userText}
                      </div>
                    </div>
                  )}

                  <div className="space-y-3">
                    <div className="space-y-0.5">
                      {turn.thinking && (
                        <div>
                          <button
                            type="button"
                            onClick={() => setThinkingOpen((v) => !v)}
                            className="dsh-stream-row w-full flex items-center justify-between gap-2 text-left"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-6 h-6 flex items-center justify-center shrink-0">
                                <Lightbulb size={16} style={{ color: turnRunning ? 'var(--dsh-brand-blue)' : 'var(--dsh-text-tertiary)' }} />
                              </span>
                              <span className="text-[13.5px] dsh-text-sec font-medium">
                                {turnRunning ? '思考中…' : `已思考${turn.thinkingDuration ? ` · ${turn.thinkingDuration}` : ''}`}
                              </span>
                            </div>
                            <CaretDown size={14} className={`dsh-text-ter dsh-chevron ${thinkingOpen ? 'rotate-180' : ''}`} />
                          </button>
                          <div className="dsh-collapse" data-open={thinkingOpen ? 'true' : 'false'}>
                            <div className="dsh-collapse-inner">
                              <div className="dsh-stream-guide pt-1 pb-2">
                                <div className="text-[13px] dsh-text-sec leading-relaxed select-text whitespace-pre-wrap">{turn.thinking}</div>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}

                      {!turnRunning && turn.steps.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setTraceOpen((v) => !v)}
                          className="dsh-stream-row w-full flex items-center justify-between gap-2 text-left"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="w-6 h-6 flex items-center justify-center shrink-0">
                              <CheckCircle size={16} style={{ color: 'var(--dsh-ok)' }} />
                            </span>
                            <span className="text-[13.5px] dsh-text-sec">已完成 · {turn.steps.length} 步</span>
                          </div>
                          <CaretDown size={14} className={`dsh-text-ter dsh-chevron ${traceOpen ? 'rotate-180' : ''}`} />
                        </button>
                      )}

                      {turn.steps.length > 0 && (
                        <div className="dsh-collapse" data-open={turnRunning || traceOpen ? 'true' : 'false'}>
                          <div className="dsh-collapse-inner space-y-0.5">
                            {turn.steps.map((st, idx) => {
                              const key = `${chat.id}:${turn.id}:${idx}`;
                              const open = Boolean(openStepKeys[key]);
                              return (
                                <div key={key}>
                                  <button
                                    type="button"
                                    onClick={() => setOpenStepKeys((m) => ({ ...m, [key]: !m[key] }))}
                                    className="dsh-stream-row w-full flex items-center justify-between gap-2 text-left"
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span className="w-6 h-6 flex items-center justify-center shrink-0">{renderStepIcon(st.kind)}</span>
                                      <span className="text-[13.5px] dsh-text-sec shrink-0">{STEP_LABELS[st.kind]}</span>
                                      <span className="text-[12.5px] dsh-text-ter font-mono truncate">{st.text}</span>
                                    </div>
                                    {st.running ? (
                                      <span className="quiet-arc shrink-0" />
                                    ) : st.diff ? (
                                      <span className="text-xs font-mono tabular shrink-0">
                                        <span style={{ color: 'var(--dsh-ok)' }}>{st.diff.split(' ')[0]}</span>{' '}
                                        <span style={{ color: 'var(--dsh-err)' }}>{st.diff.split(' ')[1]}</span>
                                      </span>
                                    ) : null}
                                  </button>
                                  {st.detail && (
                                    <div className="dsh-collapse" data-open={open ? 'true' : 'false'}>
                                      <div className="dsh-collapse-inner">
                                        <div className="dsh-stream-guide pt-1 pb-2">
                                          <pre
                                            className="text-[12px] font-mono dsh-text-sec whitespace-pre-wrap rounded-xl px-3 py-2 select-text"
                                            style={{ background: 'var(--dsh-code-bg)', border: '1px solid var(--dsh-hairline)' }}
                                          >
                                            {st.detail}
                                          </pre>
                                        </div>
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>

                    {turnRunning && !turn.reply && !turn.thinking && turn.steps.length === 0 && (
                      <div className="flex items-center gap-2 py-1 text-[13px] dsh-text-ter">
                        <span className="quiet-arc" />
                        <span>思考中…</span>
                      </div>
                    )}

                    {turn.reply && (
                      <AssistantMarkdown text={turn.reply} streaming={turnRunning} fontSizeClass={replyFontClass} />
                    )}

                    {turn.changedFiles.length > 0 && (
                      <div className="dsh-glass-card rounded-[20px] overflow-hidden mt-4">
                        <div className="px-4 pt-4 pb-2 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <GitDiff size={18} className="dsh-text-sec shrink-0" />
                            <span className="text-[14px] font-semibold truncate">改动了 {turn.changedFiles.length} 个文件</span>
                          </div>
                          {turn.changedFiles.length > 1 && (
                            <span className="text-xs font-mono tabular shrink-0">
                              <span style={{ color: 'var(--dsh-ok)' }}>+{totalAdd}</span>
                              {totalDel > 0 && <span style={{ color: 'var(--dsh-err)' }} className="ml-1.5">−{totalDel}</span>}
                            </span>
                          )}
                        </div>
                        <div className="pb-1">
                          {turn.changedFiles.map((f) => (
                            <button
                              key={f.path}
                              type="button"
                              onClick={openChangesTab}
                              className="w-full h-10 px-4 flex items-center justify-between gap-2 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                {f.created ? (
                                  <FilePlus size={17} style={{ color: 'var(--dsh-ok)' }} className="shrink-0" />
                                ) : (
                                  <FileText size={17} className="dsh-text-ter shrink-0" />
                                )}
                                <span className="text-[13.5px] font-medium truncate shrink-0">{f.name}</span>
                                {f.created && <span className="text-[11px] font-medium shrink-0" style={{ color: 'var(--dsh-ok)' }}>新建</span>}
                                <span className="text-[11.5px] font-mono dsh-text-ter truncate">{f.dir}</span>
                              </div>
                              <span className="text-xs font-mono tabular shrink-0">
                                <span style={{ color: 'var(--dsh-ok)' }}>{f.add}</span>
                                {f.del !== '-0' && <span style={{ color: 'var(--dsh-err)' }} className="ml-1.5">{f.del.replace('-', '−')}</span>}
                              </span>
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={openChangesTab}
                          className="w-full h-11 px-4 dsh-hair-t flex items-center justify-between text-[13px] font-medium hover:bg-[var(--dsh-pill-bg)] transition-colors"
                          style={{ color: 'var(--dsh-accent)' }}
                        >
                          <span>查看改动</span>
                          <CaretRight size={15} />
                        </button>
                      </div>
                    )}

                    {!turnRunning && turn.reply && (
                      <div className="flex items-center justify-between gap-2 pt-0.5 -ml-2">
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(turn.reply).catch(() => {});
                              setCopiedReply(true);
                              window.setTimeout(() => setCopiedReply(false), 1400);
                            }}
                            className="dsh-act-btn"
                            style={{ color: copiedReply ? 'var(--dsh-ok)' : undefined }}
                            title="复制回答"
                          >
                            {copiedReply ? <Check size={16} weight="bold" /> : <Copy size={16} />}
                          </button>
                          <button
                            type="button"
                            onClick={() => sendMessageOrCommand('/fork')}
                            className="dsh-act-btn"
                            title="从这里分叉"
                          >
                            <GitFork size={16} />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (turn.userText) sendMessageOrCommand(turn.userText);
                            }}
                            className="dsh-act-btn"
                            title="重新回答"
                          >
                            <ArrowCounterClockwise size={16} />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRightOpen(true);
                              setRightView('detail');
                              setDetailTab('tree');
                            }}
                            className="dsh-act-btn"
                            title="查看分支树"
                          >
                            <DotsThree size={18} weight="bold" />
                          </button>
                        </div>
                        {turn.stats && (
                          <button
                            type="button"
                            onClick={() => {
                              setRightOpen(true);
                              setRightView('detail');
                              setDetailTab('trajectory');
                            }}
                            className="px-2 py-1 rounded-lg text-[12px] dsh-text-ter tabular flex items-center gap-0.5 hover:bg-[var(--dsh-pill-bg)]"
                          >
                            <span className="truncate">{turn.stats}</span>
                            <CaretRight size={13} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Queued Follow-up Strip */}
            {chat.queuedMsg && (
              <div className="pt-4 space-y-1.5">
                <div className="flex justify-end">
                  <div className="dsh-user-bubble rounded-[20px] rounded-br-md px-4 py-2.5 text-[14.5px] max-w-[82%]">
                    {chat.queuedMsg}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-3 text-xs px-1">
                  <span className="dsh-text-ter">排队中 · 本轮结束后发送</span>
                  <button type="button" onClick={() => showToast('已改为插话')} className="font-medium" style={{ color: 'var(--dsh-accent)' }}>
                    改为插话
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Floating Single-Capsule Composer + Slash Popover (NO standalone / button!) */}
      <div className="absolute inset-x-0 bottom-0 z-20 px-3 sm:px-5 pb-3 pt-2 pointer-events-none">
        <div className="max-w-[720px] mx-auto relative pointer-events-auto">
          <div
            aria-hidden={slashMatches.length === 0}
            data-open={slashMatches.length > 0 ? 'true' : 'false'}
            className="dsh-popover dsh-popover-bottom absolute inset-x-0 bottom-16 dsh-composer rounded-[22px] p-2 space-y-1 max-h-64 overflow-y-auto quiet-scroll"
          >
            <div className="px-2.5 py-1 flex items-center justify-between text-[11px] dsh-text-ter">
              <span>斜杠指令（↑↓ 选择 · Tab 补全 · Enter 执行）</span>
              <span className="font-mono">{slashDisplayMatches.length}</span>
            </div>
            {slashDisplayMatches.map((cmd, idx) => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => {
                  if (cmd.name === '/name') setInputText('/name ');
                  else if (cmd.name === '/model') {
                    setInputText('');
                    setModelPopOpen(true);
                  } else {
                    sendMessageOrCommand(cmd.name);
                    setInputText('');
                  }
                  inputRef.current?.focus();
                }}
                className="w-full px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 text-left pressable hover:bg-[var(--dsh-pill-bg)]"
                style={{ background: idx === slashIdx ? 'var(--dsh-active-row)' : 'transparent' }}
              >
                <div className="min-w-0">
                  <div className="text-xs font-mono font-semibold">{cmd.usage || cmd.name}</div>
                  <div className="text-[11px] dsh-text-ter truncate">{cmd.description}</div>
                </div>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-mono shrink-0" style={{ background: 'var(--dsh-pill-bg)' }}>
                  {cmd.source}
                </span>
              </button>
            ))}
          </div>

          <div className="dsh-composer rounded-[28px] px-2.5 py-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveSheet('picker')}
              className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 pressable"
              style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
              title="附件 / 工作区"
            >
              <Paperclip size={18} />
            </button>

            <input
              ref={inputRef}
              type="text"
              value={inputText}
              onChange={(e) => {
                setInputText(e.target.value);
                setSlashIdx(0);
              }}
              onKeyDown={handleKeyDown}
              placeholder={
                isRunning
                  ? steerMode === 'queue'
                    ? '生成中 · 发送将加入队列'
                    : '生成中 · 可直接插话'
                  : '给 Pi 发消息，或输入 / 呼出指令…'
              }
              className="flex-1 min-w-0 bg-transparent text-sm py-1.5 px-1 focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />

            {isRunning && (
              <button
                type="button"
                onClick={toggleSteerMode}
                className="px-2.5 py-1 rounded-full text-xs font-medium pressable shrink-0"
                style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
              >
                {steerMode === 'steer' ? '插话' : '排队'}
              </button>
            )}

            <button
              type="button"
              onClick={handleSubmit}
              className="w-9 h-9 rounded-full dsh-accent-btn flex items-center justify-center shrink-0"
              title={showStop ? '停止生成' : '发送'}
            >
              {showStop ? <Stop size={16} weight="fill" /> : <ArrowUp size={17} weight="bold" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
