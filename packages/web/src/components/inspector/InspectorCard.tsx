import { CaretRight, type Icon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';
import { formatCount, formatTokenLimit } from '../../lib/format';

export function InspectorCard({ icon: Icon, title, actions, children }: {
  icon: Icon;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="inspector-card" aria-label={title}>
      <h3 className="inspector-heading">
        <span className="inline-flex items-center gap-2 min-w-0">
          <Icon size={17} className="shrink-0 text-[var(--dsh-accent)]" aria-hidden />
          <span className="truncate" title={title}>{title}</span>
        </span>
        {actions && <span className="inspector-actions">{actions}</span>}
      </h3>
      {children}
    </section>
  );
}

export function CardLink({ label = '详情', title, onClick }: {
  label?: string;
  title: string;
  onClick: () => void;
}) {
  return (
    <button type="button" title={title} aria-label={title} onClick={onClick} className="dsh-key-btn">
      <span>{label}</span><CaretRight size={12} />
    </button>
  );
}

interface Metric {
  label: string;
  value: number | string;
  hint?: string;
  onClick?: () => void;
}

export function Metrics({ items, prominent = false }: { items: Metric[]; prominent?: boolean }) {
  return (
    <div className="inspector-metrics" data-prominent={prominent} data-columns={items.length}>
      {items.map(({ label, value, hint, onClick }) => {
        const contents = (
          <>
            <span className="block truncate tabular font-semibold">{value}</span>
            <span className="block text-[11.5px] dsh-text-sec mt-0.5">{label}</span>
          </>
        );
        return onClick ? (
          <button type="button" key={label} title={hint} className="dsh-row" onClick={onClick}>{contents}</button>
        ) : <div key={label} title={hint || String(value)}>{contents}</div>;
      })}
    </div>
  );
}

export const fallbackContextWindow = 128_000;

export function contextColor(pct: number) {
  return pct >= 85 ? 'var(--dsh-err)' : pct >= 65 ? 'var(--dsh-warn)' : 'var(--dsh-accent)';
}

export function ContextMeter({ used, limit, detail = false }: { used: number; limit?: number; detail?: boolean }) {
  const total = limit || fallbackContextWindow;
  const pct = Math.min(100, 100 * used / total);
  const color = contextColor(pct);
  const description = `${formatCount(used)} / ${limit ? '' : '约 '}${formatTokenLimit(total)}`;
  return (
    <div className="inspector-meter">
      <div className="flex items-baseline justify-between gap-2 tabular">
        <span className="text-[21px] leading-6 font-semibold tracking-tight" style={{ color }}>{pct.toFixed(1)}%</span>
        <span className="dsh-text-sec text-xs text-right" title={limit ? `${used} / ${limit} Token` : '模型未提供窗口上限，按 128K 估算'}>
          {description}{detail && ` · 剩余 ${formatCount(Math.max(0, total - used))}`}
        </span>
      </div>
      <div className="inspector-track" role="meter" aria-label="上下文占用" aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={Number(pct.toFixed(1))} aria-valuetext={description}>
        <div className="h-full rounded-full dsh-bar-fill" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  );
}
