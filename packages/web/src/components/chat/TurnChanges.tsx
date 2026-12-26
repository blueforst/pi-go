import { memo, useMemo } from 'react';
import { CaretRight, FilePlus, FileText, GitDiff } from '@phosphor-icons/react';
import type { ChangedFileItem } from '../../store/types';
import { PageNav } from '../ui/PageNav';

const PAGE_SIZE = 8;

interface TurnChangesProps {
  files: readonly ChangedFileItem[];
  offset: number;
  onPage: (offset: number) => void;
  onOpenChanges: () => void;
}

export const TurnChanges = memo(function TurnChanges({ files, offset, onPage, onOpenChanges }: TurnChangesProps) {
  const start = offset < files.length ? offset : 0;
  const { totalAdd, totalDel } = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const f of files) {
      add += Number(f.add) || 0;
      del += Math.abs(Number(f.del)) || 0;
    }
    return { totalAdd: add, totalDel: del };
  }, [files]);

  return (
    <div className="dsh-glass-card rounded-[14px] overflow-hidden mt-2">
      <div className="px-3 pt-2.5 pb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-6 h-6 rounded-[8px] flex items-center justify-center shrink-0" style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}>
            <GitDiff size={14} weight="bold" />
          </span>
          <span className="text-[12.5px] font-semibold truncate">改动了 {files.length} 个文件</span>
        </div>
        <span className="text-[11.5px] font-mono tabular shrink-0">
          <span style={{ color: 'var(--dsh-ok)' }}>+{totalAdd}</span>
          {totalDel > 0 && <span style={{ color: 'var(--dsh-err)' }} className="ml-1.5">−{totalDel}</span>}
        </span>
      </div>
      <PageNav label="本轮改动文件" total={files.length} offset={start} limit={PAGE_SIZE} onChange={onPage} />
      <div className="pb-0.5">
        {files.slice(start, start + PAGE_SIZE).map((f) => (
          <button
            key={f.path}
            title={f.path}
            type="button"
            onClick={onOpenChanges}
            className="w-full h-8 px-3 flex items-center justify-between gap-2 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              {f.created ? (
                <FilePlus size={14} style={{ color: 'var(--dsh-ok)' }} className="shrink-0" />
              ) : (
                <FileText size={14} className="dsh-text-ter shrink-0" />
              )}
              <span className="text-[12.5px] font-medium truncate shrink-0 max-w-full">{f.name}</span>
              {f.created && <span className="text-[10.5px] font-medium shrink-0" style={{ color: 'var(--dsh-ok)' }}>新建</span>}
              <span className="text-[11px] font-mono dsh-text-ter truncate">{f.dir}</span>
            </div>
            <span className="text-[11.5px] font-mono tabular shrink-0">
              <span style={{ color: 'var(--dsh-ok)' }}>{f.add}</span>
              {f.del !== '-0' && <span style={{ color: 'var(--dsh-err)' }} className="ml-1.5">{f.del.replace('-', '−')}</span>}
            </span>
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={onOpenChanges}
        className="w-full h-8 px-3 dsh-hair-t flex items-center justify-between text-xs font-medium hover:bg-[var(--dsh-pill-bg)] transition-colors"
        style={{ color: 'var(--dsh-accent)' }}
      >
        <span>查看改动</span>
        <CaretRight size={13} />
      </button>
    </div>
  );
});
