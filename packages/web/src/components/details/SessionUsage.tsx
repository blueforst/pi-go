import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Gauge, Sparkle } from '@phosphor-icons/react';
import { attachmentSummary, type SessionTreeResult } from '@pi-go/protocol';
import { formatCount, formatTokenLimit } from '../../lib/format';
import { useAppFields } from '../../store/useAppFields';
import { isPendingChatId } from '../../store/sessionSelectors';
import type { ChatItem } from '../../store/types';
import { useInspectorRequest } from './useInspectorRequest';

interface UsageProps {
  tab: string;
  hostId: string | null;
  chat: ChatItem | null;
}

export function SessionUsage({ tab, hostId, chat }: UsageProps) {
  const { providers, activeModelKey, sendMessageOrCommand, openSettings } = useAppFields(
    'providers', 'activeModelKey', 'sendMessageOrCommand', 'openSettings'
  );
  const { data: treeData, run } = useInspectorRequest<SessionTreeResult>(hostId);
  const lastCompaction = useRef<number | null>(null);
  const sessionId = chat?.id;
  const compactionCount = chat?.compactionCount ?? 0;
  const running = chat?.status === 'running';
  const [contextLimit, setContextLimit] = useState(40);
  const [usageLimit, setUsageLimit] = useState(40);

  useEffect(() => {
    if (!hostId || !sessionId || isPendingChatId(sessionId)) return;
    if (running && lastCompaction.current === compactionCount) return;
    void run({ method: 'sessions.tree', params: { sessionId } },
      () => { lastCompaction.current = compactionCount; },
      () => { lastCompaction.current = null; });
  }, [hostId, sessionId, running, compactionCount, run]);

  const activeModelMeta = useMemo(() => {
    if (!activeModelKey || !activeModelKey.includes('/')) return null;
    const idx = activeModelKey.indexOf('/');
    const pId = activeModelKey.slice(0, idx);
    const mId = activeModelKey.slice(idx + 1);
    const prov = providers.find((p) => p.id === pId);
    const model = prov?.models.find((m) => m.id === mId);
    return model ? { providerId: pId, modelId: mId, name: model.shortName || model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens } : null;
  }, [activeModelKey, providers]);

  const liveUsageSummary = useMemo(() => {
    const turns = chat?.turns ?? [];
    let liveInput = 0;
    let liveOutput = 0;
    let liveCacheRead = 0;
    let liveCacheWrite = 0;
    let liveTotal = 0;
    let liveCost = 0;
    let liveLatestInput = 0;
    let latestTps: number | undefined;
    let maxTurnTok = 1;
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      if (t.usage) {
        liveInput += t.usage.input;
        liveOutput += t.usage.output;
        liveCacheRead += t.usage.cacheRead ?? 0;
        liveCacheWrite += t.usage.cacheWrite ?? 0;
        liveTotal += t.usage.totalTokens ?? t.usage.input + t.usage.output;
        liveCost += t.usage.cost ?? 0;
        const promptTok = t.usage.input + (t.usage.cacheRead ?? 0) + (t.usage.cacheWrite ?? 0);
        if (promptTok > 0) liveLatestInput = promptTok;
        const sum = t.usage.input + t.usage.output;
        if (sum > maxTurnTok) maxTurnTok = sum;
      }
      if (t.tps !== undefined) {
        latestTps = t.tps;
      }
    }
    return { liveInput, liveOutput, liveCacheRead, liveCacheWrite, liveTotal, liveCost, liveLatestInput, latestTps, maxTurnTok };
  }, [chat?.turns]);

  const liveTurns = chat?.turns ?? [];
  const { liveInput, liveOutput, liveCacheRead, liveCacheWrite, liveTotal, liveCost, liveLatestInput, latestTps, maxTurnTok } = liveUsageSummary;

  const totalInput = Math.max(liveInput, treeData?.usage.totalInput ?? 0);
  const totalOutput = Math.max(liveOutput, treeData?.usage.totalOutput ?? 0);
  const cacheRead = Math.max(liveCacheRead, treeData?.usage.cacheRead ?? 0);
  const totalTokens = Math.max(liveTotal, treeData?.usage.totalTokens ?? 0);
  const totalCost = Math.max(liveCost, treeData?.usage.totalCost ?? 0);
  const latestInput = liveLatestInput || treeData?.usage.latestInput || 0;
  const cacheWrite = Math.max(liveCacheWrite, treeData?.usage.cacheWrite ?? 0);
  const cacheDenom = totalInput + cacheRead + cacheWrite;
  const cacheHitRate = cacheDenom > 0 ? Number(((cacheRead / cacheDenom) * 100).toFixed(1)) : undefined;

  if (tab === 'context') {
    const ctxLimit = activeModelMeta?.contextWindow ?? 128_000;
    const ctxPct = Math.min(100, (latestInput / Math.max(1, ctxLimit)) * 100);
    const remainingCtx = Math.max(0, ctxLimit - latestInput);
    const barColor = ctxPct >= 85 ? 'var(--dsh-err)' : ctxPct >= 65 ? 'var(--dsh-warn)' : 'var(--dsh-ok)';
    const compactionNodes = (treeData?.nodes ?? []).filter((n) => n.type === 'compaction');
    const latestCompaction = compactionNodes[compactionNodes.length - 1];

    const startIdx = Math.max(0, liveTurns.length - contextLimit);
    const visibleContextRows: Array<{
      turn: (typeof liveTurns)[number];
      turnNumber: number;
      inp: number;
      pct: number;
      delta: number | null;
    }> = [];
    for (let i = liveTurns.length - 1; i >= startIdx; i--) {
      const t = liveTurns[i]!;
      const inp = t.usage?.input ?? 0;
      const prevInp = i > 0 ? (liveTurns[i - 1]?.usage?.input ?? 0) : 0;
      const delta = i > 0 && inp > 0 && prevInp > 0 ? inp - prevInp : null;
      visibleContextRows.push({ turn: t, turnNumber: i + 1, inp, pct: Math.min(100, (inp / Math.max(1, ctxLimit)) * 100), delta });
    }
    const remainingContextRows = startIdx;

    return (
      <div className="space-y-3.5">
        {/* Context Window Gauge */}
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5 min-w-0">
              <Gauge size={13} className="shrink-0 opacity-75" />
              <span className="truncate">上下文窗口</span>
            </span>
            {chat && (
              <button
                type="button"
                onClick={() => sendMessageOrCommand('/compact')}
                className="dsh-key-btn px-2 py-0.5 text-[11px] font-medium shrink-0"
                title="触发会话上下文压缩"
              >
                压缩
              </button>
            )}
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden text-xs">
            <div className="px-3.5 pt-3 pb-2.5 space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <span
                  className="text-[20px] font-semibold tabular tracking-tight leading-none"
                  style={{ color: latestInput > 0 ? barColor : 'var(--dsh-text)' }}
                >
                  {ctxPct.toFixed(1)}%
                </span>
                <span className="text-[11px] dsh-text-ter tabular truncate">
                  {formatCount(latestInput)} / {formatTokenLimit(ctxLimit, '128K')} · 剩 {formatCount(remainingCtx)}
                </span>
              </div>

              <div className="h-[5px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                <div
                  className="h-full rounded-full dsh-bar-fill"
                  style={{ width: `${Math.max(latestInput > 0 ? 2 : 0, ctxPct)}%`, background: barColor }}
                />
              </div>
            </div>

            <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

            <div className="flex items-stretch text-center">
              {[
                ['当前占用', formatCount(latestInput)],
                ['窗口上限', formatTokenLimit(ctxLimit, '128K')],
                ['最大输出', activeModelMeta?.maxTokens ? formatTokenLimit(activeModelMeta.maxTokens) : '跟随模型']
              ].map(([label, val], idx) => (
                <React.Fragment key={label}>
                  {idx > 0 && (
                    <span
                      aria-hidden="true"
                      className="w-[0.5px] h-6 self-center shrink-0"
                      style={{ background: 'var(--dsh-hairline)' }}
                    />
                  )}
                  <div className="flex-1 min-w-0 py-2.5 px-2">
                    <div className="text-[14px] font-semibold tabular tracking-tight leading-tight truncate">{val}</div>
                    <div className="text-[10.5px] dsh-text-ter mt-0.5">{label}</div>
                  </div>
                </React.Fragment>
              ))}
            </div>

            {activeModelMeta && (
              <>
                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                <div className="px-3.5 py-2 flex items-center justify-between text-[11px] dsh-text-ter">
                  <span className="truncate">{activeModelMeta.name}</span>
                  <button
                    type="button"
                    onClick={() => openSettings('model-detail', activeModelMeta.providerId, activeModelMeta.modelId)}
                    className="hover:text-[var(--dsh-text)] transition-colors shrink-0"
                  >
                    调整窗口上限
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Compaction & Cache Summary */}
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
            <span className="font-medium dsh-text-sec">压缩与缓存</span>
            <span className="text-[11px] dsh-text-ter tabular">
              {compactionNodes.length > 0 ? `已压缩 ${compactionNodes.length} 次` : '尚未压缩'}
            </span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden text-xs">
            <div className="flex items-stretch text-center">
              <div className="flex-1 min-w-0 px-3 py-2.5">
                <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">
                  {cacheHitRate !== undefined ? `${cacheHitRate}%` : '—'}
                </div>
                <div className="text-[10.5px] dsh-text-ter mt-0.5">缓存命中率</div>
              </div>
              <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
              <div className="flex-1 min-w-0 px-3 py-2.5">
                <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">{formatCount(cacheRead)}</div>
                <div className="text-[10.5px] dsh-text-ter mt-0.5">缓存读取</div>
              </div>
            </div>
            {latestCompaction?.preview && (
              <>
                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                <div className="px-3.5 py-2 text-[11px] dsh-text-sec leading-relaxed line-clamp-3">
                  最近压缩：{latestCompaction.preview}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Per-turn Context Growth */}
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
            <span className="font-medium dsh-text-sec">轮次上下文增长</span>
            <span className="text-[11px] dsh-text-ter tabular">{liveTurns.length} 轮</span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {visibleContextRows.length === 0 ? (
              <div className="px-3.5 py-4 text-center text-xs dsh-text-ter">发起对话后将逐轮展示上下文占用变化</div>
            ) : (
              <div>
                {visibleContextRows.map(({ turn, turnNumber, inp, pct, delta }, idx) => {
                  const rowBarColor = pct >= 85 ? 'var(--dsh-err)' : pct >= 65 ? 'var(--dsh-warn)' : 'var(--dsh-ok)';
                  return (
                    <React.Fragment key={turn.id}>
                      {idx > 0 && <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />}
                      <div className="px-3.5 py-2 space-y-1.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[12px]">
                            <span className="dsh-text-ter mr-1.5 tabular">#{turnNumber}</span>
                            {attachmentSummary(turn.userText) || '消息'}
                          </span>
                          <span className="text-[11px] dsh-text-sec tabular shrink-0 inline-flex items-center gap-1.5">
                            {delta !== null && delta !== 0 && (
                              <span style={{ color: delta > 0 ? 'var(--dsh-text-tertiary)' : 'var(--dsh-ok)' }}>
                                {delta > 0 ? `+${formatCount(delta)}` : `−${formatCount(Math.abs(delta))}`}
                              </span>
                            )}
                            <span>{inp > 0 ? `${formatCount(inp)} (${pct.toFixed(1)}%)` : '—'}</span>
                          </span>
                        </div>
                        {inp > 0 && (
                          <div className="h-[4px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                            <div
                              className="h-full rounded-full dsh-bar-fill"
                              style={{ width: `${Math.max(2, pct)}%`, background: rowBarColor }}
                            />
                          </div>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
                {remainingContextRows > 0 && (
                  <>
                    <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                    <button
                      type="button"
                      onClick={() => setContextLimit((n) => n + 40)}
                      className="w-full py-2 text-[11.5px] font-medium dsh-text-sec hover:bg-[var(--dsh-pill-bg)] transition-colors"
                    >
                      显示更早 {Math.min(40, remainingContextRows)} 轮（剩余 {remainingContextRows} 轮）
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ──────────────────────── 6. TOKEN USAGE ────────────────────────
  const usageStartIdx = Math.max(0, liveTurns.length - usageLimit);
  const visibleUsageRows: Array<{ t: (typeof liveTurns)[number]; turnNumber: number }> = [];
  for (let i = liveTurns.length - 1; i >= usageStartIdx; i--) {
    visibleUsageRows.push({ t: liveTurns[i]!, turnNumber: i + 1 });
  }
  const remainingUsageRows = usageStartIdx;

  return (
    <div className="space-y-3.5">
      {/* Compact KPI Card */}
      <div>
        <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
          <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <Sparkle size={13} className="opacity-75 shrink-0" />
            <span>会话累计用量</span>
          </span>
          {totalCost > 0 && (
            <span className="text-[11px] dsh-text-ter tabular">
              估算 ${totalCost.toFixed(4)}
            </span>
          )}
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3.5 pt-3 pb-2.5 flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[20px] font-semibold tabular tracking-tight leading-none">{formatCount(totalTokens)}</div>
              <div className="text-[10.5px] dsh-text-ter mt-1">累计总 Token</div>
            </div>
            <div className="text-right">
              <div className="text-[14px] font-medium tabular tracking-tight leading-none">
                {latestTps !== undefined ? (
                  <>
                    {latestTps}
                    <span className="text-[10.5px] font-normal dsh-text-ter ml-0.5">tok/s</span>
                  </>
                ) : (
                  '—'
                )}
              </div>
              <div className="text-[10.5px] dsh-text-ter mt-1">生成速度</div>
            </div>
          </div>

          <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

          <div className="flex items-stretch text-center">
            {[
              ['输入', formatCount(totalInput)],
              ['输出', formatCount(totalOutput)],
              ['缓存读取', formatCount(cacheRead)],
              ['缓存写入', formatCount(cacheWrite)],
              ['命中率', cacheHitRate !== undefined ? `${cacheHitRate}%` : '—']
            ].map(([label, val], idx) => (
              <React.Fragment key={label}>
                {idx > 0 && (
                  <span
                    aria-hidden="true"
                    className="w-[0.5px] h-6 self-center shrink-0"
                    style={{ background: 'var(--dsh-hairline)' }}
                  />
                )}
                <div className="flex-1 min-w-0 px-1.5 py-2.5">
                  <div className="text-[13px] font-medium tabular tracking-tight leading-tight truncate">{val}</div>
                  <div className="text-[10.5px] dsh-text-ter mt-0.5">{label}</div>
                </div>
              </React.Fragment>
            ))}
          </div>
        </div>
      </div>

      {/* Per-turn breakdown */}
      <div>
        <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
          <span className="font-medium dsh-text-sec">分轮次明细</span>
          <span className="text-[11px] dsh-text-ter tabular">{liveTurns.length} 轮</span>
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {visibleUsageRows.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs dsh-text-ter">发起对话后将逐轮统计 Token 消耗</div>
          ) : (
            <div>
              {visibleUsageRows.map(({ t, turnNumber }, idx) => {
                const inp = t.usage?.input ?? 0;
                const out = t.usage?.output ?? 0;
                const sum = inp + out;
                const pct = sum > 0 ? Math.max(4, (sum / maxTurnTok) * 100) : 0;
                return (
                  <React.Fragment key={t.id}>
                    {idx > 0 && <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />}
                    <div className="px-3.5 py-2 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px]">
                          <span className="dsh-text-ter mr-1.5 tabular">#{turnNumber}</span>
                          {attachmentSummary(t.userText) || '消息'}
                        </span>
                        <span className="text-[11px] dsh-text-sec tabular shrink-0">
                          {sum > 0 ? `${formatCount(inp)} · ${formatCount(out)}` : t.stats || '—'}
                        </span>
                      </div>
                      {pct > 0 && (
                        <div className="h-[4px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                          <div
                            className="h-full rounded-full dsh-bar-fill"
                            style={{ width: `${pct}%`, background: 'var(--dsh-accent)', opacity: 0.55 }}
                          />
                        </div>
                      )}
                    </div>
                  </React.Fragment>
                );
              })}
              {remainingUsageRows > 0 && (
                <>
                  <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                  <button
                    type="button"
                    onClick={() => setUsageLimit((n) => n + 40)}
                    className="w-full py-2 text-[11.5px] font-medium dsh-text-sec hover:bg-[var(--dsh-pill-bg)] transition-colors"
                  >
                    显示更早 {Math.min(40, remainingUsageRows)} 轮（剩余 {remainingUsageRows} 轮）
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
