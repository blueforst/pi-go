import { isImeKey } from '../../lib/keyboard';
import { useMemo, useState, type ReactNode } from 'react';
import { CaretLeft, CaretRight } from '@phosphor-icons/react';

interface PageNavProps {
  label: string;
  total: number;
  offset: number;
  limit: number;
  onChange: (offset: number) => void;
}

export function PageNav({ label, total, offset, limit, onChange }: PageNavProps) {
  if (total <= limit) return null;
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.ceil(total / limit);
  function jump(value: string) {
    const next = Number(value);
    if (Number.isInteger(next) && next > 0 && next <= pages && next !== page) onChange((next - 1) * limit);
  }
  return (
    <nav aria-label={label} className="flex gap-2 items-center justify-between px-2 py-1 text-[11px] dsh-text-sec tabular dsh-hair-b">
      <button type="button" aria-label="上一页" title="上一页" disabled={offset <= 0} onClick={() => onChange(offset - limit)}
        className="dsh-key-btn p-1.5 disabled:opacity-40"><CaretLeft size={13} /></button>
      <span>{offset + 1}–{Math.min(total, offset + limit)} / {total}</span>
      <label className="flex gap-1 items-center">
        <input type="text" inputMode="numeric" key={page} aria-label="跳转到页码" defaultValue={page}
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
      <button type="button" aria-label="下一页" title="下一页" disabled={page >= pages} onClick={() => onChange(offset + limit)}
        className="dsh-key-btn p-1.5 disabled:opacity-40"><CaretRight size={13} /></button>
    </nav>
  );
}

const linesPerPage = 180;
export function PagedLines({ content, children }: {
  content: string;
  children: (line: string, index: number) => ReactNode;
}) {
  const lines = useMemo(() => content ? content.split('\n') : [], [content]);
  const [offset, setOffset] = useState(0);
  const start = offset < lines.length ? offset : 0;
  if (!content) return <div className="p-4 text-xs text-center dsh-text-ter">空文件</div>;
  return (
    <>
      <PageNav label="预览行" total={lines.length} offset={start} limit={linesPerPage} onChange={setOffset} />
      <div key={start} className="overflow-auto max-h-[58dvh] quiet-scroll font-mono text-[11.5px] leading-[1.6] py-1.5 select-text"
        style={{ background: 'var(--dsh-code-bg)' }}>
        {lines.slice(start, start + linesPerPage).map((line, i) => children(line, start + i))}
      </div>
    </>
  );
}
