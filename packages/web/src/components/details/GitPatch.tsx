import { useCallback, useEffect, useState } from 'react';
import { Check, Copy } from '@phosphor-icons/react';
import type { WorkspaceGitChange, WorkspaceGitChangesResult, WorkspaceGitOptions } from '@pi-go/protocol';
import { PageNav } from '../ui/PageNav';
import { Segmented } from '../ui/Segmented';
import { useHostRequest } from '../useHostRequest';
import { useCopyFeedback } from '../useCopyFeedback';
import { PagedLines } from './PreviewPages';

function DiffBlock({ diff }: { diff: string }) {
  return (
    <PagedLines content={diff.replace(/\n$/, '') || ' '}>
      {(line, i) => {
        const isAdd = line.startsWith('+') && !line.startsWith('+++');
        const isDel = line.startsWith('-') && !line.startsWith('---');
        const isHunk = line.startsWith('@@');
        const isMeta = line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('---') || line.startsWith('+++');
        return (
          <div
            key={i}
            className="px-2.5 whitespace-pre"
            style={{
              background: isAdd
                ? 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)'
                : isDel
                  ? 'color-mix(in srgb, var(--dsh-err) 12%, transparent)'
                  : isHunk
                    ? 'color-mix(in srgb, var(--dsh-accent) 9%, transparent)'
                    : undefined,
              color: isAdd
                ? 'var(--dsh-ok)'
                : isDel
                  ? 'var(--dsh-err)'
                  : isHunk
                    ? 'var(--dsh-accent)'
                    : isMeta
                      ? 'var(--dsh-text-tertiary)'
                      : 'var(--dsh-text-secondary)'
            }}
          >
            {line || ' '}
          </div>
        );
      }}
    </PagedLines>
  );
}

interface GitPatchProps {
  hostId: string | null; workspaceId: string; file: WorkspaceGitChange;
  query: string; offset: number; snapshotId?: string; showCounts?: boolean;
}

const ranges = [
  { value: 'net', label: '合计' },
  { value: 'staged', label: '已暂存' },
  { value: 'unstaged', label: '未暂存' }
] as const;

export function GitPatch(props: GitPatchProps) {
  const [range, setRange] = useState<typeof ranges[number]['value']>('net');
  const mixed = props.file.staging === 'mixed' && props.file.diffDeferred;
  const patchMode = mixed && range !== 'net' ? range : undefined;
  return (
    <>
      {mixed && (
        <div className="px-2.5 pt-2">
          <Segmented label="差异范围" options={ranges} value={range} onChange={setRange} />
        </div>
      )}
      <PatchPreview key={patchMode ?? 'net'} {...props} patchMode={patchMode} />
    </>
  );
}

function PatchPreview({ hostId, workspaceId, file, query, offset, snapshotId, showCounts, patchMode }:
  GitPatchProps & Pick<WorkspaceGitOptions, 'patchMode'>) {
  const { copiedKey, copyText } = useCopyFeedback();
  const { data, error, run, loading } = useHostRequest<WorkspaceGitChangesResult>(hostId);
  const load = useCallback((patchPage: WorkspaceGitOptions['patchPage'] = 'first') => {
    if (file.diffDeferred) {
      void run({ method: 'workspaces.gitChanges', params: {
        workspaceId, file: file.path, fileStatus: file.status, patchMode, patchPage, offset, snapshotId, query: query || undefined
      } });
    }
  }, [run, workspaceId, file.path, file.status, file.diffDeferred, patchMode, query, offset, snapshotId]);
  useEffect(() => load(), [load]);

  const failure = error && (
    <div role="status" className="px-2.5 py-3 text-xs break-all dsh-text-sec">
      {error} <button className="underline" type="button" onClick={() => load()}>{data ? '重新读取' : '重试'}</button>
    </div>
  );
  if (failure && !data) return failure;
  if (file.diffDeferred && !data) return (
    <div className="px-2.5 py-3 text-xs dsh-text-ter">正在读取文件差异…</div>
  );
  const item = file.diffDeferred ? data?.files.find(f => f.path === file.path && f.status === file.status) : file;
  if (!item?.diff) return (
    <div className="px-2.5 py-3 text-[11.5px] dsh-text-sec">
      {item ? item.diffWarning || '二进制文件或暂无文本差异' : '此文件的状态已变化，请刷新 Git 改动'}
    </div>
  );
  const name = item.originalPath && patchMode !== 'unstaged' ? item.originalPath + ' → ' + item.path : item.path;
  const page = item.diffPage;
  const copyKey = page ? `${page.id}:${page.index}` : item.path;
  const copied = copiedKey === copyKey;
  return (
    <>
      {failure}
      <div className="px-2.5 py-1.5 flex items-center justify-between text-[10.5px] dsh-text-ter dsh-hair-b">
        <span className="font-mono truncate" title={name}>{name}</span>
        {(showCounts || patchMode) && (
          <span className="ml-auto pl-2 shrink-0 tabular" title={item.countsPartial ? '大文件仅统计已读取的部分' : undefined}>
            <span style={{ color: 'var(--dsh-ok)' }}>+{item.added}{item.countsPartial && '*'}</span>{' '}
            <span style={{ color: 'var(--dsh-err)' }}>−{item.deleted}</span>
          </span>
        )}
        <button type="button" onClick={() => copyText(copyKey, item.diff)}
          className="inline-flex items-center gap-1 hover:text-[var(--dsh-text)] shrink-0 ml-2">
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? '已复制' : page ? '复制本页' : item.diffTruncated ? '复制预览' : '复制 Diff'}</span>
        </button>
      </div>
      {item.diffTruncated && <p className="px-2.5 py-1.5 text-[11px] dsh-text-sec">差异较长，仅显示前一部分</p>}
      {page && (
        <PageNav label="差异行" total={page.pages} offset={page.index} limit={1} disabled={loading || !!error}
          rangeLabel={loading ? '正在读取…' : `${page.firstLine}–${page.lastLine} / ${page.totalLines} 行`}
          onChange={index => load({ id: page.id, index })} />
      )}
      <DiffBlock key={copyKey} diff={item.diff} />
    </>
  );
}
