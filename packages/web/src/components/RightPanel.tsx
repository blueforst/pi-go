import { selectHostInfo, createInspectorSelector } from '../store/sessionSelectors';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowsOutSimple,
  Check,
  DotsSixVertical,
  Minus,
  PencilSimple,
  Plus,
  PuzzlePiece,
  X
} from '@phosphor-icons/react';
import { clampThinkingLevel } from '@pi-go/protocol';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { BUILTIN_OVERVIEW_WIDGETS, resolveOrderedOverviewWidgets } from '../lib/overviewWidgets';
import { pluginRegistry, type OverviewWidgetContext } from '../lib/plugins';
import { BUILTIN_SLASH_COMMANDS, type SettingsPage, useAppStore } from '../store/useAppStore';
import { ConversationDetail } from './ConversationDetail';

const BUILTIN_TABS = [
  { id: 'trajectory', label: '轨迹' },
  { id: 'context', label: '上下文' },
  { id: 'changes', label: '改动' },
  { id: 'files', label: '文件' },
  { id: 'tree', label: '分支' },
  { id: 'usage', label: '用量' }
];

export function RightPanel({ plan }: { plan: AdaptiveLayoutPlan }) {
  const {
    activeChatId,
    blankWsId,
    providers,
    activeModelKey,
    activeThinking,
    rightView,
    detailTab,
    rightExpanded,
    steerMode,
    enabledPlugins,
    hostCommands,
    overviewWidgetIds,
    dismissedOverviewWidgetIds,
    setRightOpen,
    setRightExpanded,
    setRightView,
    setDetailTab,
    toggleOverviewWidget,
    moveOverviewWidget,
    reorderOverviewWidget,
    resetOverviewWidgets,
    toggleSteerMode,
    openSettings,
    setActiveSheet,
    sendMessageOrCommand
  } = useAppStore(
    useShallow((s) => ({
      activeChatId: s.activeChatId,
      blankWsId: s.blankWsId,
      providers: s.providers,
      activeModelKey: s.activeModelKey,
      activeThinking: s.activeThinking,
      rightView: s.rightView,
      detailTab: s.detailTab,
      rightExpanded: s.rightExpanded,
      steerMode: s.steerMode,
      enabledPlugins: s.enabledPlugins,
      hostCommands: s.hostCommands,
      overviewWidgetIds: s.overviewWidgetIds,
      dismissedOverviewWidgetIds: s.dismissedOverviewWidgetIds,
      setRightOpen: s.setRightOpen,
      setRightExpanded: s.setRightExpanded,
      setRightView: s.setRightView,
      setDetailTab: s.setDetailTab,
      toggleOverviewWidget: s.toggleOverviewWidget,
      moveOverviewWidget: s.moveOverviewWidget,
      reorderOverviewWidget: s.reorderOverviewWidget,
      resetOverviewWidgets: s.resetOverviewWidgets,
      toggleSteerMode: s.toggleSteerMode,
      openSettings: s.openSettings,
      setActiveSheet: s.setActiveSheet,
      sendMessageOrCommand: s.sendMessageOrCommand
    }))
  );

  const [editingOverview, setEditingOverview] = useState(false);
  const [dragState, setDragState] = useState<{ id: string; offsetY: number } | null>(null);
  const [nowTs, setNowTs] = useState(() => Date.now());
  const widgetItemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeIdsRef = useRef<string[]>([]);
  const dragSessionRef = useRef<{ id: string; pointerId: number; lastY: number; offsetY: number } | null>(null);

  // Re-render automatically whenever a plugin registers/unregisters custom overview widgets or tabs
  const pluginVersion = useSyncExternalStore(pluginRegistry.subscribe, pluginRegistry.getVersion);

  const host = useAppStore(useShallow(selectHostInfo));
  const selectInspectorChat = useMemo(createInspectorSelector, []);
  const chat = useAppStore(plan.effectiveRightOpen ? selectInspectorChat : () => null);
  const ws = host?.workspaces.find((w) => w.id === (chat?.wsId ?? blankWsId)) ?? host?.workspaces[0] ?? null;

  // Single-pass static overview summary: independent of the 1s running clock so
  // long sessions never re-scan turns or clone all steps every second.
  const chatOverviewBase = useMemo(() => {
    if (!chat) return null;
    const turns = chat.turns;
    let stepCount = 0;
    let changedFileCount = 0;
    let baseDurationMs = 0;
    let activeTurnStartedAt: number | undefined;
    let totalInput = 0;
    let totalOutput = 0;
    let cacheRead = 0;
    let totalTokens = 0;
    let latestInput = 0;
    let latestTps: number | undefined;

    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      stepCount += t.steps.length;
      if (typeof t.durationMs === 'number' && t.durationMs > 0) {
        baseDurationMs += t.durationMs;
      } else if (chat.status === 'running' && i === turns.length - 1 && t.startedAt) {
        activeTurnStartedAt = t.startedAt;
      }
      if (t.usage) {
        totalInput += t.usage.input;
        totalOutput += t.usage.output;
        cacheRead += t.usage.cacheRead ?? 0;
        totalTokens += t.usage.totalTokens ?? t.usage.input + t.usage.output;
        // Context occupancy = full prompt size (uncached input + cache reads/writes).
        const promptTok = t.usage.input + (t.usage.cacheRead ?? 0) + (t.usage.cacheWrite ?? 0);
        if (promptTok > 0) latestInput = promptTok;
      }
      if (typeof t.tps === 'number' && t.tps > 0) {
        latestTps = t.tps;
      }
    }

    // Overview widgets only display top changed files and the latest few steps.
    // The same file may be touched in several turns: merge per path.
    const fileAgg = new Map<string, { name: string; path: string; add: number; del: number }>();
    for (let i = 0; i < turns.length; i++) {
      for (const f of turns[i]!.changedFiles) {
        const add = parseInt(f.add.replace('+', ''), 10) || 0;
        const del = parseInt(f.del.replace('-', ''), 10) || 0;
        const prev = fileAgg.get(f.path);
        if (prev) {
          prev.add += add;
          prev.del += del;
        } else if (fileAgg.size < 40) {
          fileAgg.set(f.path, { name: f.name, path: f.path, add, del });
        }
      }
    }
    const changedFiles = [...fileAgg.values()].map((f) => ({ name: f.name, path: f.path, add: `+${f.add}`, del: `-${f.del}` }));
    changedFileCount = fileAgg.size;

    const recentStepsRev: Array<{ kind: 'read' | 'edit' | 'run' | 'think'; text: string; running?: boolean }> = [];
    for (let i = turns.length - 1; i >= 0 && recentStepsRev.length < 20; i--) {
      const steps = turns[i]!.steps;
      for (let j = steps.length - 1; j >= 0 && recentStepsRev.length < 20; j--) {
        const s = steps[j]!;
        recentStepsRev.push({ kind: s.kind, text: s.text, running: s.running });
      }
    }
    const recentSteps = recentStepsRev.reverse();

    const cacheDenom = totalInput + cacheRead;
    const cacheHitRate = cacheDenom > 0 ? Number(((cacheRead / cacheDenom) * 100).toFixed(1)) : undefined;

    return {
      id: chat.id,
      title: chat.title,
      status: chat.status,
      model: chat.model,
      turnCount: typeof chat.totalTurns === 'number' ? Math.max(chat.totalTurns, turns.length) : turns.length,
      stepCount,
      baseDurationMs,
      activeTurnStartedAt,
      compactionCount: chat.compactionCount ?? 0,
      changedFileCount,
      changedFiles,
      recentSteps,
      usage: {
        latestInput,
        totalInput,
        totalOutput,
        cacheRead,
        totalTokens,
        ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
        ...(latestTps !== undefined ? { tps: latestTps } : {})
      }
    };
  }, [chat]);

  const isChatRunning = chat?.status === 'running' && rightView === 'overview';
  useEffect(() => {
    if (!isChatRunning) return;
    setNowTs(Date.now());
    const id = window.setInterval(() => setNowTs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isChatRunning]);

  const rightVisible = plan.effectiveRightOpen;
  const caps = useMemo(
    () => ({
      commands: [...BUILTIN_SLASH_COMMANDS, ...hostCommands],
      statusKeys: enabledPlugins.magicContext ? ['magic-context'] : []
    }),
    [hostCommands, enabledPlugins.magicContext]
  );

  const pluginTabs = useMemo(
    () => pluginRegistry.getRightPanelTabs(caps),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [caps, pluginVersion]
  );

  const pluginOverviewWidgets = useMemo(
    () => pluginRegistry.getOverviewCards(caps),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [caps, pluginVersion]
  );

  const allOverviewWidgets = useMemo(
    () => [...BUILTIN_OVERVIEW_WIDGETS, ...pluginOverviewWidgets],
    [pluginOverviewWidgets]
  );

  const { active: activeWidgets, available: availableWidgets } = useMemo(
    () => resolveOrderedOverviewWidgets(allOverviewWidgets, overviewWidgetIds, dismissedOverviewWidgetIds),
    [allOverviewWidgets, overviewWidgetIds, dismissedOverviewWidgetIds]
  );

  const activeWidgetIds = useMemo(() => activeWidgets.map((w) => w.id), [activeWidgets]);

  const activeModelObj = useMemo(() => {
    if (!activeModelKey || !activeModelKey.includes('/')) return null;
    const slash = activeModelKey.indexOf('/');
    const providerId = activeModelKey.slice(0, slash);
    const modelId = activeModelKey.slice(slash + 1);
    const prov = providers.find((p) => p.id === providerId);
    const model = prov?.models.find((m) => m.id === modelId);
    if (!prov || !model) return null;
    return {
      key: activeModelKey,
      providerId,
      modelId,
      name: model.shortName || model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      vision: model.vision,
      video: model.video,
      thinking: clampThinkingLevel(model.thinkingLevels, activeThinking),
      thinkingLevels: model.thinkingLevels
    };
  }, [activeModelKey, activeThinking, providers]);

  const overviewCtx: OverviewWidgetContext = useMemo(
    () => ({
      sessionId: activeChatId,
      host: host
        ? {
            id: host.id,
            name: host.name,
            status: host.status,
            detail: host.detail
          }
        : null,
      workspace: ws
        ? {
            id: ws.id,
            name: ws.name,
            path: ws.path,
            branch: ws.branch
          }
        : null,
      chat: chatOverviewBase
        ? {
            id: chatOverviewBase.id,
            title: chatOverviewBase.title,
            status: chatOverviewBase.status,
            model: chatOverviewBase.model,
            turnCount: chatOverviewBase.turnCount,
            stepCount: chatOverviewBase.stepCount,
            runDurationMs:
              chatOverviewBase.baseDurationMs +
              (chatOverviewBase.activeTurnStartedAt ? Math.max(0, nowTs - chatOverviewBase.activeTurnStartedAt) : 0),
            compactionCount: chatOverviewBase.compactionCount,
            changedFileCount: chatOverviewBase.changedFileCount,
            changedFiles: chatOverviewBase.changedFiles,
            recentSteps: chatOverviewBase.recentSteps,
            usage: chatOverviewBase.usage
          }
        : null,
      activeModel: activeModelObj,
      steerMode,
      actions: {
        openDetailTab: (tabId: string) => {
          setEditingOverview(false);
          setRightView('detail');
          setDetailTab(tabId);
        },
        openSettings: (page?: string, providerId?: string | null, modelId?: string | null) => {
          openSettings((page as SettingsPage | undefined) ?? 'hub', providerId, modelId);
        },
        openSheet: (sheet) => setActiveSheet(sheet),
        toggleSteerMode,
        sendCommand: (text: string) => sendMessageOrCommand(text)
      }
    }),
    [
      activeChatId,
      host,
      ws,
      chatOverviewBase,
      nowTs,
      activeModelObj,
      steerMode,
      setRightView,
      setDetailTab,
      openSettings,
      setActiveSheet,
      toggleSteerMode,
      sendMessageOrCommand
    ]
  );

  const extraPluginTabs = pluginTabs.filter((t) => !t.replacesTab);
  const detailTabs = [
    ...BUILTIN_TABS.filter((t) => enabledPlugins[t.id] !== false).map((t) => {
      const override = pluginRegistry.getTabOverride(t.id, caps);
      return { id: t.id, label: override?.label ?? t.label };
    }),
    ...extraPluginTabs.map((t) => ({ id: t.id, label: t.label }))
  ];

  const availableBuiltins = availableWidgets.filter((w) => w.category !== 'plugin');
  const availablePluginWidgets = availableWidgets.filter((w) => w.category === 'plugin');
  activeIdsRef.current = activeWidgetIds;

  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);

  const startWidgetDrag = (widgetId: string) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('[data-no-drag="true"]')) return;
    // On touch devices, initiate drag only from the grip handle so scrolling remains natural
    if (e.pointerType === 'touch' && !target?.closest('[data-drag-handle="true"]')) return;

    e.preventDefault();
    dragCleanupRef.current?.();
    const session = { id: widgetId, pointerId: e.pointerId, lastY: e.clientY, offsetY: 0 };
    dragSessionRef.current = session;
    setDragState({ id: widgetId, offsetY: 0 });

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'grabbing';

    const onMove = (ev: PointerEvent) => {
      const s = dragSessionRef.current;
      if (!s || s.pointerId !== ev.pointerId) return;
      const dy = ev.clientY - s.lastY;
      s.lastY = ev.clientY;
      s.offsetY += dy;

      const ids = activeIdsRef.current;
      const curIdx = ids.indexOf(s.id);
      const curEl = widgetItemRefs.current.get(s.id);
      if (curIdx >= 0 && curEl) {
        const curRect = curEl.getBoundingClientRect();
        const curCenterY = curRect.top + curRect.height / 2;
        const curSlotTop = curRect.top - s.offsetY;
        const curSlotBottom = curRect.bottom - s.offsetY;

        if (curIdx > 0) {
          const prevId = ids[curIdx - 1]!;
          const prevEl = widgetItemRefs.current.get(prevId);
          if (prevEl) {
            const prevRect = prevEl.getBoundingClientRect();
            if (curCenterY < prevRect.top + prevRect.height / 2) {
              const shiftUp = Math.max(1, curSlotTop - prevRect.top);
              s.offsetY += shiftUp;
              const nextIds = [...ids];
              const [item] = nextIds.splice(curIdx, 1);
              nextIds.splice(curIdx - 1, 0, item!);
              activeIdsRef.current = nextIds;
              reorderOverviewWidget(s.id, curIdx - 1, ids);
            }
          }
        }

        const updatedIds = activeIdsRef.current;
        const updatedIdx = updatedIds.indexOf(s.id);
        if (updatedIdx === curIdx && curIdx < updatedIds.length - 1) {
          const nextId = updatedIds[curIdx + 1]!;
          const nextEl = widgetItemRefs.current.get(nextId);
          if (nextEl) {
            const nextRect = nextEl.getBoundingClientRect();
            if (curCenterY > nextRect.top + nextRect.height / 2) {
              const shiftDown = Math.max(1, nextRect.bottom - curSlotBottom);
              s.offsetY -= shiftDown;
              const nextIds = [...updatedIds];
              const [item] = nextIds.splice(curIdx, 1);
              nextIds.splice(curIdx + 1, 0, item!);
              activeIdsRef.current = nextIds;
              reorderOverviewWidget(s.id, curIdx + 1, updatedIds);
            }
          }
        }
      }

      setDragState({ id: s.id, offsetY: s.offsetY });
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      dragSessionRef.current = null;
      dragCleanupRef.current = null;
      setDragState(null);
    };

    const onEnd = (ev: PointerEvent) => {
      if (dragSessionRef.current && ev.pointerId !== dragSessionRef.current.pointerId) return;
      cleanup();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const containerStyle: React.CSSProperties =
    plan.tier === 'phone'
      ? {
          width: '100%',
          background: 'linear-gradient(180deg, var(--dsh-bg-top) 0%, var(--dsh-bg-bottom) 100%)',
          borderLeftWidth: 0,
          transform: rightVisible ? 'translateX(0)' : 'translateX(105%)',
          pointerEvents: rightVisible ? 'auto' : 'none'
        }
      : !plan.rightIsDocked
        ? {
            width: rightExpanded ? 'min(680px, 84%)' : 'min(360px, 86%)',
            background: 'linear-gradient(180deg, var(--dsh-bg-top) 0%, var(--dsh-bg-bottom) 100%)',
            borderLeftWidth: 1,
            transform: rightVisible ? 'translateX(0)' : 'translateX(105%)',
            pointerEvents: rightVisible ? 'auto' : 'none'
          }
        : {
            width: rightVisible ? `${plan.rightWidth}px` : '0px',
            borderLeftWidth: rightVisible ? 1 : 0,
            transform: 'translateX(0)',
            opacity: rightVisible ? 1 : 0,
            pointerEvents: rightVisible ? 'auto' : 'none'
          };

  const lastRightWidthRef = useRef(360);
  if (plan.rightWidth > 0) {
    lastRightWidthRef.current = Math.max(280, plan.rightWidth);
  }
  const dockedMinWidth = plan.rightIsDocked ? `${lastRightWidthRef.current}px` : undefined;

  return (
    <aside
      aria-hidden={!rightVisible}
      className={`dsh-right-panel flex flex-col shrink-0 overflow-hidden dsh-panel-motion ${
        plan.tier === 'phone'
          ? 'absolute inset-0 z-40'
          : !plan.rightIsDocked
            ? 'absolute inset-y-0 right-0 z-40 shadow-2xl'
            : 'z-30'
      }`}
      style={containerStyle}
    >
      <div className="flex flex-col flex-1 min-h-0" style={{ minWidth: dockedMinWidth }}>
        {/* DSH Go ConversationPanel header: full-width SegmentedPill + quiet borderless PanelKeys */}
        <div className="px-3 pt-2.5 pb-1.5 flex items-center gap-1.5 shrink-0">
          {editingOverview && rightView === 'overview' ? (
            <div className="flex-1 min-w-0 h-[32px] pl-1.5 flex items-center gap-1.5">
              <PencilSimple size={14} className="dsh-text-ter shrink-0" />
              <span className="text-[13px] font-semibold truncate">自定义概览</span>
            </div>
          ) : (
          <div
            className="flex-1 min-w-0 relative h-[32px] p-[2.5px] rounded-full grid grid-cols-2 items-center text-[12px]"
            style={{
              background: 'var(--dsh-pill-bg)',
              border: '0.5px solid var(--dsh-hairline)'
            }}
          >
            <span
              aria-hidden="true"
              className="dsh-seg-thumb absolute top-[2.5px] bottom-[2.5px] left-[2.5px] w-[calc(50%-2.5px)] rounded-full pointer-events-none"
              style={{
                background: 'var(--dsh-glass-strong)',
                boxShadow: '0 1px 4px rgba(16, 24, 48, 0.08)',
                transform: rightView === 'detail' ? 'translateX(100%)' : 'translateX(0%)'
              }}
            />
            {(['overview', 'detail'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => {
                  if (v === 'detail') setEditingOverview(false);
                  setRightView(v);
                }}
                className="relative z-10 h-full rounded-full font-medium transition-colors text-center whitespace-nowrap"
                style={{
                  color: rightView === v ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
                }}
              >
                {v === 'overview' ? '概览' : '对话详情'}
              </button>
            ))}
          </div>
          )}
          <div className="flex items-center gap-0.5 shrink-0">
            {rightView === 'overview' && (
              editingOverview ? (
                <button
                  type="button"
                  onClick={() => setEditingOverview(false)}
                  className="dsh-key-btn h-8 px-2.5 text-[11.5px] font-medium inline-flex items-center gap-1"
                  data-active="true"
                  title="完成自定义"
                >
                  <Check size={12} weight="bold" />
                  <span>完成</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setEditingOverview(true)}
                  className="dsh-key-btn w-8 h-8 flex items-center justify-center"
                  title="自定义概览组件"
                  aria-label="自定义概览组件"
                >
                  <PencilSimple size={15} />
                </button>
              )
            )}
            {plan.tier !== 'phone' && (
              <button
                type="button"
                onClick={() => setRightExpanded(!rightExpanded)}
                data-active={rightExpanded ? 'true' : 'false'}
                className="dsh-key-btn w-8 h-8 flex items-center justify-center"
                title="宽幅展开"
                aria-label="宽幅展开"
              >
                <ArrowsOutSimple size={15} />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setEditingOverview(false);
                setRightOpen(false);
                setRightExpanded(false);
              }}
              className="dsh-key-btn w-8 h-8 flex items-center justify-center"
              title="收起右侧栏"
              aria-label="收起右侧栏"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* DSH Go calm accent detail tab capsules */}
        <div className="dsh-collapse shrink-0" data-open={rightView === 'detail' ? 'true' : 'false'}>
          <div className="dsh-collapse-inner">
            <div className="px-3 pb-2 flex items-center gap-1 overflow-x-auto quiet-scroll">
              {detailTabs.map((t) => {
                const active = detailTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setDetailTab(t.id)}
                    className="h-[26px] px-2.5 rounded-full text-[11.5px] font-medium shrink-0 pressable transition-colors"
                    style={{
                      background: active ? 'var(--dsh-active-row)' : 'transparent',
                      color: active ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)',
                      border: active
                        ? '1px solid color-mix(in srgb, var(--dsh-accent) 22%, transparent)'
                        : '1px solid transparent'
                    }}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
            <div className="mx-3 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto quiet-scroll dsh-scroll-fade px-3 pt-2 pb-5">
          <div
            key={`${rightView}:${rightView === 'detail' ? detailTab : editingOverview ? 'ov-edit' : 'ov'}`}
            className={`${rightView === 'overview' ? 'space-y-4' : 'space-y-3'} dsh-tab-enter`}
          >
            {rightView === 'overview' ? (
              editingOverview ? (
                <>
                  {/* Active widgets with drag-to-reorder + hide */}
                  <div>
                    <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
                      <span className="font-medium dsh-text-sec">已启用组件 · {activeWidgets.length}</span>
                      <span className="text-[11px] dsh-text-ter">拖动排序</span>
                    </div>
                    {activeWidgets.length === 0 ? (
                      <div className="dsh-glass-card rounded-[14px] px-3.5 py-4 text-center text-xs dsh-text-ter">
                        暂无已启用组件，请从下方预设或插件库添加
                      </div>
                    ) : (
                      <div className="dsh-glass-card rounded-[14px] overflow-visible">
                        {activeWidgets.map((w, idx) => {
                          const isDragging = dragState?.id === w.id;
                          return (
                            <React.Fragment key={w.id}>
                              {idx > 0 && (
                                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                              )}
                              <div
                                ref={(el) => {
                                  if (el) widgetItemRefs.current.set(w.id, el);
                                  else widgetItemRefs.current.delete(w.id);
                                }}
                                onPointerDown={startWidgetDrag(w.id)}
                                className={`px-2.5 py-2.5 space-y-1.5 select-none ${
                                  isDragging ? 'relative z-20 cursor-grabbing rounded-[12px]' : 'relative z-0 cursor-grab'
                                }`}
                                style={
                                  isDragging
                                    ? {
                                        background: 'var(--dsh-glass-strong)',
                                        transform: `translateY(${dragState.offsetY}px) scale(1.015)`,
                                        boxShadow: '0 10px 26px rgba(16, 24, 48, 0.16)',
                                        outline: '1px solid color-mix(in srgb, var(--dsh-accent) 42%, var(--dsh-hairline))',
                                        transition: 'box-shadow var(--dsh-dur-fast) var(--dsh-ease)'
                                      }
                                    : undefined
                                }
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                    <button
                                      type="button"
                                      data-drag-handle="true"
                                      onKeyDown={(e) => {
                                        if (e.key === 'ArrowUp' && idx > 0) {
                                          e.preventDefault();
                                          moveOverviewWidget(w.id, -1, activeWidgetIds);
                                        } else if (e.key === 'ArrowDown' && idx < activeWidgets.length - 1) {
                                          e.preventDefault();
                                          moveOverviewWidget(w.id, 1, activeWidgetIds);
                                        }
                                      }}
                                      className="w-6 h-6 rounded-md flex items-center justify-center dsh-text-ter hover:text-[var(--dsh-text)] touch-none shrink-0 cursor-grab active:cursor-grabbing"
                                      title="拖动调整顺序（支持方向键 ↑↓）"
                                      aria-label={`拖动调整 ${w.title} 顺序`}
                                    >
                                      <DotsSixVertical size={15} weight="bold" />
                                    </button>
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span className="text-[12.5px] font-medium truncate">{w.title}</span>
                                        {w.category === 'plugin' && (
                                          <span
                                            className="px-1.5 py-0.5 rounded-full text-[10px] shrink-0"
                                            style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                          >
                                            {w.pluginName || w.pluginId}
                                          </span>
                                        )}
                                      </div>
                                      {w.description && (
                                        <div className="text-[10.5px] dsh-text-ter line-clamp-2 mt-0.5">{w.description}</div>
                                      )}
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    data-no-drag="true"
                                    onClick={() => toggleOverviewWidget(w.id, activeWidgetIds)}
                                    className="dsh-key-btn w-7 h-7 flex items-center justify-center shrink-0 hover:text-[var(--dsh-err)]"
                                    title="移除组件"
                                    aria-label={`移除 ${w.title}`}
                                  >
                                    <Minus size={13} weight="bold" />
                                  </button>
                                </div>
                                {w.renderPreview && (
                                  <div className="rounded-lg p-1.5 text-[11px]" style={{ background: 'var(--dsh-pill-bg)' }}>
                                    {w.renderPreview(overviewCtx)}
                                  </div>
                                )}
                              </div>
                            </React.Fragment>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Built-in Presets Library */}
                  {availableBuiltins.length > 0 && (
                    <div>
                      <div className="px-1.5 pb-1.5 text-[11.5px] font-medium dsh-text-sec">可添加预设组件</div>
                      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                        {availableBuiltins.map((w, idx) => (
                          <React.Fragment key={w.id}>
                            {idx > 0 && (
                              <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                            )}
                            <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="text-[12.5px] font-medium truncate">{w.title}</div>
                                {w.description && (
                                  <div className="text-[10.5px] dsh-text-ter mt-0.5 line-clamp-2">{w.description}</div>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => toggleOverviewWidget(w.id, activeWidgetIds)}
                                className="dsh-key-btn px-2.5 h-7 text-[11px] font-medium inline-flex items-center gap-1 shrink-0"
                                style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                              >
                                <Plus size={11} weight="bold" />
                                <span>添加</span>
                              </button>
                            </div>
                          </React.Fragment>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Plugin Custom Preview Widgets */}
                  <div>
                    <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
                      <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
                        <PuzzlePiece size={13} className="opacity-75" />
                        <span>插件预览组件</span>
                      </span>
                      <span className="text-[11px] dsh-text-ter">
                        {pluginOverviewWidgets.length} 个已注册
                      </span>
                    </div>
                    {availablePluginWidgets.length > 0 ? (
                      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
                        {availablePluginWidgets.map((w, idx) => (
                          <React.Fragment key={w.id}>
                            {idx > 0 && (
                              <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                            )}
                            <div className="px-3.5 py-2.5 space-y-1.5">
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-[12.5px] font-medium truncate">{w.title}</span>
                                    <span
                                      className="px-1.5 py-0.5 rounded-full text-[10px] shrink-0"
                                      style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                    >
                                      {w.pluginName || w.pluginId}
                                    </span>
                                  </div>
                                  {w.description && (
                                    <div className="text-[10.5px] dsh-text-ter mt-0.5 line-clamp-2">{w.description}</div>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => toggleOverviewWidget(w.id, activeWidgetIds)}
                                  className="dsh-key-btn px-2.5 h-7 text-[11px] font-medium inline-flex items-center gap-1 shrink-0"
                                  style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                                >
                                  <Plus size={11} weight="bold" />
                                  <span>添加</span>
                                </button>
                              </div>
                              {w.renderPreview && (
                                <div className="rounded-lg p-1.5 text-[11px]" style={{ background: 'var(--dsh-pill-bg)' }}>
                                  {w.renderPreview(overviewCtx)}
                                </div>
                              )}
                            </div>
                          </React.Fragment>
                        ))}
                      </div>
                    ) : (
                      <div className="dsh-glass-card rounded-[14px] px-3.5 py-2.5 text-[11px] dsh-text-ter leading-relaxed">
                        {pluginOverviewWidgets.length > 0
                          ? '已注册的插件预览组件均已添加到概览。'
                          : '前端插件可通过 pluginRegistry.registerOverviewCard(...) 或 overviewCards 槽位注册自定义预览组件。'}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={resetOverviewWidgets}
                    className="dsh-key-btn w-full h-8 text-xs font-medium dsh-text-ter hover:text-[var(--dsh-text)]"
                  >
                    恢复默认概览布局
                  </button>
                </>
              ) : activeWidgets.length === 0 ? (
                <div className="dsh-glass-card rounded-[14px] p-3.5 text-center space-y-2">
                  <div className="text-xs dsh-text-ter">当前未显示任何概览组件</div>
                  <button
                    type="button"
                    onClick={() => setEditingOverview(true)}
                    className="dsh-soft-btn px-3 py-1 rounded-full text-xs font-medium inline-flex items-center gap-1.5"
                  >
                    <PencilSimple size={12} />
                    <span>自定义概览组件</span>
                  </button>
                </div>
              ) : (
                <>
                  {activeWidgets.map((w) => (
                    <React.Fragment key={w.id}>{w.render(overviewCtx)}</React.Fragment>
                  ))}
                </>
              )
            ) : (() => {
              const tabCtx = {
                sessionId: activeChatId,
                workspaceId: ws?.id ?? null,
                chatStatus: chat?.status ?? ('idle' as const),
                turnCount: chat?.turns.length ?? 0,
                contextWindow: activeModelObj?.contextWindow,
                onSendCommand: (text: string) => sendMessageOrCommand(text),
                onOpenSettings: (page?: string) => openSettings((page as SettingsPage | undefined) ?? 'plugins')
              };
              const tabOverride = pluginRegistry.getTabOverride(detailTab, caps);
              if (tabOverride) return tabOverride.render(tabCtx);
              if (BUILTIN_TABS.some((t) => t.id === detailTab)) {
                return <ConversationDetail tab={detailTab} host={host} chat={chat} workspace={ws} />;
              }
              return extraPluginTabs.find((p) => p.id === detailTab)?.render(tabCtx) ?? null;
            })()}
          </div>
        </div>
      </div>
    </aside>
  );
}
