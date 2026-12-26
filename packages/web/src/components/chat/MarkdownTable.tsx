import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { PageNav } from '../ui/PageNav';

type RenderInline = (value: string) => ReactNode;

const BodyRow = memo(function BodyRow({ cells, index, inline }: {
  cells: string[]; index: number; inline: RenderInline;
}) {
  return (
    <tr aria-rowindex={index + 2} className="not-first:border-t border-[var(--dsh-hairline)]">
      {cells.map((text, i) => (
        <td key={i} className={`px-2.5 py-1.5 dsh-text-sec align-top ${text.length <= 16 ? 'whitespace-nowrap' : 'min-w-[8em]'}`}>
          {inline(text)}
        </td>
      ))}
    </tr>
  );
}, (prev, next) =>
  prev.index === next.index && prev.inline === next.inline &&
  (prev.cells === next.cells || (prev.cells.length === next.cells.length &&
    prev.cells.every((cell, i) => cell === next.cells[i])))
);

export function MarkdownTable({ headers, rows, inline }: {
  headers: string[]; rows: string[][]; inline: RenderInline;
}) {
  const limit = Math.max(1, Math.min(24, Math.floor(240 / Math.max(1, headers.length))));
  const [start, setStart] = useState(0);
  const last = Math.max(0, Math.floor((rows.length - 1) / limit) * limit);
  const offset = Math.min(last, start);
  const viewport = useRef<HTMLDivElement>(null);
  const paged = rows.length > limit;
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [offset]);

  return (
    <div className="my-2 rounded-[11px] overflow-hidden border border-[var(--dsh-hairline)] bg-[var(--dsh-code-bg)]">
      <PageNav label="回答表格" total={rows.length} limit={limit} offset={offset} onChange={setStart} />
      <div ref={viewport} className={paged ? 'overflow-auto quiet-scroll max-h-[min(48vh,420px)]' : 'overflow-x-auto'}>
        <table aria-rowcount={rows.length + 1} className="w-full text-left border-collapse text-[12.5px]">
          <thead className={paged ? 'sticky top-0 bg-[var(--dsh-bg-top)] dsh-hair-b' : 'bg-[var(--dsh-code-head)] dsh-hair-b'}>
            <tr aria-rowindex={1}>
              {headers.map((text, i) => (
                <th key={i} scope="col" className="px-2.5 py-1.5 font-semibold whitespace-nowrap">{inline(text)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(offset, offset + limit).map((cells, i) =>
              <BodyRow key={offset + i} cells={cells} index={offset + i} inline={inline} />
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
