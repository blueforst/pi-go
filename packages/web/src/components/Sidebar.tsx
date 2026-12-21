import React, { useState } from 'react';
import {
  Desktop,
  FolderSimple,
  GearSix,
  List,
  MagnifyingGlass,
  Plus,
  SquaresFour
} from '@phosphor-icons/react';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { useAppStore } from '../store/useAppStore';

export function Sidebar({
  plan,
  onToggleLeft
}: {
  plan: AdaptiveLayoutPlan;
  onToggleLeft: () => void;
}) {
  const {
    hosts,
    activeHostId,
    activeChatId,
    sidebarFilter,
    sidebarSearch,
    groupByWorkspace,
    leftOpenOverlay,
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
  const showLeftRail = plan.leftMode === 'rail';
  const leftIsOverlay = plan.leftMode !== 'sidebar';

  const q = sidebarSearch.trim().toLowerCase();
  const visibleChats = (host?.chats ?? []).filter((c) => {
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

  return (
    <>
      {showLeftRail && (
        <nav className="w-[68px] py-3 flex flex-col items-center justify-between shrink-0 z-10 dsh-sidebar">
          <div className="flex flex-col items-center gap-2.5">
            <button
              type="button"
              onClick={onToggleLeft}
              className="w-11 h-11 rounded-full dsh-glass-pill flex items-center justify-center pressable"
              title="展开对话列表"
            >
              <List size={19} />
            </button>
            <button
              type="button"
              onClick={() => selectChat(null)}
              className="w-11 h-11 rounded-full dsh-soft-btn flex items-center justify-center"
              title="新对话"
            >
              <Plus size={19} weight="regular" />
            </button>
            <button
              type="button"
              onClick={() => setActiveSheet(host ? 'picker' : 'pair')}
              className="w-11 h-11 rounded-full dsh-glass-pill flex items-center justify-center pressable"
              title={host ? '工作区目录' : '连接宿主机'}
            >
              <FolderSimple size={19} />
            </button>
          </div>
          <div className="flex flex-col items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setLeftOpenOverlay(true);
                setHostPopoverOpen(true);
              }}
              className="w-11 h-11 rounded-full dsh-glass-pill flex items-center justify-center pressable relative"
              title={host ? `当前主机：${host.name}` : '未连接宿主机'}
            >
              <Desktop size={18} />
              <span
                className="w-2 h-2 rounded-full absolute top-2.5 right-2.5"
                style={{ background: host?.status === 'online' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)' }}
              />
            </button>
            <button
              type="button"
              onClick={() => setActiveSheet('features')}
              className="w-11 h-11 rounded-full dsh-glass-pill flex items-center justify-center pressable"
              title="全部功能"
            >
              <SquaresFour size={19} />
            </button>
            <button
              type="button"
              onClick={() => (settingsOpen ? closeSettings() : openSettings('hub'))}
              className="w-11 h-11 rounded-full dsh-glass-pill flex items-center justify-center pressable"
              style={{ color: settingsOpen ? 'var(--dsh-accent)' : undefined }}
              title="设置"
            >
              <GearSix size={19} />
            </button>
          </div>
        </nav>
      )}

      <aside
        className={`dsh-sidebar flex flex-col shrink-0 z-30 dsh-panel-motion ${
          leftIsOverlay ? 'absolute inset-y-0 left-0 shadow-2xl' : ''
        }`}
        style={
          leftIsOverlay
            ? {
                width: plan.tier === 'phone' ? 'min(290px, 84%)' : '300px',
                transform: leftOpenOverlay ? 'translateX(0)' : 'translateX(-104%)',
                opacity: leftOpenOverlay ? 1 : 0,
                pointerEvents: leftOpenOverlay ? 'auto' : 'none'
              }
            : {
                width: `${plan.leftWidth}px`,
                transform: 'none',
                opacity: 1
              }
        }
      >
        <div className="px-3.5 pt-3.5 pb-2.5 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-[17px] font-bold tracking-tight">Pi-Go</span>
            <button
              type="button"
              onClick={toggleGroupByWorkspace}
              className="px-2 py-0.5 rounded-full text-[11px] dsh-text-sec pressable"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              {groupByWorkspace ? '按工作区' : '按时间'}
            </button>
          </div>
          <button
            type="button"
            onClick={() => selectChat(null)}
            className="dsh-soft-btn rounded-full px-3 py-1.5 text-xs font-medium flex items-center gap-1"
          >
            <Plus size={14} weight="regular" />
            <span>新对话</span>
          </button>
        </div>

        <div className="px-3.5 pb-2.5 space-y-2 shrink-0">
          <div className="flex items-center gap-2 px-3 h-9 rounded-full" style={{ background: 'var(--dsh-pill-bg)' }}>
            <MagnifyingGlass size={15} className="dsh-text-ter shrink-0" />
            <input
              type="text"
              value={sidebarSearch}
              onChange={(e) => setSidebarSearch(e.target.value)}
              placeholder="搜索对话…"
              className="w-full bg-transparent text-xs focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />
          </div>
          <div className="flex items-center gap-1.5">
            {([
              ['all', '全部'],
              ['running', '运行中'],
              ['unread', '未读']
            ] as const).map(([id, label]) => {
              const active = sidebarFilter === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSidebarFilter(id)}
                  className="px-2.5 py-1 rounded-full text-xs font-medium pressable"
                  style={{
                    background: active ? 'var(--dsh-pill-active-bg)' : 'var(--dsh-pill-bg)',
                    color: active ? 'var(--dsh-pill-active-fg)' : 'var(--dsh-text-secondary)'
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto quiet-scroll px-2.5 pb-3 space-y-3">
          {[...groups.entries()].map(([gLabel, list]) => (
            <div key={gLabel} className="space-y-0.5">
              <div className="px-2 py-1 text-[11px] font-medium dsh-text-ter">{gLabel}</div>
              {list.map((c) => {
                const active = c.id === activeChatId && !settingsOpen;
                const ws = host?.workspaces.find((w) => w.id === c.wsId);
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => selectChat(c.id)}
                    className="w-full text-left px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 pressable hover:bg-[var(--dsh-pill-bg)]"
                    style={{ background: active ? 'var(--dsh-active-row)' : undefined }}
                  >
                    <div className="min-w-0">
                      <div className={`text-[13px] truncate ${active ? 'font-semibold' : ''}`}>{c.title}</div>
                      <div className="text-[11px] dsh-text-ter truncate mt-0.5">
                        {ws?.name || '默认'} · {c.model}
                      </div>
                    </div>
                    {c.status === 'running' ? (
                      <span className="quiet-arc shrink-0" />
                    ) : c.unread ? (
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: 'var(--dsh-accent)' }} />
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
          {visibleChats.length === 0 && (
            <div className="py-10 px-3 text-center text-xs dsh-text-ter space-y-2">
              <div>{host ? '该宿主机暂无历史对话' : '尚未连接任何宿主机'}</div>
              {!host && (
                <button
                  type="button"
                  onClick={() => setActiveSheet('pair')}
                  className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-medium"
                >
                  连接宿主机
                </button>
              )}
            </div>
          )}
        </div>

        <div className="p-2.5 dsh-hair-t relative shrink-0">
          <div
            aria-hidden={!hostPopoverOpen}
            data-open={hostPopoverOpen ? 'true' : 'false'}
            className="dsh-popover dsh-popover-bottom-left absolute left-2.5 right-2.5 bottom-16 dsh-composer rounded-2xl p-2 space-y-1 z-40"
          >
            <div className="px-2 py-1 text-[11px] dsh-text-ter">已绑定宿主机</div>
            {hosts.length === 0 && (
              <div className="px-2 py-2 text-xs dsh-text-ter">暂无已绑定主机</div>
            )}
            {hosts.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => {
                  selectHost(h.id);
                  setHostPopoverOpen(false);
                }}
                className="w-full text-left px-2.5 py-2 rounded-xl text-xs flex items-center justify-between gap-2 pressable"
                style={{ background: h.id === host?.id ? 'var(--dsh-active-row)' : 'transparent' }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: h.status === 'online' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)' }}
                  />
                  <div className="min-w-0">
                    <div className="truncate font-medium">{h.name}</div>
                    <div className="text-[11px] dsh-text-ter truncate">{h.detail}</div>
                  </div>
                </div>
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setHostPopoverOpen(false);
                setActiveSheet('pair');
              }}
              className="w-full py-2 rounded-xl text-xs font-semibold pressable hover:bg-[var(--dsh-pill-bg)]"
              style={{ color: 'var(--dsh-accent)' }}
            >
              ＋ 连接新主机（8 位码 / 扫码）
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => (host ? setHostPopoverOpen((v) => !v) : setActiveSheet('pair'))}
              className="flex-1 min-w-0 h-10 px-3 rounded-full dsh-glass-pill flex items-center gap-2 text-left pressable"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: host?.status === 'online' ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)' }}
              />
              <div className="min-w-0">
                <div className="text-xs font-semibold truncate">{host ? host.name : '未连接宿主机'}</div>
                <div className="text-[10.5px] dsh-text-ter truncate">{host ? host.shortStatus : '点击输入 8 位配对码'}</div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => {
                setLeftOpenOverlay(false);
                setActiveSheet('features');
              }}
              className="w-10 h-10 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
              title="全部功能"
            >
              <SquaresFour size={18} />
            </button>
            <button
              type="button"
              onClick={() => (settingsOpen ? closeSettings() : openSettings('hub'))}
              className="w-10 h-10 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
              style={{ color: settingsOpen ? 'var(--dsh-accent)' : undefined }}
              title="设置"
            >
              <GearSix size={18} />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
