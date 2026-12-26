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
  const selected = hover ?? focus;
  const point = selected === null ? undefined : points[selected];
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
    // A cut-off month can be read as a different month (e.g. 12 月 → 2 月).
    const labels = new IntersectionObserver(entries => {
      for (const { target, intersectionRatio } of entries) {
        (target as HTMLElement).style.visibility = intersectionRatio > 0.98 ? 'visible' : 'hidden';
      }
    }, { root: el, threshold: [0, 0.98, 1] });
    el.querySelectorAll('.usage-months span').forEach(node => labels.observe(node));
    return () => labels.disconnect();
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
    <section className="usage-card usage-activity" aria-label="年度 Token 活动">
      <div className="usage-section-head">
        <h3>Token 活动</h3>
        <Segmented label="活动视图" options={modes} value={mode} onChange={v => {
          setFocus(null); setHover(null); setMode(v);
        }} />
      </div>
      <div className="usage-calendar-scroll quiet-scroll" ref={scroller}>
        <div className="usage-calendar">
          <div className={daily ? 'usage-days' : 'usage-weeks'}
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
            onPointerLeave={() => setHover(null)} role="group" aria-label="使用箭头键查看日期与用量">
            {daily && Array.from({ length: columns * 7 - points.length }, (_, i) => (
              <span key={i} aria-hidden="true" data-level="0" />
            ))}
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
                  onKeyDown={e => navigate(e, i)} onClick={() => setFocus(i)} onFocus={() => setFocus(i)} onBlur={() => setFocus(null)}>
                  {!daily && <span style={{ height: Math.max(1, ratio * 100) + '%' }} />}
                </button>
              );
            })}
          </div>
          <div className="usage-months" aria-hidden="true">
            {months.map(m => <span key={m.column} style={{ left: `min(${100 * m.column / columns}%, 100% - 2.2em)` }}>{m.label}</span>)}
          </div>
        </div>
      </div>
      {point && (
        <div className="usage-activity-popover tabular" aria-live="polite">
          <strong>{daily ? point.date : dayLabel(point.date) + ' – ' + dayLabel(point.endDate)}</strong>
          <span>{summarizeActivity(point)}</span>
        </div>
      )}
    </section>
  );
}
