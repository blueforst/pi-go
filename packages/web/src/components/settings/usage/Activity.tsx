import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { HostUsageReport } from '@pi-go/protocol';
import { Segmented } from '../../ui/Segmented';
import { buildActivity, type CalendarMode } from './calendar';
import { dayLabel, summarizeActivity } from './format';

const modes = [
  { value: 'daily', label: '每日' }, { value: 'weekly', label: '每周' }, { value: 'cumulative', label: '累计' }
] as const;

export function Activity({ report }: { report: HostUsageReport }) {
  const [mode, setMode] = useState<CalendarMode>('daily');
  const { points, columns, months, padding, max } = useMemo(() =>
    buildActivity(report.endDate, report.calendar, mode), [report.endDate, report.calendar, mode]);
  const daily = mode === 'daily';
  const [focus, setFocus] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const last = points.length - 1;
  const selected = hover ?? focus ?? last;
  const point = points[selected] ?? points[last]!;
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [mode, report.endDate]);

  function navigate(e: KeyboardEvent<HTMLButtonElement>, i: number) {
    const dx = daily ? 7 : 1;
    const index = ({ ArrowLeft: i - dx, ArrowRight: i + dx, ArrowDown: i + 1, ArrowUp: i - 1,
      Home: 0, End: last } as Record<string, number>)[e.key];
    if (index === undefined) return;
    e.preventDefault();
    setHover(null);
    scroller.current?.querySelectorAll('button')[Math.max(0, Math.min(index, last))]?.focus();
  }

  return (
    <section className="dsh-glass-card usage-card" aria-label="年度 Token 活动">
      <div className="usage-section-head">
        <h3>Token 活动<span>近一年</span></h3>
        <Segmented label="活动视图" options={modes} value={mode} onChange={v => {
          setFocus(null); setHover(null); setMode(v);
        }} />
      </div>
      <div className="usage-streak dsh-text-sec">
        <span>当前连续 <strong>{report.currentStreak}</strong> 天</span>
        <span>最长连续 <strong>{report.longestStreak}</strong> 天</span>
        <span>活跃 <strong>{report.calendar.length}</strong> 天</span>
      </div>
      <div className="usage-calendar-scroll quiet-scroll" ref={scroller}>
        <div className="usage-calendar">
          <div className="usage-months" aria-hidden="true">
            {months.map(m => <span key={m.column} style={{ left: (100 * m.column / columns) + '%' }}>{m.label}</span>)}
          </div>
          <div className={daily ? 'usage-days' : 'usage-weeks'}
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
            onPointerLeave={() => setHover(null)} role="group" aria-label="使用箭头键查看日期与用量">
            {points.map((p, i) => {
              const ratio = p.totalTokens / max;
              const level = p.totalTokens ? Math.max(1, Math.ceil(Math.sqrt(ratio) * 5)) : 0;
              const text = (daily ? p.date : p.date + ' 至 ' + p.endDate) + ' · ' + summarizeActivity(p);
              return (
                <button type="button" key={p.endDate} aria-label={text} aria-pressed={focus === i} tabIndex={i === (focus ?? last) ? 0 : -1}
                  data-level={daily ? level : undefined} data-selected={selected === i} style={daily ? {
                    gridColumn: Math.floor((i + padding) / 7) + 1, gridRow: (i + padding) % 7 + 1
                  } : undefined}
                  onPointerEnter={e => { if (e.pointerType === 'mouse') setHover(i); }}
                  onKeyDown={e => navigate(e, i)} onClick={() => setFocus(i)} onFocus={() => setFocus(i)}>
                  {!daily && <span style={{ height: Math.max(1, ratio * 100) + '%' }} />}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="usage-activity-footer">
        <div aria-live="polite" className="tabular">
          <strong>{daily ? point.date : dayLabel(point.date) + ' – ' + dayLabel(point.endDate)}</strong>
          <span>{summarizeActivity(point)}</span>
        </div>
        <span className="usage-scroll-note">左右滑动查看全年</span>
        {daily && (
          <div className="inline-flex items-center gap-[3px] text-[10.5px]" aria-hidden="true">
            少{[0, 1, 2, 3, 4, 5].map(i => <i key={i} data-level={i} />)}多
          </div>
        )}
      </div>
    </section>
  );
}
