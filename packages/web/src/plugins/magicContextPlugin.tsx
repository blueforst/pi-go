import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowsClockwise,
  Brain,
  Check,
  Copy,
  GearSix,
  Lightning,
  Sparkle,
  Stack,
  WarningCircle
} from '@phosphor-icons/react';
import type { CtxStatusResult } from '@pi-go/protocol';
import {
  pluginRegistry,
  type OverviewWidgetContext,
  type PiGoFrontendPlugin,
  type RightPanelTabRenderContext
} from '../lib/plugins';
import { liveTransport } from '../store/useAppStore';

export const MAGIC_CONTEXT_PLUGIN_ID = 'magic-context';
export const MAGIC_CONTEXT_OVERVIEW_ID = 'magic-context-overview';
export const MAGIC_CONTEXT_TAB_ID = 'magic-context-ctx';

interface CachedCtxEntry {
  data: CtxStatusResult | null;
  loading: boolean;
  error: string | null;
  fetchedAt: number;
}

const ctxCache = new Map<string, CachedCtxEntry>();
const inflight = new Map<string, Promise<CtxStatusResult | null>>();
const subscribers = new Set<() => void>();

function notifyCache(): void {
  for (const fn of subscribers) fn();
}

function cacheKey(sessionId: string | null): string {
  return sessionId || '__global__';
}

export function invalidateCtxStatus(sessionId?: string | null): void {
  if (sessionId) {
    ctxCache.delete(cacheKey(sessionId));
  } else {
    ctxCache.clear();
  }
  notifyCache();
}

export async function fetchCtxStatus(
  sessionId: string | null,
  workspaceId?: string | null,
  refresh = false
): Promise<CtxStatusResult | null> {
  const key = cacheKey(sessionId);
  if (!liveTransport.isConnected) {
    return ctxCache.get(key)?.data ?? null;
  }

  const pending = inflight.get(key);
  if (pending && !refresh) return pending;

  const prev = ctxCache.get(key);
  ctxCache.set(key, {
    data: prev?.data ?? null,
    loading: true,
    error: null,
    fetchedAt: prev?.fetchedAt ?? 0
  });
  notifyCache();

  const req = liveTransport
    .rpc<CtxStatusResult>({
      method: 'sessions.ctxStatus',
      params: {
        ...(sessionId ? { sessionId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        refresh
      }
    })
    .then((res) => {
      ctxCache.set(key, {
        data: res,
        loading: false,
        error: res.error ?? null,
        fetchedAt: Date.now()
      });
      notifyCache();
      return res;
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      ctxCache.set(key, {
        data: prev?.data ?? null,
        loading: false,
        error: message,
        fetchedAt: Date.now()
      });
      notifyCache();
      return prev?.data ?? null;
    })
    .finally(() => {
      if (inflight.get(key) === req) inflight.delete(key);
    });

  inflight.set(key, req);
  return req;
}

function useCtxStatus(
  sessionId: string | null,
  workspaceId?: string | null,
  signalKey?: string
): {
  data: CtxStatusResult | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
} {
  const key = cacheKey(sessionId);
  const [, setTick] = useState(0);

  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    subscribers.add(onChange);
    return () => {
      subscribers.delete(onChange);
    };
  }, []);

  useEffect(() => {
    if (!liveTransport.isConnected) return;
    const cached = ctxCache.get(key);
    const stale = !cached || Date.now() - cached.fetchedAt > 1500;
    if (stale) {
      void fetchCtxStatus(sessionId, workspaceId, false);
    }
  }, [key, sessionId, workspaceId, signalKey]);

  const refresh = useCallback(() => {
    void fetchCtxStatus(sessionId, workspaceId, true);
  }, [sessionId, workspaceId]);

  const entry = ctxCache.get(key);
  return {
    data: entry?.data ?? null,
    loading: entry?.loading ?? false,
    error: entry?.error ?? null,
    refresh
  };
}

function fmtTokens(n?: number | null): string {
  if (!n || !Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtBytes(n?: number | null): string {
  if (!n || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function pressureColor(pct: number): string {
  if (pct >= 85) return 'var(--dsh-err)';
  if (pct >= 60) return 'var(--dsh-warn)';
  return 'var(--dsh-ok)';
}

function MagicContextOverviewCard({ ctx }: { ctx: OverviewWidgetContext }) {
  const signalKey = `${ctx.host?.status ?? ''}:${ctx.chat?.status ?? ''}:${ctx.chat?.turnCount ?? 0}`;
  const { data, loading, refresh } = useCtxStatus(ctx.sessionId, ctx.workspace?.id ?? null, signalKey);

  const inTok = data?.fields.inputTokens ?? 0;
  const maxTok =
    (data?.fields.usableContextTokens && data.fields.usableContextTokens > 0
      ? data.fields.usableContextTokens
      : 0) ||
    ctx.activeModel?.contextWindow ||
    0;
  const rawPct = Number(data?.fields.usagePercentage ?? 0);
  const pct = Math.min(
    100,
    Math.max(0, rawPct > 0 ? rawPct : maxTok > 0 && inTok > 0 ? (inTok / maxTok) * 100 : 0)
  );
  const details = data?.details;
  const historianRunning = Boolean(details?.historian?.inProgress);
  const installed = data ? data.installed : true;
  const barColor = pressureColor(pct);

  const runQuick = (cmd: string) => {
    ctx.actions.sendCommand(cmd);
    window.setTimeout(() => void fetchCtxStatus(ctx.sessionId, ctx.workspace?.id ?? null, true), 700);
  };

  return (
    <div className="dsh-glass-card rounded-[14px] overflow-hidden text-xs">
      <div className="px-3 pt-2.5 pb-2 space-y-1.5">
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <Brain size={13} className="dsh-text-sec shrink-0" />
            <span className="font-semibold truncate">Magic Context</span>
            <span
              className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
              style={{
                background: !installed
                  ? 'var(--dsh-pill-bg)'
                  : historianRunning
                    ? 'color-mix(in srgb, var(--dsh-warn) 14%, transparent)'
                    : 'color-mix(in srgb, var(--dsh-ok) 14%, transparent)',
                color: !installed
                  ? 'var(--dsh-text-tertiary)'
                  : historianRunning
                    ? 'var(--dsh-warn)'
                    : 'var(--dsh-ok)'
              }}
            >
              {!installed ? '未安装' : historianRunning ? '压缩中' : '已启用'}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={refresh}
              className="w-6 h-6 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] dsh-text-sec"
              title="刷新 ctx-status"
            >
              <ArrowsClockwise size={12} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={() => ctx.actions.openDetailTab('context')}
              className="text-[11px] font-medium pressable"
              style={{ color: 'var(--dsh-accent)' }}
            >
              详情
            </button>
          </div>
        </div>

        {!installed ? (
          <div className="text-[11px] dsh-text-ter leading-relaxed">
            宿主机暂未检测到 <span className="font-mono">@cortexkit/pi-magic-context</span>。
          </div>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-mono font-semibold tabular" style={{ color: barColor }}>
                {pct.toFixed(1)}%
              </span>
              <span className="font-mono dsh-text-ter truncate tabular">
                {fmtTokens(inTok)} / {maxTok > 0 ? fmtTokens(maxTok) : '—'}
              </span>
            </div>
            <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%`, background: barColor }}
              />
            </div>
          </div>
        )}
      </div>

      {installed && (
        <>
          <div className="grid grid-cols-2 border-t border-[var(--dsh-hairline)] text-[11px]">
            <div className="px-3 py-2">
              <div className="text-[10.5px] dsh-text-ter">历史分区</div>
              <div className="text-[13px] font-mono font-semibold tabular mt-0.5 truncate">
                {details?.compartmentCount ?? 0} 块
                {details?.lastCompartmentRange ? ` · #${details.lastCompartmentRange}` : ''}
              </div>
            </div>
            <div className="px-3 py-2 border-l border-[var(--dsh-hairline)]">
              <div className="text-[10.5px] dsh-text-ter">记忆 / 笔记</div>
              <div className="text-[13px] font-mono font-semibold tabular mt-0.5 truncate">
                {details?.memoryCount ?? 0} / {details?.noteCount ?? 0}
              </div>
            </div>
            <div className="px-3 py-2 border-t border-[var(--dsh-hairline)]">
              <div className="text-[10.5px] dsh-text-ter">活跃标签</div>
              <div className="text-[13px] font-mono font-semibold tabular mt-0.5 truncate">
                {details?.activeTags ?? 0}
                {(details?.droppedTags ?? 0) > 0 ? ` (-${details?.droppedTags})` : ''}
              </div>
            </div>
            <div className="px-3 py-2 border-t border-l border-[var(--dsh-hairline)]">
              <div className="text-[10.5px] dsh-text-ter">待处理 / TTL</div>
              <div className="text-[13px] font-mono font-semibold tabular mt-0.5 truncate">
                {details?.pendingOps ?? 0} · {(data?.fields.cacheLifetime || '5m').split(' ')[0]}
              </div>
            </div>
          </div>

          <div className="px-3 py-1.5 border-t border-[var(--dsh-hairline)] flex items-center justify-between gap-1.5">
            <button
              type="button"
              onClick={() => ctx.actions.openSettings('plugin-magic-context')}
              className="text-[10.5px] font-mono dsh-text-ter hover:text-[var(--dsh-text)] truncate inline-flex items-center gap-1 min-w-0"
              title="配置 Magic Context 模型"
            >
              <GearSix size={11} className="shrink-0" />
              <span className="truncate">
                {details?.historianModel || data?.fields.historianRunner || '配置摘要模型'}
              </span>
            </button>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => runQuick('/ctx-flush')}
                className="dsh-soft-btn px-2 py-0.5 rounded-full text-[10.5px] font-mono"
                title="立即执行队列中的待处理操作"
              >
                flush
              </button>
              <button
                type="button"
                onClick={() => runQuick('/ctx-wrapup')}
                className="dsh-soft-btn px-2 py-0.5 rounded-full text-[10.5px] font-mono"
                title="归档旧对话历史"
              >
                wrapup
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function MagicContextDetailTab({ ctx }: { ctx: RightPanelTabRenderContext }) {
  const signalKey = `${ctx.chatStatus ?? ''}:${ctx.turnCount ?? 0}`;
  const { data, loading, error, refresh } = useCtxStatus(ctx.sessionId, ctx.workspaceId ?? null, signalKey);
  const [copied, setCopied] = useState(false);

  const details = data?.details;
  const fields = data?.fields;
  const inTok = fields?.inputTokens ?? 0;
  const maxTok =
    (fields?.usableContextTokens && fields.usableContextTokens > 0 ? fields.usableContextTokens : 0) ||
    ctx.contextWindow ||
    0;
  const rawPct = Number(fields?.usagePercentage ?? 0);
  const pct = Math.min(
    100,
    Math.max(0, rawPct > 0 ? rawPct : maxTok > 0 && inTok > 0 ? (inTok / maxTok) * 100 : 0)
  );
  const barColor = pressureColor(pct);
  const historianModel = details?.historianModel || fields?.historianRunner || '';

  const runCmd = (cmd: string) => {
    ctx.onSendCommand?.(cmd);
    window.setTimeout(() => void fetchCtxStatus(ctx.sessionId, ctx.workspaceId ?? null, true), 700);
  };

  const copyRaw = () => {
    if (!data?.rawText) return;
    void navigator.clipboard?.writeText(data.rawText).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  if (!liveTransport.isConnected) {
    return (
      <div className="dsh-glass-card rounded-[14px] p-4 text-center space-y-2">
        <div className="text-xs dsh-text-ter">未连接到宿主机，暂时无法读取 Magic Context 状态。</div>
      </div>
    );
  }

  if (data && !data.installed) {
    return (
      <div className="dsh-glass-card rounded-[14px] p-3.5 space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <Brain size={14} className="dsh-text-sec" />
          <span>Magic Context 未在宿主机安装</span>
        </div>
        <div className="text-[11.5px] dsh-text-sec leading-relaxed">
          在宿主机运行 <span className="font-mono">pi install npm:@cortexkit/pi-magic-context</span> 后，此处将自动展示实时{' '}
          <span className="font-mono">/ctx-status</span> 数据。
        </div>
        {ctx.onOpenSettings && (
          <button
            type="button"
            onClick={() => ctx.onOpenSettings?.('plugin-magic-context')}
            className="dsh-soft-btn px-3 py-1 rounded-full text-xs font-medium inline-flex items-center gap-1"
          >
            <GearSix size={12} />
            <span>前往插件设置</span>
          </button>
        )}
      </div>
    );
  }

  const breakdownItems = [
    { label: '系统提示', value: details?.systemPromptTokens ?? 0 },
    { label: '对话正文', value: details?.conversationTokens ?? 0 },
    { label: '工具调用', value: details?.toolCallTokens ?? 0 },
    { label: '受保护区', value: details?.protectedTokens ?? 0 }
  ];
  const hasBreakdown = breakdownItems.some((item) => item.value > 0);
  const compartments = details?.compartments ?? [];
  const warnings = fields?.warnings ?? [];

  return (
    <div className="space-y-2.5">
      {/* Header & Controls */}
      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        <div className="p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <Brain size={14} className="dsh-text-sec shrink-0" />
              <span className="text-xs font-semibold truncate">Magic Context · ctx-status</span>
              {details?.historian?.inProgress && (
                <span
                  className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
                  style={{ background: 'color-mix(in srgb, var(--dsh-warn) 14%, transparent)', color: 'var(--dsh-warn)' }}
                >
                  归档中
                </span>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {ctx.onOpenSettings && (
                <button
                  type="button"
                  onClick={() => ctx.onOpenSettings?.('plugin-magic-context')}
                  className="dsh-soft-btn px-2 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1"
                  title="配置 Magic Context 模型"
                >
                  <GearSix size={11} />
                  <span>模型</span>
                </button>
              )}
              <button
                type="button"
                onClick={refresh}
                className="dsh-soft-btn px-2 py-0.5 rounded-full text-[11px] font-medium inline-flex items-center gap-1"
                title="刷新 ctx-status"
              >
                <ArrowsClockwise size={11} className={loading ? 'animate-spin' : ''} />
                <span>刷新</span>
              </button>
            </div>
          </div>

          {/* Context Pressure Bar */}
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-lg font-mono font-bold leading-none tabular" style={{ color: barColor }}>
                {pct.toFixed(1)}%
              </span>
              <span className="text-[11px] font-mono dsh-text-sec truncate tabular">
                {fmtTokens(inTok)} / {maxTok > 0 ? fmtTokens(maxTok) : '未知窗口'} tokens
              </span>
            </div>
            <div className="h-2 rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%`, background: barColor }}
              />
            </div>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pt-0.5 text-[10.5px] dsh-text-ter font-mono">
              {fields?.automaticCompression && (
                <span>自动压缩 {fields.automaticCompression.replace(/^at\s+/i, '')}</span>
              )}
              {fields?.cacheLifetime && <span>· 缓存 {fields.cacheLifetime}</span>}
              {details?.statusLine && <span className="truncate max-w-full">· {details.statusLine}</span>}
            </div>
          </div>
        </div>

        {hasBreakdown && (
          <div className="grid grid-cols-2 border-t border-[var(--dsh-hairline)] text-[11px]">
            {breakdownItems.map((item, idx) => (
              <div
                key={item.label}
                className={`px-3 py-1.5 flex items-center justify-between ${idx % 2 === 1 ? 'border-l border-[var(--dsh-hairline)]' : ''} ${idx >= 2 ? 'border-t border-[var(--dsh-hairline)]' : ''}`}
              >
                <span className="dsh-text-ter">{item.label}</span>
                <span className="font-mono font-medium tabular">{fmtTokens(item.value)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Warnings or Error */}
      {(error || warnings.length > 0) && (
        <div
          className="rounded-[14px] px-3 py-2 space-y-1 text-[11.5px]"
          style={{
            background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)',
            color: 'var(--dsh-warn)'
          }}
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <WarningCircle size={14} weight="fill" />
            <span>状态提醒</span>
          </div>
          {error && <div className="font-mono text-[11px] break-all">{error}</div>}
          {warnings.map((w, idx) => (
            <div key={idx} className="font-mono text-[11px] break-all">
              • {w}
            </div>
          ))}
        </div>
      )}

      {/* Structured Metrics Card */}
      <div className="dsh-glass-card rounded-[14px] overflow-hidden text-[11.5px]">
        <div className="grid grid-cols-2">
          <div className="px-3 py-2.5">
            <div className="text-[10.5px] dsh-text-ter">历史分区</div>
            <div className="font-mono font-semibold text-sm tabular mt-0.5">{details?.compartmentCount ?? 0} 块</div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5 truncate">
              {details?.lastCompartmentRange ? `消息 #${details.lastCompartmentRange}` : fields?.historyCompression || '等待累积历史'}
            </div>
          </div>
          <div className="px-3 py-2.5 border-l border-[var(--dsh-hairline)]">
            <div className="text-[10.5px] dsh-text-ter">标签索引</div>
            <div className="font-mono font-semibold text-sm tabular mt-0.5">
              {details?.activeTags ?? 0} 活跃
            </div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5 truncate">
              丢弃 {details?.droppedTags ?? 0} · {fmtBytes(details?.totalBytes)}
            </div>
          </div>
          <div className="px-3 py-2.5 border-t border-[var(--dsh-hairline)]">
            <div className="text-[10.5px] dsh-text-ter">长期记忆与笔记</div>
            <div className="font-mono font-semibold text-sm tabular mt-0.5">
              {details?.memoryCount ?? 0} / {details?.noteCount ?? 0}
            </div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5 truncate">
              {fields?.memorySummary || '项目级持久化记忆'}
            </div>
          </div>
          <div className="px-3 py-2.5 border-t border-l border-[var(--dsh-hairline)]">
            <div className="text-[10.5px] dsh-text-ter">队列与回收</div>
            <div className="font-mono font-semibold text-sm tabular mt-0.5">{details?.pendingOps ?? 0} 项</div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5 truncate">
              {fields?.reclaimable || 'none'}
            </div>
          </div>
        </div>
      </div>

      {/* Historian & Dreamer Runners */}
      <div className="dsh-glass-card rounded-[14px] overflow-hidden text-[11.5px]">
        <div className="px-3 py-2 flex items-center justify-between">
          <span className="text-xs font-semibold inline-flex items-center gap-1.5">
            <Sparkle size={13} className="dsh-text-sec" />
            <span>后台压缩与记忆引擎</span>
          </span>
          {ctx.onOpenSettings && (
            <button
              type="button"
              onClick={() => ctx.onOpenSettings?.('plugin-magic-context')}
              className="text-[11px] font-medium pressable"
              style={{ color: 'var(--dsh-accent)' }}
            >
              配置模型
            </button>
          )}
        </div>
        <div className="border-t border-[var(--dsh-hairline)] divide-y divide-[var(--dsh-hairline)]">
          <div className="px-3 py-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="font-medium">Historian 摘要器</div>
              <div className="text-[10.5px] font-mono dsh-text-ter truncate mt-0.5">
                {historianModel || '未指定模型（跟随默认）'}
              </div>
            </div>
            <div className="text-right shrink-0">
              <div className="font-mono font-medium tabular">{details?.historian?.runs ?? 0} 次运行</div>
              <div className="text-[10.5px] dsh-text-ter">
                {details?.historian?.inProgress ? '正在压缩' : details?.historian?.failureCount ? `失败 ${details.historian.failureCount}` : '空闲'}
              </div>
            </div>
          </div>
          <div className="px-3 py-2 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="font-medium">Dreamer 记忆整理</div>
              <div className="text-[10.5px] dsh-text-ter truncate mt-0.5">
                {details?.dreamer?.scheduleSummary || (details?.dreamer?.enabled ? '已启用' : '未启用')}
              </div>
            </div>
            <span
              className="px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0"
              style={{
                background: details?.dreamer?.enabled
                  ? 'color-mix(in srgb, var(--dsh-ok) 14%, transparent)'
                  : 'var(--dsh-pill-bg)',
                color: details?.dreamer?.enabled ? 'var(--dsh-ok)' : 'var(--dsh-text-tertiary)'
              }}
            >
              {details?.dreamer?.enabled ? '开启' : '关闭'}
            </span>
          </div>
        </div>
      </div>

      {/* Compartments list */}
      {compartments.length > 0 && (
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3 py-2 flex items-center justify-between text-xs font-semibold">
            <span className="inline-flex items-center gap-1.5">
              <Stack size={13} className="dsh-text-sec" />
              <span>最近历史分区（{compartments.length}）</span>
            </span>
          </div>
          <div className="border-t border-[var(--dsh-hairline)] divide-y divide-[var(--dsh-hairline)]">
            {compartments.map((c) => (
              <div
                key={c.sequence}
                className="px-3 py-2 flex items-center justify-between gap-2 text-[11px]"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium truncate">
                    <span className="font-mono dsh-text-ter mr-1">#{c.sequence}</span>
                    {c.title}
                  </div>
                  <div className="text-[10px] font-mono dsh-text-ter mt-0.5">
                    消息 #{c.startMessage}–{c.endMessage}
                    {c.episodeType ? ` · ${c.episodeType}` : ''}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Quick /ctx-* commands */}
      <div className="dsh-glass-card rounded-[14px] p-2.5 space-y-1.5">
        <div className="text-xs font-semibold inline-flex items-center gap-1.5">
          <Lightning size={13} className="dsh-text-sec" />
          <span>快捷操作</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[
            { cmd: '/ctx-flush', label: '/ctx-flush', tip: '立即执行队列待处理操作' },
            { cmd: '/ctx-wrapup', label: '/ctx-wrapup', tip: '归档旧对话并保留近期原文' },
            { cmd: '/ctx-recomp', label: '/ctx-recomp', tip: '从原始历史重建分区摘要' },
            { cmd: '/ctx-dream', label: '/ctx-dream', tip: '立即触发 Dreamer 记忆整理' }
          ].map((item) => (
            <button
              key={item.cmd}
              type="button"
              onClick={() => runCmd(item.cmd)}
              title={item.tip}
              className="dsh-soft-btn px-2.5 py-1 rounded-full text-[11px] font-mono font-medium"
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Collapsible raw /ctx-status output */}
      {data?.rawText && (
        <details className="dsh-glass-card rounded-[14px] p-2.5 text-[11px]">
          <summary className="cursor-pointer select-none flex items-center justify-between font-medium dsh-text-sec">
            <span>原始 /ctx-status 输出</span>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                copyRaw();
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full dsh-soft-btn text-[10.5px]"
            >
              {copied ? <Check size={11} weight="bold" /> : <Copy size={11} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </summary>
          <pre className="mt-2 p-2 rounded-xl font-mono text-[10.5px] leading-relaxed overflow-x-auto whitespace-pre-wrap break-words" style={{ background: 'var(--dsh-pill-bg)' }}>
            {data.rawText}
          </pre>
        </details>
      )}
    </div>
  );
}

export const magicContextPlugin: PiGoFrontendPlugin = {
  id: MAGIC_CONTEXT_PLUGIN_ID,
  name: 'Magic Context',
  version: '0.1.0',
  overviewCards: [
    {
      id: MAGIC_CONTEXT_OVERVIEW_ID,
      title: 'Magic Context',
      description: '上下文压力、历史分区、长期记忆与快捷 /ctx-* 控制',
      category: 'plugin',
      pluginId: MAGIC_CONTEXT_PLUGIN_ID,
      pluginName: 'Magic Context',
      defaultEnabled: true,
      order: 25,
      render: (ctx) => <MagicContextOverviewCard ctx={ctx} />,
      renderPreview: () => (
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-medium">Magic Context 压力与记忆</span>
          <span className="font-mono dsh-text-ter">分区 · 记忆 · /ctx-*</span>
        </div>
      )
    }
  ],
  rightPanelTabs: [
    {
      id: MAGIC_CONTEXT_TAB_ID,
      label: '上下文',
      replacesTab: 'context',
      order: 20,
      render: (ctx) => <MagicContextDetailTab ctx={ctx} />
    }
  ]
};

export function syncMagicContextPlugin(enabled: boolean): void {
  if (enabled) {
    pluginRegistry.register(magicContextPlugin);
  } else {
    pluginRegistry.unregister(MAGIC_CONTEXT_PLUGIN_ID);
  }
}
