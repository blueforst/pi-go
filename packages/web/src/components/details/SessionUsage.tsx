import { useEffect, useMemo, useRef, useState } from 'react';
import { CaretRight, ChartBar, Database, Gauge, Sparkle, TrendUp } from '@phosphor-icons/react';
import { attachmentSummary, type SessionTreeResult } from '@pi-go/protocol';
import { formatCount, formatTokenLimit } from '../../lib/format';
import { cacheRate, promptTokens, summarizeTurns, turnTokens, usageDescription } from '../../store/turnUsage';
import { useAppFields } from '../../store/useAppFields';
import { isPendingChatId, turnLabel } from '../../store/sessionSelectors';
import type { ChatItem } from '../../store/types';
import type { OverviewWidgetContext } from '../../lib/plugins';
import { contextColor, ContextMeter, fallbackContextWindow, InspectorCard, Metrics } from '../inspector/InspectorCard';
import { useHostRequest } from '../useHostRequest';

interface UsageProps {
  tab: string;
  model: OverviewWidgetContext['activeModel'];
  hostId: string | null;
  chat: ChatItem | null;
}

export function SessionUsage({ tab, hostId, chat, model }: UsageProps) {
  const { sendMessageOrCommand, openSettings } = useAppFields(
    'sendMessageOrCommand', 'openSettings'
  );
  const { data: treeData, error, run } = useHostRequest<SessionTreeResult>(hostId);
  const lastCompaction = useRef<number | null>(null);
  const sessionId = chat?.id;
  const totalTurns = chat?.totalTurns;
  const compactionCount = chat?.compactionCount ?? 0;
  const running = chat?.status === 'running';

  useEffect(() => {
    if (!hostId || !sessionId || isPendingChatId(sessionId)) return;
    if (running && lastCompaction.current === compactionCount) return;
    void run({ method: 'sessions.tree', params: { sessionId, summaryOnly: true } },
      () => { lastCompaction.current = compactionCount; },
      () => { lastCompaction.current = null; });
  }, [hostId, sessionId, running, totalTurns, compactionCount, run]);

  const live = useMemo(() => summarizeTurns(chat?.turns ?? []), [chat?.turns]);
  const { latestTps, maxTurnTok } = live;
  const totalInput = Math.max(live.totalInput, treeData?.usage.totalInput ?? 0);
  const totalOutput = Math.max(live.totalOutput, treeData?.usage.totalOutput ?? 0);
  const cacheRead = Math.max(live.cacheRead, treeData?.usage.cacheRead ?? 0);
  const totalTokens = Math.max(live.totalTokens, treeData?.usage.totalTokens ?? 0);
  const totalCost = Math.max(live.totalCost, treeData?.usage.totalCost ?? 0);
  const latestInput = (!chat?.hasNewerTurns && live.latestInput) || treeData?.usage.latestInput || 0;
  const cacheWrite = Math.max(live.cacheWrite, treeData?.usage.cacheWrite ?? 0);
  const cacheHitRate = cacheRate(totalInput, cacheRead, cacheWrite);

  const context = tab === 'context';
  const compactions = treeData?.nodes.filter(node => node.type === 'compaction') ?? [];
  const latest = compactions.at(-1);
  const compacted = Math.max(compactionCount, treeData?.totalCompactions ?? compactions.length);
  const rate = cacheHitRate === undefined ? '—' : cacheHitRate + '%';
  const meterLimit = model?.contextWindow || fallbackContextWindow;

  return (
    <div className="space-y-3">
      {context ? (
        <InspectorCard icon={Gauge} title="上下文窗口" actions={chat && (
          <button type="button" className="dsh-key-btn" title="触发会话上下文压缩"
            onClick={() => sendMessageOrCommand('/compact')}>压缩</button>
        )}>
          <ContextMeter used={latestInput} limit={model?.contextWindow} detail />
          {model && (
            <button type="button" className="inspector-row dsh-row mb-2" title="调整窗口上限" aria-label={model.name + '，调整窗口上限'}
              onClick={() => openSettings('model-detail', model.providerId, model.modelId)}>
              <span className="truncate" title={model.name}>{model.name}</span>
              <span className="inline-flex items-center gap-1 text-xs dsh-text-sec shrink-0">
                最大输出 {model.maxTokens ? formatTokenLimit(model.maxTokens) : '跟随模型'}
                <CaretRight size={12} />
              </span>
            </button>
          )}
        </InspectorCard>
      ) : (
        <InspectorCard icon={Sparkle} title="会话累计用量" actions={totalCost > 0 && (
          <span className="tabular" title={'估算费用 $' + totalCost}>估算 ${totalCost.toFixed(4)}</span>
        )}>
          <Metrics prominent items={[
            { label: '累计 Token', value: formatCount(totalTokens), hint: totalTokens + ' Token' },
            { label: '生成速度 (tok/s)', value: latestTps ?? '—' }
          ]} />
          <div className="dsh-hair-t pt-2">
            <Metrics items={[
              { label: '输入', value: formatCount(totalInput), hint: totalInput + ' Token' },
              { label: '输出', value: formatCount(totalOutput), hint: totalOutput + ' Token' }
            ]} />
          </div>
        </InspectorCard>
      )}

      <InspectorCard icon={Database} title={context ? '压缩与缓存' : '缓存用量'} actions={context && (
        <span>{compacted ? '已压缩 ' + compacted + ' 次' : '尚未压缩'}</span>
      )}>
        <Metrics items={[
          { label: '命中率', value: rate },
          { label: '缓存读取', value: formatCount(cacheRead), hint: cacheRead + ' Token' },
          { label: '缓存写入', value: formatCount(cacheWrite), hint: cacheWrite + ' Token' }
        ]} />
        {context && latest?.preview && (
          <p className="dsh-hair-t dsh-text-sec text-xs py-2.5 leading-relaxed">
            <span className="line-clamp-3" title={latest.preview}>最近压缩 · {latest.preview}</span>
          </p>
        )}
      </InspectorCard>
      {error && <p role="status" className="text-xs dsh-text-sec px-1.5">无法获取完整会话统计，当前仅显示已加载的用量</p>}
      <TurnBreakdown chat={chat} context={context} limit={context ? meterLimit : maxTurnTok} />
    </div>
  );
}

const PAGE_SIZE = 40;

function TurnBreakdown({ chat, context, limit }: {
  chat: ChatItem | null; context: boolean; limit: number;
}) {
  const [count, setCount] = useState(PAGE_SIZE);
  const turns = chat?.turns ?? [];
  const remaining = Math.max(0, turns.length - count);
  const partial = chat?.hasNewerTurns || chat?.hasOlderTurns;
  return (
    <InspectorCard title={context ? '轮次上下文增长' : '分轮次明细'} icon={context ? TrendUp : ChartBar}
      actions={<span className="tabular">{partial ? '已加载 ' : ''}{turns.length} 轮</span>}>
      {!turns.length && <p className="inspector-empty">发起对话后可查看每轮用量</p>}
      {turns.slice(-count).reverse().map((turn, index) => {
        const i = turns.length - index - 1;
        const amount = context ? promptTokens(turn.usage) : turnTokens(turn.usage);
        const previous = context ? promptTokens(turns[i - 1]?.usage) : 0;
        const delta = amount && previous ? amount - previous : 0;
        const pct = Math.min(100, amount * 100 / limit);
        const text = attachmentSummary(turn.userText) || '消息';
        return (
          <div key={turn.id} className="inspector-turn">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="truncate" title={text}>
                <span className="dsh-text-sec tabular mr-1.5">{turnLabel(chat, i)}</span>{text}
              </span>
              <span className="tabular dsh-text-sec shrink-0 text-[11.5px]" title={turn.usage && usageDescription(turn.usage)}>
                {amount ? formatCount(amount) + (context ? ' · ' + pct.toFixed(1) + '%' : ' Token') : '—'}
              </span>
            </div>
            {amount > 0 && (
              <div className="flex items-center gap-2 mt-2">
                <div className="inspector-track flex-1">
                  <div className="h-full rounded-full dsh-bar-fill" style={{
                    width: pct + '%', minWidth: 1, background: context ? contextColor(pct) : 'var(--dsh-accent)'
                  }} />
                </div>
                {delta !== 0 && (
                  <span className="text-[11px] tabular leading-none dsh-text-sec" title="相对上一轮的变化">
                    {delta > 0 ? '+' : '−'}{formatCount(Math.abs(delta))}
                  </span>
                )}
              </div>
            )}
          </div>
        );
      })}
      {remaining > 0 && (
        <button type="button" onClick={() => setCount(n => n + PAGE_SIZE)}
          className="w-full py-2 mb-2 text-xs rounded-lg dsh-key-btn text-[var(--dsh-accent)]">
          显示更早 {Math.min(PAGE_SIZE, remaining)} 轮（剩余 {remaining} 轮）
        </button>
      )}
    </InspectorCard>
  );
}
