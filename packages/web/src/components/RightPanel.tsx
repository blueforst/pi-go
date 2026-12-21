import React from 'react';
import { ArrowsOutSimple, CaretRight, X } from '@phosphor-icons/react';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { pluginRegistry } from '../lib/plugins';
import { BUILTIN_SLASH_COMMANDS, useAppStore } from '../store/useAppStore';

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
    rightView,
    detailTab,
    rightExpanded,
    steerMode,
    enabledPlugins,
    setRightOpen,
    setRightExpanded,
    setRightView,
    setDetailTab,
    toggleSteerMode,
    openSettings,
    setActiveSheet
  } = useAppStore();

  const host = hosts.find((h) => h.id === activeHostId) ?? hosts[0] ?? null;
  const chat = host?.chats.find((c) => c.id === activeChatId) ?? null;
  const ws = host?.workspaces.find((w) => w.id === (chat?.wsId ?? blankWsId)) ?? host?.workspaces[0] ?? null;
  const allSteps = chat ? chat.turns.flatMap((t) => t.steps) : [];
  const allChanged = chat ? chat.turns.flatMap((t) => t.changedFiles) : [];

  const rightVisible = plan.effectiveRightOpen;
  const pluginTabs = pluginRegistry.getRightPanelTabs({
    commands: BUILTIN_SLASH_COMMANDS,
    statusKeys: enabledPlugins.magicContext ? ['magic-context'] : []
  });
  const detailTabs = [
    ...BUILTIN_TABS.filter((t) => enabledPlugins[t.id] !== false),
    ...pluginTabs.map((t) => ({ id: t.id, label: t.label }))
  ];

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
                onClick={() => setRightView(v)}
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
          <div key={`${rightView}:${rightView === 'detail' ? detailTab : 'ov'}`} className="space-y-4 dsh-tab-enter">
            {rightView === 'overview' ? (
              <>
                <div className="dsh-glass-card rounded-[20px] p-4 space-y-3">
                  <div className="text-[15px] font-semibold truncate">
                    {chat?.title || (host ? '新空白对话' : '未连接宿主机')}
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    {[
                      ['轮次', chat ? String(chat.turns.length) : '0'],
                      ['工具调用', String(allSteps.length)],
                      ['改动文件', String(allChanged.length)]
                    ].map(([k, v]) => (
                      <div key={k} className="rounded-xl py-2" style={{ background: 'var(--dsh-pill-bg)' }}>
                        <div className="text-[11px] dsh-text-ter">{k}</div>
                        <div className="text-xs font-semibold tabular mt-0.5">{v}</div>
                      </div>
                    ))}
                  </div>
                  <div className="text-[11px] dsh-text-ter">
                    {host ? host.detail : '点击左下角或中间按钮通过 8 位滚动配对码连接你的 pi-go-host。'}
                  </div>
                </div>

            <div className="dsh-glass-card rounded-[20px] overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setActiveSheet(host ? 'picker' : 'pair')}
                className="w-full px-4 h-12 flex items-center justify-between hover:bg-[var(--dsh-pill-bg)]"
              >
                <span className="dsh-text-sec">工作区</span>
                <span className="font-mono flex items-center gap-1">
                  {ws?.name || '未绑定'} <CaretRight size={13} className="dsh-text-ter" />
                </span>
              </button>
              <div className="dsh-hair-t mx-4" />
              <button
                type="button"
                onClick={() => openSettings('models')}
                className="w-full px-4 h-12 flex items-center justify-between hover:bg-[var(--dsh-pill-bg)]"
              >
                <span className="dsh-text-sec">模型与思考深度</span>
                <span className="flex items-center gap-1">
                  {chat?.model || '未选择'} <CaretRight size={13} className="dsh-text-ter" />
                </span>
              </button>
              <div className="dsh-hair-t mx-4" />
              <div className="px-4 h-12 flex items-center justify-between">
                <span className="dsh-text-sec">执行主机</span>
                <span className="font-mono">{host?.name || '未连接'}</span>
              </div>
              <div className="dsh-hair-t mx-4" />
              <button
                type="button"
                onClick={toggleSteerMode}
                className="w-full px-4 h-12 flex items-center justify-between hover:bg-[var(--dsh-pill-bg)]"
              >
                <span className="dsh-text-sec">运行中发消息</span>
                <span>{steerMode === 'steer' ? '直接插话' : '加入排队'}</span>
              </button>
            </div>
          </>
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
