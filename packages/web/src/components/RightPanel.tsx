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

  const host = hosts.find((h) => h.id === activeHostId) ?? hosts[0]!;
  const chat = host.chats.find((c) => c.id === activeChatId) ?? null;
  const ws = host.workspaces.find((w) => w.id === (chat?.wsId ?? blankWsId)) ?? host.workspaces[0];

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
      <div className="px-3.5 pt-3 pb-2.5 flex items-center justify-between gap-2 dsh-hair-b shrink-0">
        <div className="p-0.5 rounded-full flex items-center text-xs" style={{ background: 'var(--dsh-pill-bg)' }}>
          {(['overview', 'detail'] as const).map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setRightView(v)}
              className="px-3 py-1 rounded-full font-medium transition-colors"
              style={{
                background: rightView === v ? 'var(--dsh-glass-strong)' : 'transparent',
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

      {rightView === 'detail' && (
        <div className="px-3.5 py-2 flex items-center gap-1.5 overflow-x-auto quiet-scroll dsh-hair-b shrink-0">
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
      )}

      <div className="flex-1 overflow-y-auto quiet-scroll p-3.5 space-y-4">
        {rightView === 'overview' ? (
          <>
            <div className="dsh-glass-card rounded-[20px] p-4 space-y-3">
              <div className="text-[15px] font-semibold truncate">{chat?.title || '新空白对话'}</div>
              <div className="grid grid-cols-4 gap-2 text-center">
                {[
                  ['用时', chat ? '8.4s' : '—'],
                  ['步数', chat ? String(chat.steps.length) : '0'],
                  ['改动', chat ? String(chat.changedFiles.length) : '0'],
                  ['速度', chat ? '74/s' : '—']
                ].map(([k, v]) => (
                  <div key={k} className="rounded-xl py-2" style={{ background: 'var(--dsh-pill-bg)' }}>
                    <div className="text-[11px] dsh-text-ter">{k}</div>
                    <div className="text-xs font-semibold tabular mt-0.5">{v}</div>
                  </div>
                ))}
              </div>
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] dsh-text-ter">
                  <span>上下文占用</span>
                  <span className="font-mono tabular">28.4K / 200K (14%)</span>
                </div>
                <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                  <div className="h-full rounded-full" style={{ width: '14%', background: 'var(--dsh-accent)' }} />
                </div>
              </div>
            </div>

            <div className="dsh-glass-card rounded-[20px] overflow-hidden text-xs">
              <button
                type="button"
                onClick={() => setActiveSheet('picker')}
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
                  {chat?.model || 'Sonnet 4 · 高'} <CaretRight size={13} className="dsh-text-ter" />
                </span>
              </button>
              <div className="dsh-hair-t mx-4" />
              <div className="px-4 h-12 flex items-center justify-between">
                <span className="dsh-text-sec">执行主机</span>
                <span className="font-mono">{host.name}</span>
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
            {(chat?.steps ?? []).map((st, idx) => (
              <div key={idx} className="dsh-glass-card rounded-2xl p-3 space-y-1">
                <div className="flex items-center justify-between text-xs font-medium">
                  <span className="truncate font-mono">{st.text}</span>
                  <span className="dsh-text-ter tabular">{st.running ? '运行中' : '0.4s'}</span>
                </div>
                {st.detail && <div className="text-[11.5px] dsh-text-sec whitespace-pre-wrap">{st.detail}</div>}
              </div>
            ))}
          </div>
        ) : detailTab === 'changes' ? (
          <div className="space-y-2.5">
            {(chat?.changedFiles ?? []).map((f) => (
              <div key={f.path} className="dsh-glass-card rounded-2xl overflow-hidden">
                <div className="px-3.5 py-2.5 dsh-hair-b flex items-center justify-between text-xs font-mono">
                  <span className="truncate">{f.path}</span>
                  <span>
                    <span style={{ color: 'var(--dsh-ok)' }}>{f.add}</span>{' '}
                    <span style={{ color: 'var(--dsh-err)' }}>{f.del}</span>
                  </span>
                </div>
                <pre className="p-3 text-[11.5px] font-mono overflow-x-auto select-text">
                  {`+ if (lastSeq < this.minSeq - 1) {\n+   return { mode: 'snapshot', minSeq: this.minSeq, maxSeq: this.maxSeq };\n+ }\n  return { mode: 'delta', events: this.items.filter(e => e.seq > lastSeq) };`}
                </pre>
              </div>
            ))}
          </div>
        ) : detailTab === 'files' ? (
          <div className="space-y-2">
            {(ws?.files ?? []).map((f) => (
              <div key={f.path} className="dsh-glass-card rounded-2xl p-3 space-y-1.5">
                <div className="flex items-center justify-between text-xs font-mono">
                  <span className="font-semibold">{f.name}</span>
                  <span className="dsh-text-ter">{f.diff}</span>
                </div>
                <pre className="text-[11px] font-mono dsh-text-sec overflow-x-auto select-text">{f.preview}</pre>
              </div>
            ))}
          </div>
        ) : detailTab === 'tree' ? (
          <div className="dsh-glass-card rounded-2xl p-4 space-y-2 text-xs">
            <div className="font-semibold">Pi 原生会话分支树（get_tree）</div>
            <div className="font-mono dsh-text-sec space-y-1.5">
              <div>● main · 重构断线补帧逻辑（当前）</div>
              <div className="pl-4 dsh-text-ter">└─ ○ fork #1 · 对比快照压缩方案</div>
            </div>
          </div>
        ) : detailTab === 'usage' ? (
          <div className="dsh-glass-card rounded-2xl p-4 space-y-2.5 text-xs">
            <div className="flex justify-between"><span className="dsh-text-sec">输入 Tokens</span><span className="font-mono tabular">22,140</span></div>
            <div className="flex justify-between"><span className="dsh-text-sec">输出 Tokens</span><span className="font-mono tabular">6,260</span></div>
            <div className="flex justify-between"><span className="dsh-text-sec">Prompt 缓存命中</span><span className="font-mono tabular" style={{ color: 'var(--dsh-ok)' }}>84%</span></div>
          </div>
        ) : (
          pluginTabs.find((p) => p.id === detailTab)?.render({ sessionId: activeChatId }) ?? null
        )}
      </div>
    </aside>
  );
}
