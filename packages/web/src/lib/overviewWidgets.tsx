import React from 'react';
import { CaretRight, FileText, Gauge, GitDiff, Lightning, PencilSimpleLine, Sparkle, TerminalWindow } from '@phosphor-icons/react';
import type { OverviewCardSlot, OverviewWidgetContext } from './plugins';

function fmtTok(n?: number): string {
  if (!n) return '默认';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString();
}

function fmtDuration(ms: number): string {
  if (ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

const THINKING_LABEL_MAP: Record<string, string> = {
  off: '关',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
};

export const BUILTIN_OVERVIEW_WIDGETS: OverviewCardSlot[] = [
  {
    id: 'session-summary',
    title: '会话概览',
    description: '展示对话轮次、执行步数、会话运行时间与改动文件数',
    category: 'builtin',
    defaultEnabled: true,
    order: 10,
    render: (ctx: OverviewWidgetContext) => {
      const turns = ctx.chat?.turnCount ?? 0;
      const steps = ctx.chat?.stepCount ?? 0;
      const runDurationMs = ctx.chat?.runDurationMs ?? 0;
      const changedCount = ctx.chat?.changedFileCount ?? 0;
      const statusLabel = !ctx.chat ? '未开始' : ctx.chat.status === 'running' ? '运行中' : '空闲';
      return (
        <div>
          <div className="px-1.5 pb-1 flex items-center justify-between gap-2 text-xs">
            <span className="font-medium dsh-text-sec">会话概览</span>
            <span className="text-[11px] dsh-text-ter tabular flex items-center gap-1.5">
              {ctx.chat?.status === 'running' && <span className="quiet-arc" style={{ width: 10, height: 10 }} />}
              <span>{statusLabel}</span>
            </span>
          </div>
          <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
            <div className="grid grid-cols-2">
              <div className="px-3 py-2">
                <div className="text-[10.5px] dsh-text-ter">轮次</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">{turns}</div>
              </div>
              <button
                type="button"
                onClick={() => ctx.actions.openDetailTab('trajectory')}
                className="px-3 py-2 border-l border-[var(--dsh-hairline)] text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
              >
                <div className="text-[10.5px] dsh-text-ter">步数</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">{steps}</div>
              </button>
              <div className="px-3 py-2 border-t border-[var(--dsh-hairline)]">
                <div className="text-[10.5px] dsh-text-ter">运行时间</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">{fmtDuration(runDurationMs)}</div>
              </div>
              <button
                type="button"
                onClick={() => ctx.actions.openDetailTab('changes')}
                className="px-3 py-2 border-t border-l border-[var(--dsh-hairline)] text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
              >
                <div className="text-[10.5px] dsh-text-ter">改动文件</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">{changedCount}</div>
              </button>
            </div>
            {!ctx.host && (
              <div className="px-3 py-1.5 border-t border-[var(--dsh-hairline)] text-[11px] dsh-text-ter">
                点击左下角输入 8 位配对码连接宿主机。
              </div>
            )}
          </div>
        </div>
      );
    }
  },
  {
    id: 'context-window',
    title: '上下文',
    description: '展示上下文窗口占用率、Token 消耗、缓存命中率、TPS 与压缩次数',
    category: 'builtin',
    defaultEnabled: true,
    order: 15,
    render: (ctx: OverviewWidgetContext) => {
      const limit = ctx.activeModel?.contextWindow ?? 128_000;
      const latestIn = ctx.chat?.usage.latestInput ?? 0;
      const pct = Math.min(100, (latestIn / Math.max(1, limit)) * 100);
      const barColor = pct >= 85 ? 'var(--dsh-err)' : pct >= 65 ? 'var(--dsh-warn)' : 'var(--dsh-ok)';
      const totalTokens = ctx.chat?.usage.totalTokens ?? 0;
      const cacheHitRate = ctx.chat?.usage.cacheHitRate;
      const tps = ctx.chat?.usage.tps;
      const compactionCount = ctx.chat?.compactionCount ?? 0;

      return (
        <div>
          <div className="px-1.5 pb-1 flex items-center justify-between gap-2 text-xs">
            <span className="font-medium dsh-text-sec flex items-center gap-1 min-w-0">
              <Gauge size={13} className="shrink-0 opacity-75" />
              <span>上下文</span>
              <span className="font-mono text-[11px] dsh-text-ter tabular">{pct.toFixed(1)}%</span>
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {ctx.chat && (
                <button
                  type="button"
                  onClick={() => ctx.actions.sendCommand('/compact')}
                  className="dsh-key-btn px-2 py-0.5 text-[11px] font-medium"
                  title="压缩当前上下文"
                >
                  压缩
                </button>
              )}
              <button
                type="button"
                onClick={() => ctx.actions.openDetailTab('context')}
                className="inline-flex items-center gap-0.5 text-[11px] dsh-text-ter hover:text-[var(--dsh-text)] pressable transition-colors"
              >
                <span>详情</span>
                <CaretRight size={12} />
              </button>
            </div>
          </div>
          <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
            <div className="px-3 py-2 space-y-1.5">
              <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(latestIn > 0 ? 2 : 0, pct)}%`, background: barColor }}
                />
              </div>
              <div className="flex items-center justify-between text-[10.5px] dsh-text-ter font-mono tabular">
                <span>{fmtNum(latestIn)} / {fmtTok(limit)}</span>
                <span className="truncate max-w-[130px] font-sans">{ctx.activeModel?.name || '默认模型'}</span>
              </div>
            </div>

            <div className="grid grid-cols-2 border-t border-[var(--dsh-hairline)]">
              <button
                type="button"
                onClick={() => ctx.actions.openDetailTab('usage')}
                className="px-3 py-2 text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
              >
                <div className="text-[10.5px] dsh-text-ter">Token 消耗</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">{fmtNum(totalTokens)}</div>
              </button>
              <div className="px-3 py-2 border-l border-[var(--dsh-hairline)]">
                <div className="text-[10.5px] dsh-text-ter">缓存命中率</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">
                  {cacheHitRate !== undefined ? `${cacheHitRate}%` : '—'}
                </div>
              </div>
              <div className="px-3 py-2 border-t border-[var(--dsh-hairline)]">
                <div className="text-[10.5px] dsh-text-ter">TPS</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">
                  {tps !== undefined ? `${tps}` : '—'}
                  {tps !== undefined && <span className="text-[10px] font-normal dsh-text-ter ml-0.5">tok/s</span>}
                </div>
              </div>
              <button
                type="button"
                onClick={() => ctx.actions.openDetailTab('context')}
                className="px-3 py-2 border-t border-l border-[var(--dsh-hairline)] text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
              >
                <div className="text-[10.5px] dsh-text-ter">压缩次数</div>
                <div className="text-[14px] font-mono font-semibold tabular mt-0.5">{compactionCount}</div>
              </button>
            </div>
          </div>
        </div>
      );
    }
  },
  {
    id: 'quick-settings',
    title: '环境与运行设置',
    description: '工作区目录、当前模型、执行主机与运行中发消息策略',
    category: 'builtin',
    defaultEnabled: true,
    order: 20,
    render: (ctx: OverviewWidgetContext) => (
      <div>
        <div className="px-1.5 pb-1 text-xs font-medium dsh-text-sec">运行环境</div>
        <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
          <button
            type="button"
            onClick={() => ctx.actions.openSheet(ctx.host ? 'picker' : 'pair')}
            className="w-full px-3 h-9 flex items-center justify-between hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <span className="dsh-text-sec">工作区</span>
            <span className="font-mono flex items-center gap-1 truncate max-w-[170px]">
              <span className="truncate">{ctx.workspace?.name || '未绑定'}</span>
              <CaretRight size={12} className="dsh-text-ter shrink-0" />
            </span>
          </button>
          <div className="dsh-hair-t mx-3" />
          <button
            type="button"
            onClick={() => ctx.actions.openSettings('models')}
            className="w-full px-3 h-9 flex items-center justify-between hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <span className="dsh-text-sec">模型与思考深度</span>
            <span className="flex items-center gap-1 truncate max-w-[170px]">
              <span className="truncate">
                {ctx.activeModel
                  ? `${ctx.activeModel.name} · ${THINKING_LABEL_MAP[ctx.activeModel.thinking] ?? ctx.activeModel.thinking}`
                  : ctx.chat?.model || '未选择'}
              </span>
              <CaretRight size={12} className="dsh-text-ter shrink-0" />
            </span>
          </button>
          <div className="dsh-hair-t mx-3" />
          <div className="px-3 h-9 flex items-center justify-between">
            <span className="dsh-text-sec">执行主机</span>
            <span className="font-mono truncate max-w-[170px]">{ctx.host?.name || '未连接'}</span>
          </div>
          <div className="dsh-hair-t mx-3" />
          <button
            type="button"
            onClick={ctx.actions.toggleSteerMode}
            className="w-full px-3 h-9 flex items-center justify-between hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <span className="dsh-text-sec">运行中发消息</span>
            <span>{ctx.steerMode === 'steer' ? '直接插话' : '加入排队'}</span>
          </button>
        </div>
      </div>
    )
  },
  {
    id: 'changed-files',
    title: '改动文件预览',
    description: '实时展示本次会话修改的文件与增删行摘要',
    category: 'builtin',
    defaultEnabled: true,
    order: 30,
    render: (ctx: OverviewWidgetContext) => {
      const files = ctx.chat?.changedFiles ?? [];
      return (
        <div>
          <button
            type="button"
            onClick={() => ctx.actions.openDetailTab('changes')}
            className="w-full px-1.5 pb-1 flex items-center justify-between gap-2 text-xs text-left pressable"
          >
            <span className="font-medium dsh-text-sec flex items-center gap-1.5">
              <GitDiff size={13} className="opacity-75" />
              <span>改动文件</span>
            </span>
            <span className="inline-flex items-center gap-0.5 text-[11px] dsh-text-ter">
              <span>{files.length > 0 ? `${files.length} 个` : '详情'}</span>
              <CaretRight size={12} />
            </span>
          </button>
          <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
            {files.length === 0 ? (
              <div className="px-3 py-2.5 text-[11.5px] dsh-text-ter">
                当前对话暂无文件改动
              </div>
            ) : (
              <div className="divide-y divide-[var(--dsh-hairline)]">
                {files.slice(0, 4).map((f) => (
                  <button
                    key={f.path}
                    type="button"
                    onClick={() => ctx.actions.openDetailTab('changes')}
                    className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left pressable hover:bg-[var(--dsh-pill-bg)] transition-colors"
                  >
                    <span className="font-mono truncate text-[11.5px]">{f.path}</span>
                    <span className="font-mono text-[10.5px] shrink-0 tabular">
                      <span style={{ color: 'var(--dsh-ok)' }}>{f.add}</span>{' '}
                      <span style={{ color: 'var(--dsh-err)' }}>{f.del}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }
  },
  {
    id: 'model-context',
    title: '模型参数与能力',
    description: '显示当前模型的上下文窗口、最大输出、多模态与推理档位',
    category: 'builtin',
    defaultEnabled: false,
    order: 40,
    render: (ctx: OverviewWidgetContext) => (
      <div>
        <button
          type="button"
          onClick={() =>
            ctx.activeModel
              ? ctx.actions.openSettings('model-detail', ctx.activeModel.providerId, ctx.activeModel.modelId)
              : ctx.actions.openSettings('models')
          }
          className="w-full px-1.5 pb-1 flex items-center justify-between gap-2 text-xs text-left pressable"
        >
          <span className="font-medium dsh-text-sec flex items-center gap-1.5 truncate">
            <Sparkle size={13} className="shrink-0 opacity-75" />
            <span className="truncate">{ctx.activeModel?.name || '模型参数与能力'}</span>
          </span>
          <span className="inline-flex items-center gap-0.5 text-[11px] dsh-text-ter shrink-0">
            <span>编辑</span>
            <CaretRight size={12} />
          </span>
        </button>
        <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
          {ctx.activeModel ? (
            <>
              <div className="grid grid-cols-2">
                <div className="px-3 py-2">
                  <div className="text-[10.5px] dsh-text-ter">上下文窗口</div>
                  <div className="text-[13.5px] font-mono font-semibold tabular mt-0.5">{fmtTok(ctx.activeModel.contextWindow)}</div>
                </div>
                <div className="px-3 py-2 border-l border-[var(--dsh-hairline)]">
                  <div className="text-[10.5px] dsh-text-ter">最大输出</div>
                  <div className="text-[13.5px] font-mono font-semibold tabular mt-0.5">{fmtTok(ctx.activeModel.maxTokens)}</div>
                </div>
              </div>
              <div className="px-3 py-1.5 border-t border-[var(--dsh-hairline)] flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] dsh-text-sec">
                <span>推理：{THINKING_LABEL_MAP[ctx.activeModel.thinking] ?? ctx.activeModel.thinking}</span>
                {ctx.activeModel.vision && <span>· 图片</span>}
                {ctx.activeModel.video && <span>· 视频</span>}
              </div>
            </>
          ) : (
            <div className="px-3 py-2.5 text-[11.5px] dsh-text-ter">
              连接宿主机并勾选模型后可在此快速预览能力
            </div>
          )}
        </div>
      </div>
    )
  },
  {
    id: 'recent-activity',
    title: '最近工具轨迹',
    description: '紧凑展示最近执行的读/改/命令步骤与运行状态',
    category: 'builtin',
    defaultEnabled: false,
    order: 50,
    render: (ctx: OverviewWidgetContext) => {
      const steps = ctx.chat?.recentSteps ?? [];
      return (
        <div>
          <button
            type="button"
            onClick={() => ctx.actions.openDetailTab('trajectory')}
            className="w-full px-1.5 pb-1 flex items-center justify-between gap-2 text-xs text-left pressable"
          >
            <span className="font-medium dsh-text-sec flex items-center gap-1.5">
              <TerminalWindow size={13} className="opacity-75" />
              <span>最近工具轨迹</span>
            </span>
            <span className="inline-flex items-center gap-0.5 text-[11px] dsh-text-ter">
              <span>全部</span>
              <CaretRight size={12} />
            </span>
          </button>
          <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
            {steps.length === 0 ? (
              <div className="px-3 py-2.5 text-[11.5px] dsh-text-ter">
                暂无工具执行记录
              </div>
            ) : (
              <div className="divide-y divide-[var(--dsh-hairline)]">
                {steps.slice(-4).reverse().map((st, idx) => (
                  <div
                    key={idx}
                    className="px-3 py-2 flex items-center justify-between gap-2"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      {st.kind === 'read' ? (
                        <FileText size={12} className="dsh-text-sec shrink-0" />
                      ) : st.kind === 'edit' ? (
                        <PencilSimpleLine size={12} className="dsh-text-sec shrink-0" />
                      ) : (
                        <TerminalWindow size={12} className="dsh-text-sec shrink-0" />
                      )}
                      <span className="font-mono text-[11px] truncate">{st.text}</span>
                    </span>
                    {st.running ? (
                      <span className="quiet-arc shrink-0" style={{ width: 10, height: 10 }} />
                    ) : (
                      <span className="text-[10px] dsh-text-ter shrink-0">完成</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }
  },
  {
    id: 'quick-commands',
    title: '快捷指令',
    description: '一键触发 /compact、/fork、/tree 与新建对话',
    category: 'builtin',
    defaultEnabled: false,
    order: 60,
    render: (ctx: OverviewWidgetContext) => (
      <div>
        <div className="px-1.5 pb-1 text-xs font-medium dsh-text-sec flex items-center gap-1.5">
          <Lightning size={13} className="opacity-75" />
          <span>快捷指令</span>
        </div>
        <div className="dsh-glass-card rounded-[15px] overflow-hidden text-xs">
          <div className="grid grid-cols-2">
            {[
              { cmd: '/compact', label: '压缩上下文' },
              { cmd: '/fork', label: '分叉对话' },
              { cmd: '/tree', label: '查看分支树' },
              { cmd: '/new', label: '新建对话' }
            ].map((item, idx) => (
              <button
                key={item.cmd}
                type="button"
                onClick={() => ctx.actions.sendCommand(item.cmd)}
                className={`px-3 py-2 text-left space-y-0.5 pressable hover:bg-[var(--dsh-pill-bg)] transition-colors ${
                  idx % 2 === 1 ? 'border-l border-[var(--dsh-hairline)]' : ''
                } ${idx >= 2 ? 'border-t border-[var(--dsh-hairline)]' : ''}`}
              >
                <div className="font-mono text-[10.5px] dsh-text-ter">{item.cmd}</div>
                <div className="text-[11.5px] font-medium truncate">{item.label}</div>
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }
];

export const DEFAULT_OVERVIEW_WIDGET_IDS = BUILTIN_OVERVIEW_WIDGETS.filter((w) => w.defaultEnabled !== false).map(
  (w) => w.id
);

/**
 * Resolves the active ordered overview widget list by combining:
 * 1. User's saved custom ordering (`savedIds`), filtered to widgets currently available.
 * 2. Any newly registered plugin widgets with `defaultEnabled !== false` that the user has not dismissed.
 */
export function resolveOrderedOverviewWidgets(
  allWidgets: OverviewCardSlot[],
  savedIds: string[],
  dismissedIds: string[]
): { active: OverviewCardSlot[]; available: OverviewCardSlot[] } {
  const byId = new Map(allWidgets.map((w) => [w.id, w]));
  const dismissedSet = new Set(dismissedIds);
  const active: OverviewCardSlot[] = [];
  const seen = new Set<string>();

  for (const id of savedIds) {
    const w = byId.get(id);
    if (w && !seen.has(id)) {
      active.push(w);
      seen.add(id);
    }
  }

  // Auto-surface newly added default-enabled widgets (builtin or plugin) unless explicitly dismissed
  for (const w of allWidgets) {
    if (w.defaultEnabled !== false && !seen.has(w.id) && !dismissedSet.has(w.id)) {
      active.push(w);
      seen.add(w.id);
    }
  }

  const available = allWidgets.filter((w) => !seen.has(w.id));
  return { active, available };
}
