import { useState } from 'react';
import { CaretDown } from '@phosphor-icons/react';
import type { HostUsageReport } from '@pi-go/protocol';
import { colors, cost, count, percent, short } from './format';

export function Summary({ report }: { report: HostUsageReport }) {
  const { totals: u, turns, sessions, activeDays, peakDay } = report;
  const [precise, setPrecise] = useState(false);
  const format = precise ? count : short;
  const unpriced = u.requests - u.pricedRequests;
  const breakdown = [
    { label: '输入', n: u.input }, { label: '输出', n: u.output },
    { label: '缓存读取', n: u.cacheRead }, { label: '缓存写入', n: u.cacheWrite }
  ];
  const parts = breakdown.reduce((n, c) => n + c.n, 0);
  const tiles = [
    { label: '预估费用', value: cost(u, precise), caption: unpriced ? count(unpriced) + ' 次未计价' : '美元 · USD' },
    { label: 'Token 总量', value: format(u.totalTokens), caption: '日峰值 ' + format(peakDay?.totalTokens ?? 0) },
    { label: '模型调用', value: format(u.requests), caption: format(turns) + ' 轮 · ' + format(sessions) + ' 会话' },
    { label: '缓存命中率', value: percent(u.cacheRead, u.input + u.cacheRead + u.cacheWrite), caption: '活跃 ' + activeDays + ' 天' }
  ];
  return (
    <section className="dsh-glass-card usage-card" aria-label="用量汇总">
      <div className="usage-section-head">
        <span className="tabular text-xs dsh-text-sec" title={report.timeZone}>
          {report.startDate === report.endDate ? report.startDate : report.startDate + ' – ' + report.endDate}
        </span>
        <button type="button" onClick={() => setPrecise(v => !v)} aria-pressed={precise}
          className="inline-flex items-center gap-1 text-xs text-[var(--dsh-accent)] shrink-0">
          {precise ? '简化数值' : '精确数值'} <CaretDown size={11} className={precise ? 'rotate-180' : ''} />
        </button>
      </div>
      <dl className={'usage-totals tabular' + (precise ? ' exact' : '')}>
        {tiles.map(({ label, value, caption }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
            <dd>{caption}</dd>
          </div>
        ))}
      </dl>
      {parts > 0 && (
        <>
          <div className="flex w-full h-[7px] rounded-full overflow-hidden gap-px mt-4" aria-hidden="true">
            {breakdown.map(({ label, n }, index) => n > 0 && (
              <span key={label} style={{ flexGrow: n, background: colors[index] }} />
            ))}
          </div>
          <dl className="usage-parts">
            {breakdown.map(({ label, n }, index) => (
              <div key={label} title={count(n) + ' Token · ' + percent(n, parts)}>
                <dt><i style={{ background: colors[index] }} />{label}</dt>
                <dd className="tabular">{format(n)}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {(unpriced > 0 || (u.requests > 0 && u.totalCost === 0)) && (
        <p className="text-[11.5px] dsh-text-sec mt-3">
          {unpriced ? '未计价调用仅计入用量。' : ''}{u.totalCost === 0 && u.pricedRequests > 0 ? 'Pi 记录费用为零，可能是免费模型或未配置单价。' : ''}
        </p>
      )}
    </section>
  );
}
