import React, { useRef, useState } from 'react';
import {
  CaretDown,
  ClockCounterClockwise,
  FolderSimple,
  GearSix,
  MagnifyingGlass,
  NotePencil,
  SidebarSimple,
  SquaresFour,
  X
} from '@phosphor-icons/react';
import { LAYOUT_LIMITS, type AdaptiveLayoutPlan } from '../lib/layout';
import { useAppStore } from '../store/useAppStore';

export function Sidebar({
  plan,
  onToggleLeft
}: {
  plan: AdaptiveLayoutPlan;
  onToggleLeft?: () => void;
}) {
  const {
    hosts,
    activeHostId,
    activeChatId,
    blankWsId,
    sidebarFilter,
    sidebarSearch,
    groupByWorkspace,
    leftOpenOverlay,
    leftWidth,
    settingsOpen,
    selectHost,
    selectChat,
    setSidebarFilter,
    setSidebarSearch,
    toggleGroupByWorkspace,
    openSettings,
    closeSettings,
    setActiveSheet,
    setLeftOpenOverlay
  } = useAppStore();

  const [hostPopoverOpen, setHostPopoverOpen] = useState(false);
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

  const allChats = host?.chats ?? [];
  const runningCount = allChats.filter((c) => c.status === 'running').length;
  const unreadCount = allChats.filter((c) => c.unread).length;

  const q = sidebarSearch.trim().toLowerCase();
  const visibleChats = allChats.filter((c) => {
    if (sidebarFilter === 'running' && c.status !== 'running') return false;
    if (sidebarFilter === 'unread' && !c.unread) return false;
    const textPool = `${c.title} ${c.turns.map((t) => t.userText).join(' ')}`.toLowerCase();
    if (q && !textPool.includes(q)) return false;
    return true;
  });

  const groups = new Map<string, typeof visibleChats>();
  for (const chat of visibleChats) {
    const ws = host?.workspaces.find((w) => w.id === chat.wsId);
    const key = groupByWorkspace ? ws?.name || '未分组' : chat.group;
    const arr = groups.get(key) ?? [];
    arr.push(chat);
    groups.set(key, arr);
  }

  const leftVisible = leftIsDocked ? leftDockedVisible : leftOpenOverlay;

  return (
    <aside
      aria-hidden={!leftVisible}
      className={`dsh-sidebar flex flex-col shrink-0 overflow-hidden z-30 dsh-panel-motion ${
        !leftIsDocked ? 'absolute inset-y-0 left-0 shadow-2xl' : ''
      }`}
      style={
        !leftIsDocked
          ? {
              width: plan.tier === 'phone' ? 'min(284px, 84%)' : '280px',
              borderRightWidth: 1,
              transform: leftOpenOverlay ? 'translateX(0)' : 'translateX(-104%)',
              opacity: leftOpenOverlay ? 1 : 0,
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
      <div className="flex-1 overflow-y-auto quiet-scroll dsh-scroll-fade px-2.5 py-2 space-y-2.5">
        {[...groups.entries()].map(([gLabel, list]) => (
          <div key={gLabel} className="space-y-0.5">
            <div className="px-2.5 pb-0.5 text-[11px] font-medium dsh-text-ter select-none">{gLabel}</div>
            {list.map((c) => {
              const active = c.id === activeChatId && !settingsOpen;
              const ws = host?.workspaces.find((w) => w.id === c.wsId);
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => selectChat(c.id)}
                  data-active={active ? 'true' : 'false'}
                  title={ws ? `${c.title} · ${ws.name}` : c.title}
                  className="dsh-session-tile w-full h-[38px] px-2.5 flex items-center justify-between gap-2 text-left"
                >
                  <span
                    className={`text-[13px] truncate ${active ? 'font-medium' : ''}`}
                    style={{ color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)' }}
                  >
                    {c.title}
                  </span>
                  {c.status === 'running' ? (
                    <span
                      className="w-[7px] h-[7px] rounded-full shrink-0 animate-pulse"
                      style={{ background: 'var(--dsh-brand-blue)' }}
                      title="运行中"
                    />
                  ) : c.unread ? (
                    <span
                      className="w-[6px] h-[6px] rounded-full shrink-0"
                      style={{ background: 'var(--dsh-text-secondary)' }}
                      title="未读"
                    />
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
        {visibleChats.length === 0 && (
          <div className="py-8 px-3 text-center text-xs dsh-text-ter space-y-2">
            <div>
              {q
                ? `未找到匹配「${sidebarSearch.trim()}」的对话`
                : host
                  ? '暂无历史对话'
                  : '尚未连接任何宿主机'}
            </div>
            {!host && (
              <button
                type="button"
                onClick={() => setActiveSheet('pair')}
                className="px-3.5 h-8 rounded-full dsh-accent-btn text-xs font-medium"
              >
                连接宿主机
              </button>
            )}
          </div>
        )}
      </div>

      {/* Whisper-thin inset divider */}
      <div className="mx-2.5 h-[0.5px] shrink-0" style={{ background: 'var(--dsh-hairline)' }} />

      {/* 5. Bottom Identity & Utility Bar (DSH Go DesktopSidebar._Foot) */}
      <div className="px-2.5 py-2 relative shrink-0">
        <div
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
            type="button"
            onClick={() => (host ? setHostPopoverOpen((v) => !v) : setActiveSheet('pair'))}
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
            className="dsh-key-btn w-8 h-8 flex items-center justify-center shrink-0"
            title="设置"
            aria-label="设置"
          >
            <GearSix size={17} />
          </button>
        </div>
      </div>
      </div>
    </aside>
  );
}
