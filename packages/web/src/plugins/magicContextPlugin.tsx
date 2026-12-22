import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowsClockwise,
  Brain,
  CaretRight,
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
        ...(sessionId && !sessionId.startsWith('pending-') ? { sessionId } : {}),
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
    <div>
      <div className="px-1.5 pb-1.5 flex items-center justify-between gap-1.5 text-[11.5px]">
        <div className="flex items-center gap-1.5 min-w-0">
          <Brain size={13} className="dsh-text-sec opacity-75 shrink-0" />
          <span className="font-medium dsh-text-sec truncate">Magic Context</span>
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
            className="dsh-key-btn w-6 h-6 flex items-center justify-center"
            title="刷新 ctx-status"
          >
            <ArrowsClockwise size={12} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => ctx.actions.openDetailTab('context')}
            className="inline-flex items-center gap-0.5 text-[11px] dsh-text-ter hover:text-[var(--dsh-text)] pressable transition-colors"
          >
            <span>详情</span>
            <CaretRight size={11} />
          </button>
        </div>
      </div>

      <div className="dsh-glass-card rounded-[14px] overflow-hidden text-xs">
        {!installed ? (
          <div className="px-3.5 py-3 text-[11.5px] dsh-text-ter leading-relaxed">
            宿主机暂未检测到 <span className="font-mono">@cortexkit/pi-magic-context</span>。
          </div>
        ) : (
          <>
            <div className="px-3.5 pt-3 pb-2.5 space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <span
                  className="text-[18px] font-semibold tabular tracking-tight leading-none"
                  style={{ color: inTok > 0 ? barColor : 'var(--dsh-text)' }}
                >
                  {pct.toFixed(1)}%
                </span>
                <span className="text-[11px] dsh-text-ter truncate tabular">
                  {fmtTokens(inTok)} / {maxTok > 0 ? fmtTokens(maxTok) : '—'}
                </span>
              </div>
              <div className="h-[5px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                <div
                  className="h-full rounded-full dsh-bar-fill"
                  style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%`, background: barColor }}
                />
              </div>
            </div>

            <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

            <div className="flex items-stretch">
              <div className="flex-1 min-w-0 px-2 py-2 text-center" title={details?.lastCompartmentRange ? `消息 #${details.lastCompartmentRange}` : undefined}>
                <div className="text-[13px] font-medium tabular tracking-tight leading-tight">
                  {details?.compartmentCount ?? 0}
                </div>
                <div className="text-[10px] dsh-text-ter mt-0.5">分区</div>
              </div>
              <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
              <div className="flex-1 min-w-0 px-2 py-2 text-center">
                <div className="text-[13px] font-medium tabular tracking-tight leading-tight">
                  {details?.memoryCount ?? 0}/{details?.noteCount ?? 0}
                </div>
                <div className="text-[10px] dsh-text-ter mt-0.5">记忆</div>
              </div>
              <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
              <div className="flex-1 min-w-0 px-2 py-2 text-center">
                <div className="text-[13px] font-medium tabular tracking-tight leading-tight">
                  {details?.activeTags ?? 0}
                </div>
                <div className="text-[10px] dsh-text-ter mt-0.5">标签</div>
              </div>
              <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
              <div className="flex-1 min-w-0 px-2 py-2 text-center" title={`缓存 TTL：${data?.fields.cacheLifetime || '5m'}`}>
                <div className="text-[13px] font-medium tabular tracking-tight leading-tight">
                  {details?.pendingOps ?? 0}
                </div>
                <div className="text-[10px] dsh-text-ter mt-0.5">待处理</div>
              </div>
            </div>

            <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

            <div className="px-3.5 py-2 flex items-center justify-between gap-1.5">
              <button
                type="button"
                onClick={() => ctx.actions.openSettings('plugin-magic-context')}
                className="text-[11px] font-mono dsh-text-ter hover:text-[var(--dsh-text)] truncate inline-flex items-center gap-1 min-w-0 transition-colors"
                title="配置 Magic Context 模型"
              >
                <GearSix size={12} className="shrink-0" />
                <span className="truncate">
                  {details?.historianModel || data?.fields.historianRunner || '配置摘要模型'}
                </span>
              </button>
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => runQuick('/ctx-flush')}
                  className="dsh-key-btn px-2 py-0.5 text-[10.5px] font-mono"
                  title="立即执行队列中的待处理操作"
                >
                  flush
                </button>
                <button
                  type="button"
                  onClick={() => runQuick('/ctx-wrapup')}
                  className="dsh-key-btn px-2 py-0.5 text-[10.5px] font-mono"
                  title="归档旧对话历史"
                >
                  wrapup
                </button>
              </div>
            </div>
          </>
        )}
      </div>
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
    <div className="space-y-3.5">
      {/* Header & Pressure Gauge */}
      <div>
        <div className="px-1.5 pb-1.5 flex items-center justify-between gap-2 text-[11.5px]">
          <div className="flex items-center gap-1.5 min-w-0">
            <Brain size={13} className="dsh-text-sec opacity-75 shrink-0" />
            <span className="font-medium dsh-text-sec truncate">Magic Context</span>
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
                className="dsh-key-btn px-2 py-0.5 text-[11px] font-medium inline-flex items-center gap-1"
                title="配置 Magic Context 模型"
              >
                <GearSix size={12} />
                <span>模型</span>
              </button>
            )}
            <button
              type="button"
              onClick={refresh}
              className="dsh-key-btn w-6 h-6 flex items-center justify-center"
              title="刷新 ctx-status"
            >
              <ArrowsClockwise size={12} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3.5 pt-3 pb-2.5 space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <span
                className="text-[20px] font-semibold leading-none tabular tracking-tight"
                style={{ color: inTok > 0 ? barColor : 'var(--dsh-text)' }}
              >
                {pct.toFixed(1)}%
              </span>
              <span className="text-[11px] dsh-text-ter truncate tabular">
                {fmtTokens(inTok)} / {maxTok > 0 ? fmtTokens(maxTok) : '未知窗口'} tokens
              </span>
            </div>
            <div className="h-[5px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
              <div
                className="h-full rounded-full dsh-bar-fill"
                style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%`, background: barColor }}
              />
            </div>
            {(fields?.automaticCompression || fields?.cacheLifetime || details?.statusLine) && (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 text-[10.5px] dsh-text-ter">
                {fields?.automaticCompression && (
                  <span>自动压缩 {fields.automaticCompression.replace(/^at\s+/i, '')}</span>
                )}
                {fields?.cacheLifetime && <span>· 缓存 {fields.cacheLifetime}</span>}
                {details?.statusLine && <span className="truncate max-w-full">· {details.statusLine}</span>}
              </div>
            )}
          </div>

          {hasBreakdown && (
            <>
              <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
              <div className="px-3.5 py-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                {breakdownItems.map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-2">
                    <span className="dsh-text-ter">{item.label}</span>
                    <span className="font-medium tabular">{fmtTokens(item.value)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Warnings or Error */}
      {(error || warnings.length > 0) && (
        <div
          className="rounded-[14px] px-3.5 py-2.5 space-y-1 text-[11.5px]"
          style={{
            background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)',
            color: 'var(--dsh-warn)'
          }}
        >
          <div className="flex items-center gap-1.5 font-medium">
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
        <div className="flex items-stretch">
          <div className="flex-1 min-w-0 px-3 py-2.5 text-center">
            <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">
              {details?.compartmentCount ?? 0}
            </div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5">历史分区</div>
          </div>
          <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
          <div className="flex-1 min-w-0 px-3 py-2.5 text-center">
            <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">
              {details?.activeTags ?? 0}
            </div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5">活跃标签</div>
          </div>
          <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
          <div className="flex-1 min-w-0 px-3 py-2.5 text-center">
            <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">
              {details?.memoryCount ?? 0}/{details?.noteCount ?? 0}
            </div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5">记忆/笔记</div>
          </div>
          <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
          <div className="flex-1 min-w-0 px-3 py-2.5 text-center">
            <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">
              {details?.pendingOps ?? 0}
            </div>
            <div className="text-[10.5px] dsh-text-ter mt-0.5">队列</div>
          </div>
        </div>
        {(details?.lastCompartmentRange || details?.totalBytes || fields?.reclaimable) && (
          <>
            <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
            <div className="px-3.5 py-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] dsh-text-ter">
              {details?.lastCompartmentRange && <span>分区 #{details.lastCompartmentRange}</span>}
              {details?.totalBytes ? <span>索引 {fmtBytes(details.totalBytes)}</span> : null}
              {fields?.reclaimable && fields.reclaimable !== 'none' && <span>可回收 {fields.reclaimable}</span>}
            </div>
          </>
        )}
      </div>

      {/* Historian & Dreamer Runners */}
      <div>
        <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
          <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <Sparkle size={13} className="opacity-75" />
            <span>后台压缩与记忆引擎</span>
          </span>
          {ctx.onOpenSettings && (
            <button
              type="button"
              onClick={() => ctx.onOpenSettings?.('plugin-magic-context')}
              className="inline-flex items-center gap-0.5 text-[11px] dsh-text-ter hover:text-[var(--dsh-text)] pressable transition-colors"
            >
              <span>配置模型</span>
              <CaretRight size={11} />
            </button>
          )}
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden text-[12px]">
          <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="font-medium">Historian 摘要器</div>
              <div className="text-[10.5px] font-mono dsh-text-ter truncate mt-0.5">
                {historianModel || '未指定模型（跟随默认）'}
              </div>
            </div>
            <div className="text-right shrink-0">
              <div className="text-[12px] font-medium tabular">{details?.historian?.runs ?? 0} 次运行</div>
              <div className="text-[10.5px] dsh-text-ter">
                {details?.historian?.inProgress ? '正在压缩' : details?.historian?.failureCount ? `失败 ${details.historian.failureCount}` : '空闲'}
              </div>
            </div>
          </div>
          <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
          <div className="px-3.5 py-2.5 flex items-center justify-between gap-2">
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
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
            <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
              <Stack size={13} className="opacity-75" />
              <span>最近历史分区</span>
            </span>
            <span className="text-[11px] dsh-text-ter tabular">{compartments.length}</span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {compartments.map((c, idx) => (
              <React.Fragment key={c.sequence}>
                {idx > 0 && <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />}
                <div className="px-3.5 py-2 flex items-center justify-between gap-2 text-[11.5px]">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium truncate">
                      <span className="dsh-text-ter mr-1.5 tabular">#{c.sequence}</span>
                      {c.title}
                    </div>
                    <div className="text-[10.5px] dsh-text-ter mt-0.5 tabular">
                      消息 #{c.startMessage}–{c.endMessage}
                      {c.episodeType ? ` · ${c.episodeType}` : ''}
                    </div>
                  </div>
                </div>
              </React.Fragment>
            ))}
          </div>
        </div>
      )}

      {/* Quick /ctx-* commands */}
      <div>
        <div className="px-1.5 pb-1.5 text-[11.5px] font-medium dsh-text-sec inline-flex items-center gap-1.5">
          <Lightning size={13} className="opacity-75" />
          <span>快捷操作</span>
        </div>
        <div className="dsh-glass-card rounded-[14px] p-2.5 flex flex-wrap gap-1.5">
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
              className="dsh-key-btn px-2.5 py-1 text-[11px] font-mono font-medium"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Collapsible raw /ctx-status output */}
      {data?.rawText && (
        <details className="dsh-glass-card rounded-[14px] px-3.5 py-2.5 text-[11px]">
          <summary className="cursor-pointer select-none flex items-center justify-between font-medium dsh-text-sec">
            <span>原始 /ctx-status 输出</span>
            <button
              type="button"
              onClick={(e) => {
                e.preventDefault();
                copyRaw();
              }}
              className="dsh-key-btn inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px]"
            >
              {copied ? <Check size={11} weight="bold" /> : <Copy size={11} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </summary>
          <pre className="mt-2 p-2.5 rounded-xl font-mono text-[10.5px] leading-relaxed overflow-x-auto whitespace-pre-wrap break-words" style={{ background: 'var(--dsh-pill-bg)' }}>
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
