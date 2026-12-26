import { useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { HostUsageReport } from '@pi-go/protocol';
import { Segmented } from '../../ui/Segmented';
import { metricValue, metrics, type Metric } from './format';
import { bucketLabel, elapsedTrend, linePath, plotScale, trendSeries } from './trendData';

interface PlotProps {
  report: HostUsageReport;
  metric: Metric;
}

function Plot({ report, metric }: PlotProps) {
  const [focus, setFocus] = useState<number | null>(null);
  const [filter, setFilter] = useState<{ key: string; pinned: string[] } | null>(null);
  const all = useMemo(() => trendSeries(report, metric, filter?.pinned), [report, metric, filter]);
  const { lines, scale, selection } = useMemo(() => {
    const selected = all.find(line => line.key === filter?.key);
    const visible = selected ? [selected] : all;
    const scale = plotScale(Math.max(...visible.flatMap(line => line.values.map(p => p[metric]))), metric);
    const lines = visible.map(line => ({ ...line, path: linePath(line.values, metric, scale) }));
    return { lines, scale, selection: selected?.key };
  }, [all, filter, metric]);
  const unpriced = metric === 'totalCost' && !lines.some(line => line.values.some(p => p.pricedRequests));
  const last = report.trend.length - 1;
  const index = Math.min(focus ?? last, last);
  const bucket = report.trend[index]!;
  const x = (i: number) => (last ? 100 * i / last : 50) + '%';
  const divisions = last <= 7 ? last : 6;
  const ticks = Array.from({ length: divisions + 1 }, (_, i) => Math.round(last * i / (divisions || 1)));
  const summary = lines.map(line =>
    line.name + ' ' + metricValue(metric, line.values[index]!, true)).join('，');

  function pointer(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width) setFocus(Math.min(last, Math.max(0, Math.round(last * (event.clientX - left) / width))));
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const to = ({ Home: 0, End: last, ArrowLeft: index - 1, ArrowRight: index + 1,
      ArrowUp: index + 1, ArrowDown: index - 1 } as Record<string, number>)[event.key];
    if (event.key === 'Escape' && focus !== null) {
      event.stopPropagation();
      setFocus(null);
    }
    if (to === undefined) return;
    event.preventDefault();
    setFocus(Math.max(0, Math.min(last, to)));
  }

  return (
    <>
      <div className="usage-legend" aria-label="按模型筛选趋势" role="group">
        {all.map(line => (
          <button type="button" key={line.key} title={line.name} aria-pressed={selection === line.key} disabled={all.length === 1}
            className={selection && selection !== line.key ? 'opacity-50' : ''}
            onClick={() => setFilter(selection === line.key ? null : { key: line.key, pinned: all.map(l => l.key) })}>
            <i style={{ background: line.color }} /><span className="truncate">{line.name}</span>
          </button>
        ))}
      </div>
      {unpriced ? (
        <p className="py-14 text-center text-xs dsh-text-sec">{selection ? '所选模型没有记录费用' : '所选时段的调用没有记录费用'}</p>
      ) : (
        <div className="usage-graph">
          <div className="usage-graph-area" tabIndex={0} role="slider" aria-label="查看分时用量"
            aria-valuetext={bucketLabel(bucket, true) + '，' + summary}
            aria-valuemin={0} aria-valuemax={last} aria-valuenow={index} onKeyDown={navigate}
            onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setFocus(index); }}
            onBlur={() => setFocus(null)} onPointerDown={pointer} onPointerMove={pointer}
            onPointerLeave={e => { if (e.pointerType === 'mouse') setFocus(null); }}>
            {[0, 1, 2, 3].map(i => (
              <div key={i} className="usage-axis-y" style={{ bottom: (100 * i / 3) + '%' }} aria-hidden="true" />
            ))}
            <svg viewBox="0 0 800 160" width="100%" height="100%" preserveAspectRatio="none" aria-hidden="true">
              {lines.map(line => (
                <path key={line.key} d={line.path}
                  fill="none" stroke={line.color} strokeWidth={last === 0 ? 6 : 1.8}
                  strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
              ))}
            </svg>
            {ticks.map((i, j) => (
              <span key={i} className="usage-axis-x" aria-hidden="true" style={{ left: x(i) }}
                data-compact={divisions <= 3 || [0, 1, 2, 3].some(k => Math.round(k * divisions / 3) === j)}>
                {bucketLabel(report.trend[i]!)}
              </span>
            ))}
            {focus !== null && (
              <>
                <div className="usage-crosshair" style={{ left: x(index) }} />
                {lines.map(line => {
                  const value = line.values[index]!;
                  if (metric === 'totalCost' && value.requests && !value.pricedRequests) return null;
                  return (
                    <i key={line.key} className="usage-dot"
                      style={{ background: line.color, bottom: (value[metric] / scale * 100) + '%', left: x(index) }} />
                  );
                })}
                <div className="usage-popover tabular" style={index > last / 2 ? { left: 0 } : { right: 0 }}>
                  <div className="flex gap-2 items-center justify-between font-semibold">
                    <span>{bucketLabel(bucket, true)}</span>
                    {lines.length > 1 && <span>{metricValue(metric, bucket, true)}</span>}
                  </div>
                  {lines.map(line => (
                    <div key={line.key} className="flex gap-2 items-center">
                      <i style={{ background: line.color }} />
                      <span className="min-w-0 flex-1 truncate">{line.name}</span>
                      <span>{metricValue(metric, line.values[index]!, true)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function Trend({ report }: { report: HostUsageReport }) {
  const [metric, setMetric] = useState<Metric>('totalTokens');
  const plot = useMemo(() => ({ ...report, trend: elapsedTrend(report) }), [report]);
  const interval = report.range === 1 ? '每小时' : report.trend[0]?.date === report.trend[0]?.endDate ? '每日'
    : report.range === 365 ? '每周' : '分段';
  return (
    <section aria-label="用量趋势" className="usage-card usage-trend">
      <div className="usage-section-head">
        <h3>{interval} {metric === 'totalTokens' ? 'Token' : metric === 'totalCost' ? '费用' : '调用'} 趋势图</h3>
        <Segmented label="趋势指标" options={metrics} value={metric} onChange={setMetric} />
      </div>
      <Plot key={report.range} metric={metric} report={plot} />
    </section>
  );
}
