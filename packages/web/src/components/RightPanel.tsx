import React, { useMemo, useState, useSyncExternalStore } from 'react';
import {
  ArrowDown,
  ArrowsOutSimple,
  ArrowUp,
  Check,
  Minus,
  PencilSimple,
  Plus,
  PuzzlePiece,
  X
} from '@phosphor-icons/react';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { BUILTIN_OVERVIEW_WIDGETS, resolveOrderedOverviewWidgets } from '../lib/overviewWidgets';
import { pluginRegistry, type OverviewWidgetContext } from '../lib/plugins';
import { BUILTIN_SLASH_COMMANDS, type SettingsPage, useAppStore } from '../store/useAppStore';

const BUILTIN_TABS = [
  { id: 'trajectory', label: '轨迹' },
  { id: 'changes', label: '改动' },
  { id: 'files', label: '文件' },
  { id: 'tree', label: '分支' },
  { id: 'usage', label: '用量' }
];

export function RightPanel({ plan }: { plan: AdaptiveLayoutPlan }) {
  const {
    hosts,
    activeHostId,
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
    resetOverviewWidgets,
    toggleSteerMode,
    openSettings,
    setActiveSheet,
    sendMessageOrCommand
  } = useAppStore();

  const [editingOverview, setEditingOverview] = useState(false);

  // Re-render automatically whenever a plugin registers/unregisters custom overview widgets or tabs
  const pluginVersion = useSyncExternalStore(pluginRegistry.subscribe, pluginRegistry.getVersion);

  const host = hosts.find((h) => h.id === activeHostId) ?? hosts[0] ?? null;
  const chat = host?.chats.find((c) => c.id === activeChatId) ?? null;
  const ws = host?.workspaces.find((w) => w.id === (chat?.wsId ?? blankWsId)) ?? host?.workspaces[0] ?? null;
  const allSteps = chat ? chat.turns.flatMap((t) => t.steps) : [];
  const allChanged = chat ? chat.turns.flatMap((t) => t.changedFiles) : [];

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
      thinking: activeThinking,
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
      chat: chat
        ? {
            id: chat.id,
            title: chat.title,
            status: chat.status,
            model: chat.model,
            turnCount: chat.turns.length,
            stepCount: allSteps.length,
            changedFileCount: allChanged.length,
            changedFiles: allChanged.map((f) => ({
              name: f.name,
              path: f.path,
              add: f.add,
              del: f.del
            })),
            recentSteps: allSteps.map((s) => ({
              kind: s.kind,
              text: s.text,
              running: s.running
            }))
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
      chat,
      allSteps,
      allChanged,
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

  const detailTabs = [
    ...BUILTIN_TABS.filter((t) => enabledPlugins[t.id] !== false),
    ...pluginTabs.map((t) => ({ id: t.id, label: t.label }))
  ];

  const availableBuiltins = availableWidgets.filter((w) => w.category !== 'plugin');
  const availablePluginWidgets = availableWidgets.filter((w) => w.category === 'plugin');

  const containerStyle: React.CSSProperties =
    plan.tier === 'phone'
      ? {
          width: '100%',
          background: 'linear-gradient(180deg, var(--dsh-bg-top) 0%, var(--dsh-bg-bottom) 100%)',
          borderLeftWidth: 0,
          transform: rightVisible ? 'translateX(0)' : 'translateX(104%)',
          opacity: rightVisible ? 1 : 0,
          pointerEvents: rightVisible ? 'auto' : 'none'
        }
      : !plan.rightIsDocked
        ? {
            width: rightExpanded ? 'min(680px, 84%)' : 'min(360px, 86%)',
            background: 'linear-gradient(180deg, var(--dsh-bg-top) 0%, var(--dsh-bg-bottom) 100%)',
            borderLeftWidth: 1,
            transform: rightVisible ? 'translateX(0)' : 'translateX(104%)',
            opacity: rightVisible ? 1 : 0,
            pointerEvents: rightVisible ? 'auto' : 'none'
          }
        : {
            width: rightVisible ? `${plan.rightWidth}px` : '0px',
            borderLeftWidth: rightVisible ? 1 : 0,
            transform: 'translateX(0)',
            opacity: rightVisible ? 1 : 0,
            pointerEvents: rightVisible ? 'auto' : 'none'
          };

  const dockedMinWidth = plan.rightIsDocked ? `${Math.max(280, plan.rightWidth)}px` : undefined;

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
        <div className="px-3.5 pt-3 pb-2.5 flex items-center justify-between gap-2 dsh-hair-b shrink-0">
          <div className="relative p-0.5 rounded-full grid grid-cols-2 items-center text-xs" style={{ background: 'var(--dsh-pill-bg)' }}>
            <span
              aria-hidden="true"
              className="dsh-seg-thumb absolute top-0.5 bottom-0.5 left-0.5 w-[calc(50%-2px)] rounded-full shadow-xs pointer-events-none"
              style={{
                background: 'var(--dsh-glass-strong)',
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
                className="relative z-10 px-3 py-1 rounded-full font-medium transition-colors text-center whitespace-nowrap"
                style={{
                  color: rightView === v ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
                }}
              >
                {v === 'overview' ? '概览' : '对话详情'}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            {rightView === 'overview' && (
              editingOverview ? (
                <button
                  type="button"
                  onClick={() => setEditingOverview(false)}
                  className="h-8 px-2.5 rounded-full dsh-soft-btn text-xs font-medium inline-flex items-center gap-1"
                  title="完成自定义"
                >
                  <Check size={13} weight="bold" />
                  <span>完成</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setEditingOverview(true)}
                  className="w-8 h-8 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)]"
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
                className="w-8 h-8 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)]"
                style={{ color: rightExpanded ? 'var(--dsh-accent)' : undefined }}
                title="宽幅展开"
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
              className="w-8 h-8 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)]"
              title="收起右侧栏"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="dsh-collapse shrink-0" data-open={rightView === 'detail' ? 'true' : 'false'}>
          <div className="dsh-collapse-inner">
            <div className="px-3.5 py-2 flex items-center gap-1.5 overflow-x-auto quiet-scroll dsh-hair-b">
              {detailTabs.map((t) => {
                const active = detailTab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setDetailTab(t.id)}
                    className="px-2.5 py-1 rounded-full text-xs font-medium shrink-0 pressable"
                    style={{
                      background: active ? 'var(--dsh-pill-active-bg)' : 'var(--dsh-pill-bg)',
                      color: active ? 'var(--dsh-pill-active-fg)' : 'var(--dsh-text-secondary)'
                    }}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto quiet-scroll p-3.5">
          <div
            key={`${rightView}:${rightView === 'detail' ? detailTab : editingOverview ? 'ov-edit' : 'ov'}`}
            className="space-y-4 dsh-tab-enter"
          >
            {rightView === 'overview' ? (
              editingOverview ? (
                <>
                  {/* Active widgets with reorder + hide */}
                  <div className="space-y-2">
                    <div className="px-1 flex items-center justify-between text-xs">
                      <span className="font-semibold">已启用组件（{activeWidgets.length}）</span>
                      <span className="text-[11px] dsh-text-ter">可调整顺序或移除</span>
                    </div>
                    <div className="dsh-glass-card rounded-[20px] overflow-hidden">
                      {activeWidgets.length === 0 ? (
                        <div className="px-4 py-5 text-center text-xs dsh-text-ter">
                          暂无已启用组件，请从下方预设或插件库添加
                        </div>
                      ) : (
                        activeWidgets.map((w, idx) => (
                          <React.Fragment key={w.id}>
                            {idx > 0 && <div className="dsh-hair-t mx-3.5" />}
                            <div className="px-3.5 py-3 space-y-2">
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-[13px] font-medium truncate">{w.title}</span>
                                    <span
                                      className="px-1.5 py-0.5 rounded-md text-[10px] shrink-0"
                                      style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                                    >
                                      {w.category === 'plugin' ? `插件 · ${w.pluginName || w.pluginId}` : '预设'}
                                    </span>
                                  </div>
                                  {w.description && (
                                    <div className="text-[11px] dsh-text-ter truncate mt-0.5">{w.description}</div>
                                  )}
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() => moveOverviewWidget(w.id, -1, activeWidgetIds)}
                                    className="w-7 h-7 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] disabled:opacity-30"
                                    title="上移"
                                  >
                                    <ArrowUp size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === activeWidgets.length - 1}
                                    onClick={() => moveOverviewWidget(w.id, 1, activeWidgetIds)}
                                    className="w-7 h-7 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] disabled:opacity-30"
                                    title="下移"
                                  >
                                    <ArrowDown size={13} />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => toggleOverviewWidget(w.id, activeWidgetIds)}
                                    className="w-7 h-7 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)]"
                                    style={{ color: 'var(--dsh-err)' }}
                                    title="移除组件"
                                  >
                                    <Minus size={13} weight="bold" />
                                  </button>
                                </div>
                              </div>
                              {w.renderPreview && (
                                <div className="rounded-xl p-2 text-[11px]" style={{ background: 'var(--dsh-pill-bg)' }}>
                                  {w.renderPreview(overviewCtx)}
                                </div>
                              )}
                            </div>
                          </React.Fragment>
                        ))
                      )}
                    </div>
                  </div>

                  {/* Built-in Presets Library */}
                  {availableBuiltins.length > 0 && (
                    <div className="space-y-2">
                      <div className="px-1 text-xs font-semibold">可添加预设组件</div>
                      <div className="dsh-glass-card rounded-[20px] overflow-hidden">
                        {availableBuiltins.map((w, idx) => (
                          <React.Fragment key={w.id}>
                            {idx > 0 && <div className="dsh-hair-t mx-3.5" />}
                            <div className="px-3.5 py-3 flex items-center justify-between gap-2.5">
                              <div className="min-w-0 flex-1">
                                <div className="text-[13px] font-medium truncate">{w.title}</div>
                                {w.description && (
                                  <div className="text-[11px] dsh-text-ter mt-0.5 line-clamp-2">{w.description}</div>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => toggleOverviewWidget(w.id, activeWidgetIds)}
                                className="dsh-soft-btn px-2.5 py-1 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 shrink-0"
                              >
                                <Plus size={12} />
                                <span>添加</span>
                              </button>
                            </div>
                          </React.Fragment>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Plugin Custom Preview Widgets */}
                  <div className="space-y-2">
                    <div className="px-1 flex items-center justify-between text-xs">
                      <span className="font-semibold flex items-center gap-1.5">
                        <PuzzlePiece size={13} className="dsh-text-sec" />
                        <span>插件预览组件</span>
                      </span>
                      <span className="text-[11px] dsh-text-ter">
                        {pluginOverviewWidgets.length} 个已注册
                      </span>
                    </div>
                    {availablePluginWidgets.length > 0 ? (
                      <div className="dsh-glass-card rounded-[20px] overflow-hidden">
                        {availablePluginWidgets.map((w, idx) => (
                          <React.Fragment key={w.id}>
                            {idx > 0 && <div className="dsh-hair-t mx-3.5" />}
                            <div className="px-3.5 py-3 space-y-2">
                              <div className="flex items-center justify-between gap-2.5">
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="text-[13px] font-medium truncate">{w.title}</span>
                                    <span
                                      className="px-1.5 py-0.5 rounded-md text-[10px] shrink-0"
                                      style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                                    >
                                      {w.pluginName || w.pluginId}
                                    </span>
                                  </div>
                                  {w.description && (
                                    <div className="text-[11px] dsh-text-ter mt-0.5 line-clamp-2">{w.description}</div>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  onClick={() => toggleOverviewWidget(w.id, activeWidgetIds)}
                                  className="dsh-soft-btn px-2.5 py-1 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 shrink-0"
                                >
                                  <Plus size={12} />
                                  <span>添加</span>
                                </button>
                              </div>
                              {w.renderPreview && (
                                <div className="rounded-xl p-2 text-[11px]" style={{ background: 'var(--dsh-pill-bg)' }}>
                                  {w.renderPreview(overviewCtx)}
                                </div>
                              )}
                            </div>
                          </React.Fragment>
                        ))}
                      </div>
                    ) : (
                      <div className="dsh-glass-card rounded-[20px] px-3.5 py-3 text-[11.5px] dsh-text-ter leading-relaxed">
                        {pluginOverviewWidgets.length > 0
                          ? '已注册的插件预览组件均已添加到概览。'
                          : '前端插件可通过 pluginRegistry.registerOverviewCard(...) 或 overviewCards 槽位注册自定义预览组件。'}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={resetOverviewWidgets}
                    className="w-full h-9 rounded-full text-xs font-medium dsh-text-sec pressable hover:bg-[var(--dsh-pill-bg)]"
                  >
                    恢复默认概览布局
                  </button>
                </>
              ) : activeWidgets.length === 0 ? (
                <div className="dsh-glass-card rounded-[20px] p-5 text-center space-y-3">
                  <div className="text-xs dsh-text-ter">当前未显示任何概览组件</div>
                  <button
                    type="button"
                    onClick={() => setEditingOverview(true)}
                    className="dsh-soft-btn px-3.5 py-1.5 rounded-full text-xs font-medium inline-flex items-center gap-1.5"
                  >
                    <PencilSimple size={13} />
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
            ) : detailTab === 'trajectory' ? (
              <div className="space-y-2.5">
                {allSteps.length === 0 && (
                  <div className="dsh-glass-card rounded-2xl p-4 text-xs dsh-text-ter text-center">暂无工具执行记录</div>
                )}
                {allSteps.map((st, idx) => (
                  <div key={idx} className="dsh-glass-card rounded-2xl p-3 space-y-1">
                    <div className="flex items-center justify-between text-xs font-medium">
                      <span className="truncate font-mono">{st.text}</span>
                      <span className="dsh-text-ter tabular">{st.running ? '运行中' : '完成'}</span>
                    </div>
                    {st.detail && <div className="text-[11.5px] dsh-text-sec whitespace-pre-wrap">{st.detail}</div>}
                  </div>
                ))}
              </div>
            ) : detailTab === 'changes' ? (
              <div className="space-y-2.5">
                {allChanged.length === 0 && (
                  <div className="dsh-glass-card rounded-2xl p-4 text-xs dsh-text-ter text-center">当前对话暂无文件改动</div>
                )}
                {allChanged.map((f) => (
                  <div key={f.path} className="dsh-glass-card rounded-2xl overflow-hidden">
                    <div className="px-3.5 py-2.5 flex items-center justify-between text-xs font-mono">
                      <span className="truncate">{f.path}</span>
                      <span>
                        <span style={{ color: 'var(--dsh-ok)' }}>{f.add}</span>{' '}
                        <span style={{ color: 'var(--dsh-err)' }}>{f.del}</span>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : detailTab === 'files' ? (
              <div className="space-y-2">
                {ws ? (
                  <div className="dsh-glass-card rounded-2xl p-4 text-xs space-y-1.5">
                    <div className="font-semibold">{ws.name}</div>
                    <div className="font-mono dsh-text-ter break-all">{ws.path}</div>
                  </div>
                ) : (
                  <div className="dsh-glass-card rounded-2xl p-4 text-xs dsh-text-ter text-center">暂无绑定工作区</div>
                )}
              </div>
            ) : detailTab === 'tree' ? (
              <div className="dsh-glass-card rounded-2xl p-4 space-y-2 text-xs">
                <div className="font-semibold">Pi 原生会话分支树（get_tree）</div>
                <div className="dsh-text-ter">{chat ? `当前会话：${chat.id}` : '开始对话后可在此查看分支树'}</div>
              </div>
            ) : detailTab === 'usage' ? (
              <div className="dsh-glass-card rounded-2xl p-4 space-y-2 text-xs dsh-text-ter">
                <div>连接宿主机并发起对话后，将实时展示 Pi 会话 Token 用量。</div>
              </div>
            ) : (
              pluginTabs.find((p) => p.id === detailTab)?.render({ sessionId: activeChatId }) ?? null
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
