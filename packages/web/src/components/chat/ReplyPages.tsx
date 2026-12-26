import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ListFilter } from '../ui/ListFilter';
import { PageNav } from '../ui/PageNav';

interface ReplyPagesProps {
  label: string;
  rows: (string | string[])[];
  limit: number;
  children: (indices: number[]) => ReactNode;
}

export function ReplyPages({ label, rows, limit, children }: ReplyPagesProps) {
  const [query, setQuery] = useState('');
  const [start, setStart] = useState(0);
  const [matchStart, setMatchStart] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const paged = rows.length > limit;
  const needle = paged ? query.trim().toLowerCase() : '';
  const matches = useMemo(() => {
    if (!needle) return null;
    const indices: number[] = [];
    const includes = (value: string) => value.toLowerCase().includes(needle);
    rows.forEach((row, i) => {
      if (typeof row === 'string' ? includes(row) : row.some(includes)) indices.push(i);
    });
    return indices;
  }, [rows, needle]);
  const total = matches?.length ?? rows.length;
  const last = Math.max(0, Math.floor((total - 1) / limit) * limit);
  const offset = Math.min(last, matches ? matchStart : start);
  const visible = matches ? matches.slice(offset, offset + limit)
    : Array.from({ length: Math.min(limit, total - offset) }, (_, i) => offset + i);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [offset, needle]);

  return (
    <div className="my-2 rounded-[11px] overflow-hidden border border-[var(--dsh-hairline)] bg-[var(--dsh-code-bg)]">
      {paged && (
        <div className="flex items-center gap-2 px-2 py-1.5 dsh-hair-b">
          <div className="flex-1 min-w-0">
            <ListFilter label={'筛选' + label} value={query} onChange={q => { setQuery(q); setMatchStart(0); }} />
          </div>
          {matches && <span role="status" className="pr-1 dsh-text-ter tabular text-[11px]">
            {total ? total + ' / ' + rows.length : '没有匹配项'}
          </span>}
        </div>
      )}
      <PageNav label={label} total={total} limit={limit} offset={offset} onChange={matches ? setMatchStart : setStart} />
      <div ref={viewport} className={paged ? 'overflow-auto quiet-scroll max-h-[min(48vh,420px)]' : 'overflow-x-auto'}>
        {children(visible)}
      </div>
    </div>
  );
}
