import { useState } from 'react';
import { ArrowDown, CaretRight } from '@phosphor-icons/react';
import type { HostUsageReport, UsageBreakdown } from '@pi-go/protocol';
import { Segmented } from '../../ui/Segmented';
import { cost, count, metrics, percent, seriesColor, short, type Metric } from './format';

const groups = [{ label: '模型', value: 'models' }, { label: '供应商', value: 'providers' }] as const;

function Row({ row, color, share }: { row: UsageBreakdown; color: string; share: number | null }) {
  const name = row.model ?? row.provider;
  return (
    <details className="usage-row">
      <summary className="usage-columns">
        <span className="flex items-center gap-1.5 min-w-0" title={row.model ? row.provider + '/' + name : name}>
          <CaretRight size={12} className="dsh-text-sec shrink-0" />
          <span className="min-w-0">
            <strong className="block truncate font-medium">{name}</strong>
            {row.model && <span className="block truncate text-[11px] dsh-text-sec">{row.provider}</span>}
          </span>
        </span>
        <span title={count(row.totalTokens)}>{short(row.totalTokens)}<small className="usage-mobile-label"> Token</small></span>
        <span title={cost(row, true)}>
          {cost(row)}{row.pricedRequests > 0 && row.pricedRequests < row.requests && '*'}
        </span>
        <span>{short(row.requests)}<small className="usage-mobile-label"> 次调用</small></span>
        <span className="usage-share">
          <span className="usage-track"><i style={{ background: color, width: (share ?? 0) * 100 + '%' }} /></span>
          <span>{share === null ? '—' : percent(share, 1)}</span>
        </span>
      </summary>
      <div className="usage-row-detail">
        <div className="font-medium break-all">{row.model ? row.provider + ' / ' + row.model : name}</div>
        <dl>
          {[
            ['Token 总量', count(row.totalTokens)], ['预估费用', cost(row, true)],
            ['输入', count(row.input)], ['输出', count(row.output)],
            ['缓存读取', count(row.cacheRead)], ['缓存写入', count(row.cacheWrite)],
            ['调用次数', count(row.requests)], ['未计价', count(row.requests - row.pricedRequests)]
          ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </div>
    </details>
  );
}

export function Breakdown({ report }: { report: HostUsageReport }) {
  const [group, setGroup] = useState<'models' | 'providers'>('models');
  const [sort, setSort] = useState<Metric>('totalTokens');
  const [showAll, setShowAll] = useState(false);
  const rows = report[group].map((row, index) => ({ row, color: seriesColor(index) }))
    .sort((a, b) => b.row[sort] - a.row[sort]);
  const total = report.totals[sort];
  return (
    <section aria-label="用量明细" className="usage-card dsh-glass-card tabular">
      <div className="usage-section-head">
        <h3>用量明细</h3>
        <Segmented label="明细分组" options={groups} value={group} onChange={v => { setGroup(v); setShowAll(false); }} />
      </div>
      <div className="usage-columns usage-column-head">
        <span>{group === 'models' ? '模型' : '供应商'}</span>
        {metrics.map(({ value, label }) => (
          <button type="button" key={value} className="inline-flex gap-0.5 items-center justify-end"
            aria-label={'按' + label + '排序'} aria-pressed={sort === value} onClick={() => setSort(value)}>
            {label}{sort === value && <ArrowDown size={11} />}
          </button>
        ))}
        <span>{metrics.find(m => m.value === sort)!.label} 占比</span>
      </div>
      {(showAll ? rows : rows.slice(0, 8)).map(({ row, color }) => (
        <Row key={JSON.stringify([group, row.model, row.provider, row.other])} row={row}
          color={color} share={total && (sort !== 'totalCost' || row.pricedRequests) ? row[sort] / total : null} />
      ))}
      {rows.length > 8 && (
        <button type="button" className="w-full text-xs text-[var(--dsh-accent)] pt-3" onClick={() => setShowAll(v => !v)}>
          {showAll ? '收起' : '查看全部 ' + count(rows.length) + ' 项'}
        </button>
      )}
      {rows.some(({ row }) => row.pricedRequests > 0 && row.pricedRequests < row.requests) &&
        <p className="text-[11px] dsh-text-sec mt-2">* 仅包含已计价调用的费用。</p>}
    </section>
  );
}
