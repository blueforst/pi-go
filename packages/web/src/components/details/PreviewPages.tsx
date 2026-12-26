import { useMemo, useState, type ReactNode } from 'react';
import { WORKSPACE_PREVIEW_LINES as linesPerPage } from '@pi-go/protocol';
import { PageNav } from '../ui/PageNav';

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
