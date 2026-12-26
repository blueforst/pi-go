import { isImeKey } from '../../lib/keyboard';
import { CaretLeft, CaretRight } from '@phosphor-icons/react';

interface PageNavProps {
  label: string;
  disabled?: boolean;
  total: number;
  offset: number;
  limit: number;
  rangeLabel?: string;
  onChange: (offset: number) => void;
}

export function PageNav({ label, total, offset, limit, rangeLabel, onChange, disabled }: PageNavProps) {
  if (total <= limit) return null;
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.ceil(total / limit);
  function jump(value: string) {
    const next = Number(value);
    if (Number.isInteger(next) && next > 0 && next <= pages && next !== page) onChange((next - 1) * limit);
  }
  return (
    <nav aria-label={label} className="flex gap-2 items-center justify-between px-2 py-1 text-[11px] dsh-text-sec tabular dsh-hair-b">
      <button type="button" aria-label="上一页" title="上一页" disabled={disabled || offset <= 0} onClick={() => onChange(offset - limit)}
        className="dsh-key-btn p-1.5 disabled:opacity-40"><CaretLeft size={13} /></button>
      <span>{rangeLabel ?? `${offset + 1}–${Math.min(total, offset + limit)} / ${total}`}</span>
      <label className="flex gap-1 items-center">
        <input type="text" disabled={disabled} inputMode="numeric" key={page} aria-label="跳转到页码" defaultValue={page}
          className="w-10 text-center rounded-md py-0.5 font-mono bg-[var(--dsh-pill-bg)]"
          onFocus={e => e.currentTarget.select()}
          onKeyDown={e => {
            if (e.key === 'Enter' && !isImeKey(e.nativeEvent)) {
              jump(e.currentTarget.value);
              e.currentTarget.blur();
            }
          }}
          onBlur={e => { e.currentTarget.value = String(page); }} />
        / {pages} 页
      </label>
      <button type="button" aria-label="下一页" title="下一页" disabled={disabled || page >= pages} onClick={() => onChange(offset + limit)}
        className="dsh-key-btn p-1.5 disabled:opacity-40"><CaretRight size={13} /></button>
    </nav>
  );
}
