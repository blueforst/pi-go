import { createSidebarSelector } from '../store/sessionSelectors';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowCircleDown,
  ArrowCircleUp,
  CaretDown,
  ClockCounterClockwise,
  DotsThree,
  FolderSimple,
  GearSix,
  MagnifyingGlass,
  NotePencil,
  PencilSimple,
  PushPin,
  SidebarSimple,
  SquaresFour,
  Trash,
  X
} from '@phosphor-icons/react';
import { useShallow } from 'zustand/react/shallow';
import { LAYOUT_LIMITS, type AdaptiveLayoutPlan } from '../lib/layout';
import { useAppStore } from '../store/useAppStore';

interface SessionMenuState {
  chatId: string;
  top?: number;
  bottom?: number;
  left: number;
}

export function Sidebar({
  plan,
  onToggleLeft
}: {
  plan: AdaptiveLayoutPlan;
  onToggleLeft?: () => void;
}) {
  const {
    activeHostId,
    activeChatId,
    blankWsId,
    sidebarFilter,
    sidebarSearch,
    groupByWorkspace,
    leftOpenOverlay,
    leftWidth,
    settingsOpen,
    clientUpdate,
    hostUpdate,
    selectHost,
    selectChat,
    renameChat,
    togglePinChat,
    setArchiveChat,
    deleteChat,
    setSidebarFilter,
    setSidebarSearch,
    toggleGroupByWorkspace,
    openSettings,
    closeSettings,
    setActiveSheet,
    setLeftOpenOverlay,
    applyClientUpdate
  } = useAppStore(
    useShallow((s) => ({
      activeHostId: s.activeHostId,
      activeChatId: s.activeChatId,
      blankWsId: s.blankWsId,
      sidebarFilter: s.sidebarFilter,
      sidebarSearch: s.sidebarSearch,
      groupByWorkspace: s.groupByWorkspace,
      leftOpenOverlay: s.leftOpenOverlay,
      leftWidth: s.leftWidth,
      settingsOpen: s.settingsOpen,
      clientUpdate: s.clientUpdate,
      hostUpdate: s.hostUpdate,
      selectHost: s.selectHost,
      selectChat: s.selectChat,
      renameChat: s.renameChat,
      togglePinChat: s.togglePinChat,
      setArchiveChat: s.setArchiveChat,
      deleteChat: s.deleteChat,
      setSidebarFilter: s.setSidebarFilter,
      setSidebarSearch: s.setSidebarSearch,
      toggleGroupByWorkspace: s.toggleGroupByWorkspace,
      openSettings: s.openSettings,
      closeSettings: s.closeSettings,
      setActiveSheet: s.setActiveSheet,
      setLeftOpenOverlay: s.setLeftOpenOverlay,
      applyClientUpdate: s.applyClientUpdate
    }))
  );

  const hosts = useAppStore(useMemo(createSidebarSelector, []));

  const [hostPopoverOpen, setHostPopoverOpen] = useState(false);
  const [menuState, setMenuState] = useState<SessionMenuState | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const hostPopoverRef = useRef<HTMLDivElement>(null);
  const hostTriggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const host = hosts.find((h) => h.id === activeHostId) ?? hosts[0] ?? null;
  const activeWs =
    host?.workspaces.find((w) => w.id === blankWsId) ?? host?.workspaces[0] ?? null;
  const leftIsDocked = plan.sidebarFits;
  const leftDockedVisible = leftIsDocked && plan.leftMode === 'sidebar';
  const lastDockedWidthRef = useRef(Math.max(LAYOUT_LIMITS.leftMin, leftWidth));
  if (plan.leftWidth > 0) {
    lastDockedWidthRef.current = Math.max(LAYOUT_LIMITS.leftMin, plan.leftWidth);
  }
  const dockedMinWidth = leftIsDocked ? `${lastDockedWidthRef.current}px` : undefined;

  // Close host switcher popover on Escape or outside pointerdown
  useEffect(() => {
    if (!hostPopoverOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHostPopoverOpen(false);
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        hostPopoverRef.current &&
        !hostPopoverRef.current.contains(target) &&
        (!hostTriggerRef.current || !hostTriggerRef.current.contains(target))
      ) {
        setHostPopoverOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [hostPopoverOpen]);

  useEffect(() => {
    if (!leftDockedVisible && !leftOpenOverlay) setHostPopoverOpen(false);
  }, [leftDockedVisible, leftOpenOverlay]);

  // Close session context menu on Escape or outside pointerdown
  useEffect(() => {
    if (!menuState) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuState(null);
        setConfirmDeleteId(null);
      }
    };
    const onPointer = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuState(null);
        setConfirmDeleteId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [menuState]);

  // Focus & select inline rename input
  useEffect(() => {
    if (!renamingId) return;
    const el = renameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [renamingId]);

  const allChats = (host?.chats ?? []).filter((c) => !c.archived);
  const runningCount = allChats.filter((c) => c.status === 'running').length;
  const unreadCount = allChats.filter((c) => c.unread).length;

  const q = sidebarSearch.trim().toLowerCase();
  const visibleChats = allChats.filter((c) => {
    if (sidebarFilter === 'running' && c.status !== 'running') return false;
    if (sidebarFilter === 'unread' && !c.unread) return false;
    if (q) {
      const titleHit = c.title.toLowerCase().includes(q);
      if (!titleHit && !c.turns.some((t) => t.userText.toLowerCase().includes(q))) {
        return false;
      }
    }
    return true;
  });

  const groups = new Map<string, typeof visibleChats>();
  const pinnedChats = visibleChats.filter((c) => c.pinned);
  const regularChats = visibleChats.filter((c) => !c.pinned);
  if (pinnedChats.length > 0) {
    groups.set('已置顶', pinnedChats);
  }
  for (const chat of regularChats) {
    const ws = host?.workspaces.find((w) => w.id === chat.wsId);
    const key = groupByWorkspace ? ws?.name || '未分组' : chat.group;
    const arr = groups.get(key) ?? [];
    arr.push(chat);
    groups.set(key, arr);
  }

  const openSessionMenu = (chatId: string, anchor: HTMLElement) => {
    if (menuState?.chatId === chatId) {
      setMenuState(null);
      setConfirmDeleteId(null);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const menuWidth = 172;
    const menuEstHeight = 168;
    const openUpward = rect.bottom + menuEstHeight > window.innerHeight - 12;
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    setConfirmDeleteId(null);
    setMenuState({
      chatId,
      left,
      ...(openUpward ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 })
    });
  };

  const commitRename = (chatId: string) => {
    const trimmed = renameDraft.trim();
    const orig = allChats.find((c) => c.id === chatId)?.title;
    setRenamingId(null);
    if (trimmed && trimmed !== orig) {
      renameChat(chatId, trimmed);
    }
  };

  const menuChat = menuState ? allChats.find((c) => c.id === menuState.chatId) ?? null : null;
  const leftVisible = leftIsDocked ? leftDockedVisible : leftOpenOverlay;

  return (
    <aside
      aria-hidden={!leftVisible}
      className={`dsh-sidebar flex flex-col shrink-0 overflow-hidden z-30 dsh-panel-motion ${
        !leftIsDocked ? 'dsh-drawer absolute inset-y-0 left-0 shadow-2xl' : ''
      }`}
      style={
        !leftIsDocked
          ? {
              width: plan.tier === 'phone' ? 'min(300px, 86%)' : '296px',
              borderRightWidth: 1,
              transform: leftOpenOverlay ? 'translateX(0)' : 'translateX(-105%)',
              pointerEvents: leftOpenOverlay ? 'auto' : 'none'
            }
          : {
              width: leftDockedVisible ? `${plan.leftWidth}px` : '0px',
              borderRightWidth: leftDockedVisible ? 1 : 0,
              transform: 'translateX(0)',
              opacity: leftDockedVisible ? 1 : 0,
              pointerEvents: leftDockedVisible ? 'auto' : 'none'
            }
      }
    >
      <div className="flex flex-col flex-1 min-h-0" style={{ minWidth: dockedMinWidth }}>
        {/* 1. Brand & Quiet Action Keys (DSH Go top bar) */}
        <div className="px-2.5 pt-2.5 pb-1.5 flex items-center justify-between gap-1 shrink-0">
          <div className="flex items-center gap-2 pl-1.5 min-w-0">
            <span
              className="w-6 h-6 rounded-[8px] flex items-center justify-center text-[13px] font-bold shrink-0"
              style={{
                background: 'color-mix(in srgb, var(--dsh-accent) 13%, transparent)',
                color: 'var(--dsh-accent)'
              }}
            >
              π
            </span>
            <span className="text-[15px] font-semibold tracking-tight truncate">Pi-Go</span>
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => selectChat(null)}
              className="dsh-key-btn w-8 h-8 flex items-center justify-center"
              title="新对话"
              aria-label="新对话"
            >
              <NotePencil size={17} />
            </button>
            {onToggleLeft && (
              <button
                type="button"
                onClick={onToggleLeft}
                className="dsh-key-btn w-8 h-8 flex items-center justify-center"
                title="收起侧边栏"
                aria-label="收起侧边栏"
              >
                {!leftIsDocked ? <X size={16} /> : <SidebarSimple size={17} />}
              </button>
            )}
          </div>
        </div>

        {/* 2. Soft Capsule Search (10px edge alignment) */}
        <div className="px-2.5 pb-2 shrink-0">
          <div
            className="flex items-center gap-2 px-3 h-[34px] rounded-full transition-colors"
            style={{ background: 'var(--dsh-pill-bg)' }}
          >
            <MagnifyingGlass size={14} className="dsh-text-ter shrink-0" />
            <input
              type="text"
              value={sidebarSearch}
              onChange={(e) => setSidebarSearch(e.target.value)}
              placeholder="搜索对话…"
              className="w-full bg-transparent text-[12.5px] focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />
            {sidebarSearch && (
              <button
                type="button"
                onClick={() => setSidebarSearch('')}
                className="w-4 h-4 rounded-full flex items-center justify-center dsh-text-ter hover:text-[var(--dsh-text)] shrink-0"
                aria-label="清除搜索"
              >
                <X size={11} />
              </button>
            )}
          </div>
        </div>

        {/* 3. Workspace Row + Group Switcher + Filter Capsules (DSH Go DrawerFilterBar) */}
        <div className="px-2.5 pb-1.5 space-y-1.5 shrink-0">
          <div className="flex items-center justify-between gap-1">
            <button
              type="button"
              onClick={() => setActiveSheet(host ? 'picker' : 'pair')}
              className="dsh-key-btn h-7 px-2 flex items-center gap-1.5 min-w-0 max-w-[185px] text-left"
              title={activeWs ? `工作区：${activeWs.path}` : '选择工作区目录'}
            >
              <FolderSimple size={14} className="dsh-text-ter shrink-0" />
              <span className="text-[12px] font-medium truncate" style={{ color: 'var(--dsh-text-secondary)' }}>
                {activeWs ? activeWs.name : '最近对话'}
              </span>
              <CaretDown size={11} className="dsh-text-ter shrink-0" />
            </button>
            <button
              type="button"
              onClick={toggleGroupByWorkspace}
              className="dsh-key-btn h-7 px-2 flex items-center gap-1 text-[11px] shrink-0"
              title={groupByWorkspace ? '当前按工作区分组，点击切换为按时间' : '当前按时间分组，点击切换为按工作区'}
            >
              {groupByWorkspace ? <FolderSimple size={13} /> : <ClockCounterClockwise size={13} />}
              <span>{groupByWorkspace ? '工作区' : '时间'}</span>
            </button>
          </div>

          <div className="flex items-center gap-1 overflow-x-auto quiet-scroll">
            {([
              ['all', '全部', 0],
              ['running', '运行中', runningCount],
              ['unread', '未读', unreadCount]
            ] as const).map(([id, label, count]) => {
              const active = sidebarFilter === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSidebarFilter(id)}
                  className="h-[26px] px-2.5 rounded-full text-[11.5px] font-medium shrink-0 pressable transition-colors inline-flex items-center gap-1"
                  style={{
                    background: active ? 'var(--dsh-active-row)' : 'transparent',
                    color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)',
                    border: active
                      ? '1px solid color-mix(in srgb, var(--dsh-accent) 22%, transparent)'
                      : '1px solid transparent'
                  }}
                >
                  <span>{label}</span>
                  {count > 0 && <span className="font-mono text-[10.5px] tabular opacity-80">{count}</span>}
                </button>
              );
            })}
          </div>
        </div>

        {/* Whisper-thin inset divider */}
        <div className="mx-2.5 h-[0.5px] shrink-0" style={{ background: 'var(--dsh-hairline)' }} />

        {/* 4. Scrollable Session List (DSH Go SessionTile + ScrollEdgeFade) */}
        <div
          onScroll={() => {
            if (menuState) {
              setMenuState(null);
              setConfirmDeleteId(null);
            }
          }}
          className="flex-1 overflow-y-auto quiet-scroll dsh-scroll-fade px-2.5 py-2 space-y-2.5"
        >
          {[...groups.entries()].map(([gLabel, list]) => (
            <div key={gLabel} className="space-y-0.5">
              <div className="px-2.5 pb-0.5 text-[11px] font-medium dsh-text-ter select-none flex items-center gap-1">
                {gLabel === '已置顶' && <PushPin size={10} weight="fill" className="opacity-70" />}
                <span>{gLabel}</span>
              </div>
              {list.map((c) => {
                const active = c.id === activeChatId && !settingsOpen;
                const isMenuOpen = menuState?.chatId === c.id;
                const isRenaming = renamingId === c.id;
                const ws = host?.workspaces.find((w) => w.id === c.wsId);
                return (
                  <div
                    key={c.id}
                    data-active={active ? 'true' : 'false'}
                    data-menu-open={isMenuOpen ? 'true' : 'false'}
                    className="dsh-session-tile group relative w-full h-[38px] pl-2.5 pr-1.5 flex items-center justify-between gap-1"
                  >
                    {isRenaming ? (
                      <input
                        ref={renameInputRef}
                        type="text"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(c.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename(c.id);
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingId(null);
                          }
                        }}
                        className="w-full h-7 px-2 rounded-[8px] text-[13px] focus:outline-none"
                        style={{
                          background: 'var(--dsh-glass-strong)',
                          boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--dsh-accent) 45%, transparent)'
                        }}
                      />
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => selectChat(c.id)}
                          title={ws ? `${c.title} · ${ws.name}` : c.title}
                          className="flex-1 min-w-0 h-full flex items-center gap-1.5 text-left"
                        >
                          <span
                            className={`text-[13px] truncate ${active ? 'font-medium' : ''}`}
                            style={{ color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)' }}
                          >
                            {c.title}
                          </span>
                        </button>

                        {/* Status indicator (hidden on hover/focus/menu-open while actions take over) */}
                        {c.status === 'running' ? (
                          <span
                            className="dsh-session-dot w-[7px] h-[7px] rounded-full shrink-0 mr-1 animate-pulse"
                            style={{ background: 'var(--dsh-brand-blue)' }}
                            title="运行中"
                          />
                        ) : c.unread ? (
                          <span
                            className="dsh-session-dot w-[6px] h-[6px] rounded-full shrink-0 mr-1"
                            style={{ background: 'var(--dsh-text-secondary)' }}
                            title="未读"
                          />
                        ) : null}

                        {/* Trailing Archive + More actions */}
                        <div className="dsh-session-actions flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setArchiveChat(c.id, true);
                            }}
                            className="dsh-key-btn w-6 h-6 rounded-[7px] flex items-center justify-center"
                            title="归档对话"
                            aria-label={`归档「${c.title}」`}
                          >
                            <Archive size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openSessionMenu(c.id, e.currentTarget);
                            }}
                            data-active={isMenuOpen ? 'true' : 'false'}
                            className="dsh-key-btn w-6 h-6 rounded-[7px] flex items-center justify-center"
                            title="更多操作"
                            aria-label={`更多操作「${c.title}」`}
                            aria-haspopup="menu"
                            aria-expanded={isMenuOpen}
                          >
                            <DotsThree size={16} weight="bold" />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {visibleChats.length === 0 && (
            <div className="py-8 px-3 text-center text-xs dsh-text-ter leading-relaxed">
              {q
                ? `未找到匹配「${sidebarSearch.trim()}」的对话`
                : host
                  ? '暂无历史对话'
                  : '连接宿主机后，对话会显示在这里'}
            </div>
          )}
        </div>

        {/* Whisper-thin inset divider */}
        <div className="mx-2.5 h-[0.5px] shrink-0" style={{ background: 'var(--dsh-hairline)' }} />

        {/* 5. Bottom Identity & Utility Bar (DSH Go DesktopSidebar._Foot) */}
        <div className="px-2.5 py-2 relative shrink-0">
          <div
            ref={hostPopoverRef}
            aria-hidden={!hostPopoverOpen}
            data-open={hostPopoverOpen ? 'true' : 'false'}
            className="dsh-popover dsh-popover-bottom-left absolute left-2.5 right-2.5 bottom-14 dsh-composer rounded-[14px] p-1.5 space-y-0.5 z-40"
          >
            <div className="px-2.5 py-1 text-[10.5px] font-medium dsh-text-ter">已绑定宿主机</div>
            {hosts.length === 0 && (
              <div className="px-2.5 py-1.5 text-xs dsh-text-ter">暂无已绑定主机</div>
            )}
            {hosts.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => {
                  selectHost(h.id);
                  setHostPopoverOpen(false);
                }}
                className="dsh-session-tile w-full text-left px-2.5 py-1.5 text-xs flex items-center justify-between gap-2"
                data-active={h.id === host?.id ? 'true' : 'false'}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: h.status === 'online' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)' }}
                  />
                  <div className="min-w-0">
                    <div className="truncate font-medium">{h.name}</div>
                    <div className="text-[10.5px] dsh-text-ter truncate">{h.detail}</div>
                  </div>
                </div>
              </button>
            ))}
            <div className="mx-1.5 my-1 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
            <button
              type="button"
              onClick={() => {
                setHostPopoverOpen(false);
                setActiveSheet('pair');
              }}
              className="w-full py-1.5 rounded-[10px] text-xs font-medium pressable hover:bg-[var(--dsh-pill-bg)]"
              style={{ color: 'var(--dsh-accent)' }}
            >
              ＋ 连接新主机（8 位码 / 扫码）
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              ref={hostTriggerRef}
              type="button"
              onClick={() => (host ? setHostPopoverOpen((v) => !v) : setActiveSheet('pair'))}
              aria-expanded={hostPopoverOpen}
              className="dsh-key-btn flex-1 min-w-0 h-10 px-2 flex items-center gap-2 text-left"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: host?.status === 'online' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)' }}
              />
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-medium truncate leading-tight" style={{ color: 'var(--dsh-text)' }}>
                  {host ? host.name : '未连接宿主机'}
                </div>
                <div className="text-[10.5px] dsh-text-ter truncate leading-tight mt-[1px]">
                  {host ? host.detail : '点击输入 8 位配对码'}
                </div>
              </div>
            </button>
            {(clientUpdate.phase === 'downloading' ||
              clientUpdate.phase === 'ready' ||
              clientUpdate.phase === 'installing' ||
              clientUpdate.phase === 'native_required') && (
              <button
                type="button"
                onClick={() => {
                  if (clientUpdate.phase === 'downloading' || clientUpdate.phase === 'installing') {
                    openSettings('about');
                  } else {
                    void applyClientUpdate();
                  }
                }}
                className="dsh-key-btn w-8 h-8 flex items-center justify-center shrink-0 relative"
                style={{
                  color: 'var(--dsh-accent)',
                  background: 'color-mix(in srgb, var(--dsh-accent) 12%, transparent)'
                }}
                title={
                  clientUpdate.phase === 'downloading'
                    ? `正在后台下载新版本 v${clientUpdate.availableVersion || ''} (${clientUpdate.progressPct ?? 0}%)`
                    : clientUpdate.phase === 'installing'
                      ? '正在应用更新…'
                      : clientUpdate.phase === 'native_required'
                        ? `发现新版本 v${clientUpdate.availableVersion || ''}，需更新安装包`
                        : clientUpdate.platform === 'desktop-tauri'
                          ? `新版本 v${clientUpdate.availableVersion || ''} 已下载就绪，点击安装并重启`
                          : clientUpdate.platform === 'mobile-capacitor'
                            ? `新版本 v${clientUpdate.availableVersion || ''} 已就绪，点击应用更新`
                            : `发现新版本 v${clientUpdate.availableVersion || ''}，点击刷新页面`
                }
                aria-label="应用更新"
              >
                {clientUpdate.phase === 'downloading' ? (
                  <ArrowCircleDown size={17} className="animate-pulse" />
                ) : (
                  <ArrowCircleUp size={17} weight="fill" />
                )}
                {clientUpdate.phase === 'ready' && (
                  <span
                    className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full"
                    style={{ background: 'var(--dsh-ok)' }}
                  />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setLeftOpenOverlay(false);
                setActiveSheet('features');
              }}
              className="dsh-key-btn w-8 h-8 flex items-center justify-center shrink-0"
              title="全部功能"
              aria-label="全部功能"
            >
              <SquaresFour size={17} />
            </button>
            <button
              type="button"
              onClick={() => (settingsOpen ? closeSettings() : openSettings('hub'))}
              data-active={settingsOpen ? 'true' : 'false'}
              className="dsh-key-btn w-8 h-8 flex items-center justify-center shrink-0 relative"
              title="设置"
              aria-label="设置"
            >
              <GearSix size={17} />
              {(hostUpdate?.state === 'staged' ||
                hostUpdate?.state === 'waiting_idle' ||
                Boolean(hostUpdate?.rollbackFrom)) && (
                <span
                  className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full"
                  style={{ background: hostUpdate?.rollbackFrom ? 'var(--dsh-warn)' : 'var(--dsh-accent)' }}
                />
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Floating Session Actions Popover (fixed position so never clipped by sidebar scroll mask) */}
      {menuState && menuChat && (
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-50 w-[172px] dsh-composer rounded-[13px] p-1 space-y-0.5 shadow-xl dsh-tab-enter"
          style={{
            left: `${menuState.left}px`,
            ...(menuState.top !== undefined ? { top: `${menuState.top}px` } : { bottom: `${menuState.bottom}px` })
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              togglePinChat(menuChat.id);
              setMenuState(null);
            }}
            className="w-full h-8 px-2.5 rounded-[9px] flex items-center gap-2 text-xs text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <PushPin size={14} weight={menuChat.pinned ? 'fill' : 'regular'} className="dsh-text-sec shrink-0" />
            <span>{menuChat.pinned ? '取消置顶' : '置顶对话'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setRenameDraft(menuChat.title);
              setRenamingId(menuChat.id);
              setMenuState(null);
            }}
            className="w-full h-8 px-2.5 rounded-[9px] flex items-center gap-2 text-xs text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <PencilSimple size={14} className="dsh-text-sec shrink-0" />
            <span>重命名</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setArchiveChat(menuChat.id, true);
              setMenuState(null);
            }}
            className="w-full h-8 px-2.5 rounded-[9px] flex items-center gap-2 text-xs text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <Archive size={14} className="dsh-text-sec shrink-0" />
            <span>归档对话</span>
          </button>
          <div className="mx-2 my-0.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              if (confirmDeleteId === menuChat.id) {
                deleteChat(menuChat.id);
                setMenuState(null);
                setConfirmDeleteId(null);
              } else {
                setConfirmDeleteId(menuChat.id);
              }
            }}
            className="w-full h-8 px-2.5 rounded-[9px] flex items-center gap-2 text-xs text-left pressable transition-colors"
            style={{
              color: 'var(--dsh-err)',
              background:
                confirmDeleteId === menuChat.id
                  ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                  : 'transparent'
            }}
          >
            <Trash size={14} className="shrink-0" />
            <span className={confirmDeleteId === menuChat.id ? 'font-semibold' : ''}>
              {confirmDeleteId === menuChat.id ? '再次点击确认删除' : '删除会话'}
            </span>
          </button>
        </div>
      )}
    </aside>
  );
}
