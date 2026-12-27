import { summarizeChangedFiles } from '../lib/toolSteps';
import { deferredView } from './deferredView';
import { cacheRate, summarizeTurns } from '../store/turnUsage';
import { useHostInfo } from '../store/useAppFields';
import { copySessionId } from '../lib/clipboard';
import { builtinTabs, InspectorHeader } from './inspector/InspectorHeader';
import './inspector/inspector.css';
import { createInspectorSelector, isPendingChatId, selectWorkspace } from '../store/sessionSelectors';
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { clampThinkingLevel } from '@pi-go/protocol';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { BUILTIN_OVERVIEW_WIDGETS } from './inspector/OverviewCards';
import { resolveOrderedOverviewWidgets } from '../lib/overviewWidgets';
import { pluginRegistry, type OverviewWidgetContext } from '../lib/plugins';
import type { SettingsPage } from '../store/types';
import { BUILTIN_SLASH_COMMANDS } from '../lib/commands';
import { useAppStore } from '../store/useAppStore';

const ConversationDetail = deferredView('对话详情', async () => (await import('./ConversationDetail')).ConversationDetail);

const OverviewEditor = deferredView('自定义概览', async () => (await import('./inspector/OverviewEditor')).OverviewEditor);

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
      toggleSteerMode: s.toggleSteerMode,
      openSettings: s.openSettings,
      setActiveSheet: s.setActiveSheet,
      sendMessageOrCommand: s.sendMessageOrCommand
    }))
  );

  const [editingOverview, setEditingOverview] = useState(false);
  const [nowTs, setNowTs] = useState(() => Date.now());

  // Re-render automatically whenever a plugin registers/unregisters custom overview widgets or tabs
  const pluginVersion = useSyncExternalStore(pluginRegistry.subscribe, pluginRegistry.getVersion);

  const host = useHostInfo();
  const selectInspectorChat = useMemo(createInspectorSelector, []);
  const chat = useAppStore(plan.effectiveRightOpen ? selectInspectorChat : () => null);
  const ws = selectWorkspace(host, chat?.wsId ?? blankWsId);

  // Single-pass static overview summary: independent of the 1s running clock so
  // long sessions never re-scan turns or clone all steps every second.
  const chatOverviewBase = useMemo(() => {
    if (!chat || rightView !== 'overview') return null;
    const turns = chat.turns;
    let stepCount = 0;
    let baseDurationMs = 0;
    let activeTurnStartedAt: number | undefined;
    const { totalInput, totalOutput, cacheRead, cacheWrite, totalTokens, latestInput, latestTps } = summarizeTurns(turns);

    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      stepCount += t.steps.length;
      if (typeof t.durationMs === 'number' && t.durationMs > 0) {
        baseDurationMs += t.durationMs;
      } else if (chat.status === 'running' && i === turns.length - 1 && t.startedAt) {
        activeTurnStartedAt = t.startedAt;
      }
    }

    const { changedFileCount, changedFiles } = summarizeChangedFiles(turns);

    const recentStepsRev: Array<{ kind: 'read' | 'edit' | 'run' | 'think'; text: string; running?: boolean }> = [];
    for (let i = turns.length - 1; i >= 0 && recentStepsRev.length < 20; i--) {
      const steps = turns[i]!.steps;
      for (let j = steps.length - 1; j >= 0 && recentStepsRev.length < 20; j--) {
        const s = steps[j]!;
        recentStepsRev.push({ kind: s.kind, text: s.text, running: s.running });
      }
    }
    const recentSteps = recentStepsRev.reverse();

    const cacheHitRate = cacheRate(totalInput, cacheRead, cacheWrite);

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
      partialHistory: Boolean(chat.hasOlderTurns || chat.hasNewerTurns),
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
  }, [chat, rightView]);

  const isChatRunning = chat?.status === 'running' && rightView === 'overview';
  useEffect(() => {
    if (!isChatRunning) return;
    setNowTs(Date.now());
    const id = window.setInterval(() => setNowTs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isChatRunning]);

  const rightVisible = plan.effectiveRightOpen;
  useEffect(() => {
    if (!rightVisible || rightView !== 'overview') setEditingOverview(false);
  }, [rightVisible, rightView]);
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
            partialHistory: chatOverviewBase.partialHistory,
            changedFileCount: chatOverviewBase.changedFileCount,
            changedFiles: chatOverviewBase.changedFiles,
            recentSteps: chatOverviewBase.recentSteps,
            usage: chatOverviewBase.usage
          }
        : null,
      activeModel: activeModelObj,
      steerMode,
      actions: {
        copySessionId: chatOverviewBase && !isPendingChatId(chatOverviewBase.id)
          ? () => { void copySessionId(chatOverviewBase.id, useAppStore.getState().showToast); }
          : undefined,
        openDetailTab: (tabId: string) => {
          if (enabledPlugins[tabId] === false) {
            useAppStore.getState().showToast('此页签已关闭，可在「设置 → 插件」中启用');
            return;
          }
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
      enabledPlugins,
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
    ...builtinTabs.filter((t) => enabledPlugins[t.id] !== false).map((t) => {
      const override = pluginRegistry.getTabOverride(t.id, caps);
      return { ...t, label: override?.label ?? t.label };
    }),
    ...extraPluginTabs.map((t) => ({ id: t.id, label: t.label }))
  ];

  const selectedTab = detailTabs.some(t => t.id === detailTab) ? detailTab : detailTabs[0]?.id ?? '';
  const editing = editingOverview && rightView === 'overview';

  const renderDetail = () => {
    if (!selectedTab) return (
      <div className="inspector-card text-center p-5 space-y-3">
        <p className="text-sm dsh-text-sec">尚未启用详情页签</p>
        <button type="button" className="dsh-soft-btn px-3 h-8 rounded-lg text-xs"
          onClick={() => openSettings('plugins')}>管理详情页签</button>
      </div>
    );
    const extension = pluginRegistry.getTabOverride(selectedTab, caps) ?? extraPluginTabs.find(t => t.id === selectedTab);
    if (extension) return extension.render({
      sessionId: activeChatId,
      workspaceId: ws?.id ?? null,
      chatStatus: chat?.status ?? 'idle',
      turnCount: chat?.turns.length ?? 0,
      contextWindow: activeModelObj?.contextWindow,
      onSendCommand: (text: string) => sendMessageOrCommand(text),
      onOpenSettings: (page?: string) => openSettings((page as SettingsPage | undefined) ?? 'plugins')
    });
    return <ConversationDetail tab={selectedTab} model={activeModelObj} host={host} chat={chat} workspace={ws} />;
  };

  const renderOverview = () => {
    if (editing) return <OverviewEditor active={activeWidgets} available={availableWidgets} context={overviewCtx} />;
    if (!activeWidgets.length) return (
      <div className="inspector-card text-center p-5 space-y-3">
        <div className="text-sm dsh-text-sec">当前未显示任何概览组件</div>
        <button type="button" onClick={() => setEditingOverview(true)}
          className="dsh-soft-btn px-3 h-8 rounded-lg text-xs font-medium">自定义概览组件</button>
      </div>
    );
    return activeWidgets.map(w => <React.Fragment key={w.id}>{w.render(overviewCtx)}</React.Fragment>);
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
      aria-label="对话侧栏"
      aria-hidden={!rightVisible}
      inert={!rightVisible}
      className={`dsh-right-panel flex flex-col shrink-0 overflow-hidden dsh-panel-motion ${
        plan.tier === 'phone'
          ? 'absolute inset-0 z-40'
          : !plan.rightIsDocked
            ? 'absolute inset-y-0 right-0 z-40 shadow-2xl'
            : 'z-30'
      }`}
      style={containerStyle}
    >
      <div className="inspector flex flex-col flex-1 min-h-0" style={{ minWidth: dockedMinWidth }}>
        <InspectorHeader
          view={rightView} editing={editing} expanded={rightExpanded} phone={plan.tier === 'phone'}
          tabs={detailTabs} selected={selectedTab}
          onView={view => { setEditingOverview(false); setRightView(view); }}
          onSelect={setDetailTab} onEdit={setEditingOverview} onExpand={setRightExpanded}
          onClose={() => {
            setEditingOverview(false);
            setRightOpen(false);
            setRightExpanded(false);
          }}
        />
        <div className="inspector-scroll flex-1 overflow-y-auto quiet-scroll dsh-scroll-fade"
          key={rightView === 'detail' ? 'detail-' + selectedTab : editing ? 'editor' : 'overview'}>
          <div className="space-y-3 dsh-tab-enter">
            {rightVisible && (rightView === 'overview' ? renderOverview() : renderDetail())}
          </div>
        </div>
      </div>
    </aside>
  );
}
