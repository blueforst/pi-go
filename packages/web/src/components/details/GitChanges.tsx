import { memo, useLayoutEffect, useRef, useState } from 'react';
import { CaretRight, GitBranch, GitDiff } from '@phosphor-icons/react';
import { WORKSPACE_GIT_PAGE_SIZE, type WorkspaceGitChange } from '@pi-go/protocol';
import { WorkspaceToolbar } from './WorkspaceToolbar';
import { GitPatch } from './GitPatch';
import { ListFilter } from '../ui/ListFilter';
import { PageNav } from '../ui/PageNav';
import { fileKey, useGitListing } from './useGitListing';
import { splitFilePath, type WorkspaceViewProps } from './workspace';

// Without an index each search needs another git status. Keep the draft
// separate so typing doesn't hide the existing page or start a scan.
function UncachedFilter({ value, busy, apply }: {
  value: string; busy: boolean; apply: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const changed = draft.trim() !== value.trim();
  return (
    <form onSubmit={event => {
      event.preventDefault();
      if (changed && !busy) apply(draft.trim());
    }}>
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <ListFilter label="筛选改动路径" value={draft} maxLength={512} onChange={setDraft} />
        </div>
        <button type="submit" aria-label="应用路径筛选" disabled={busy || !changed}
          className="dsh-key-btn shrink-0 h-8 px-3 text-xs disabled:opacity-50">
          {draft.trim() || !value ? '筛选' : '清除'}
        </button>
      </div>
      <p className="mt-1 px-2 text-[11px] dsh-text-ter">改动较多，按回车或点击按钮后重新扫描。</p>
    </form>
  );
}

export const GitChanges = memo(function GitChanges({ hostId, workspace, running, turns }: WorkspaceViewProps & { running: boolean; turns: number }) {
  const header = useRef<HTMLDivElement>(null);
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);
  const {
    data: gitData, loading: gitLoading, error, counting, revision, expanded, setExpanded,
    filter, applied, goToPage, search, refresh, count
  } = useGitListing(hostId, workspaceId, running, turns);
  const gitError = counting ? null : error;
  const filtering = applied !== filter.trim();
  const files: WorkspaceGitChange[] = gitError || filtering ? [] : gitData?.files ?? [];
  const offset = gitData?.offset ?? 0;
  useLayoutEffect(() => {
    header.current?.scrollIntoView({ block: 'nearest' });
  }, [offset]);
  const total = gitData?.totalFiles ?? files.length;
  const matched = gitData?.matchedFiles ?? total;
  const paged = matched > files.length;
  // Older Hosts don't support query and omit matchedFiles.
  const canFilter = filter || (gitData?.matchedFiles !== undefined && total > WORKSPACE_GIT_PAGE_SIZE);
  const partial = files.some(file => file.countsPartial);
  const totalAdded = files.reduce((acc, f) => acc + f.added, 0);
  const totalDeleted = files.reduce((acc, f) => acc + f.deleted, 0);

  const statusBadge = (st: WorkspaceGitChange['status']) => {
    if (st === 'A' || st === '?') return { label: st === '?' ? '新' : '增', color: 'var(--dsh-ok)' };
    if (st === 'U') return { label: '冲', color: 'var(--dsh-err)' };
    if (st === 'D') return { label: '删', color: 'var(--dsh-err)' };
    if (st === 'R') return { label: '移', color: 'var(--dsh-accent)' };
    return { label: '改', color: 'var(--dsh-warn)' };
  };

  return (
    <div className="space-y-2.5">
      <div ref={header} className="scroll-mt-2">
        <WorkspaceToolbar icon={GitDiff} label="刷新 Git 改动" onRefresh={refresh}
          disabled={!isConnected} loading={gitLoading}
          actions={files.length > 0 && <span className="tabular">{applied ? matched + ' / ' : ''}{total} 文件</span>}>
          <span className="truncate">工作区改动</span>
        </WorkspaceToolbar>
        {!gitError && (gitData?.branch || files.length > 0) && (
          <div className="px-1.5 text-xs dsh-text-sec flex items-center justify-between gap-2 min-h-7">
            <span className="min-w-0 flex gap-1.5 items-center" title={gitData?.branch}>
              {gitData?.branch && <GitBranch size={14} className="shrink-0" />}
              <span className="truncate font-mono">{gitData?.branch}</span>
            </span>
            {files.length > 0 && (gitData?.countsDeferred ? (
              <button type="button" className="dsh-key-btn px-2 py-1 -mr-2 text-xs text-[var(--dsh-accent)] disabled:opacity-50 shrink-0"
                title="仅统计当前页文件的增删行数" disabled={gitLoading} onClick={count}>
                {counting && gitLoading ? '统计中…' : paged ? '统计本页行数' : '统计行数'}
              </button>
            ) : (
              <span className="tabular shrink-0">
                {paged ? '本页 ' : ''}<span style={{ color: 'var(--dsh-ok)' }}>+{totalAdded}{partial && '*'}</span>{' '}
                <span style={{ color: 'var(--dsh-err)' }}>−{totalDeleted}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {canFilter && (gitData?.snapshotId
        ? <ListFilter label="筛选改动路径" value={filter} maxLength={512} onChange={search} />
        : <UncachedFilter value={filter} busy={gitLoading || (filtering && !gitError)} apply={search} />
      )}
      {counting && error && <p className="px-2 text-xs dsh-text-sec">统计行数失败：{error}</p>}
      {gitError && (
        <div
          className="rounded-[14px] px-3 py-2 text-xs"
          style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
        >
          读取 Git 状态失败：{gitError}
        </div>
      )}

      {!isConnected ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center text-xs dsh-text-ter">
          连接宿主机后可实时查看工作区 Git 改动与 Diff
        </div>
      ) : (!gitData || filtering) && !gitError ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 flex items-center justify-center gap-1.5 text-xs dsh-text-ter">
          <span className="quiet-arc" />
          <span>{filtering ? '正在筛选改动…' : '正在检查工作区改动…'}</span>
        </div>
      ) : gitError ? null : applied && !matched ? (
        <div className="px-4 py-5 text-center text-xs dsh-text-ter">没有匹配的改动</div>
      ) : files.length === 0 ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center space-y-1">
          <div className="text-xs font-medium">{gitData?.isGitRepo === false ? '未检测到 Git 仓库' : '工作区干净'}</div>
          <div className="text-[11.5px] dsh-text-ter">
            {workspace ? `目录：${workspace.path}` : '请先绑定工作区目录'}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {paged && (
            <div className="sticky top-0 z-10 bg-[var(--dsh-bg-top)] before:absolute before:inset-x-0 before:bottom-full before:h-2 before:bg-inherit">
              <PageNav label="改动文件" total={matched} offset={offset}
                limit={WORKSPACE_GIT_PAGE_SIZE} onChange={goToPage} />
            </div>
          )}
          {partial && <p className="text-[11px] dsh-text-sec">* 大文件新增行数仅统计已读取的部分</p>}
          <div className="inspector-list divide-y divide-[var(--dsh-hairline)]">
            {files.map((f) => {
              const key = fileKey(f);
              const open = expanded === key;
              const badge = statusBadge(f.status);
              const { name, dir } = splitFilePath(f.path);
              return (
                <div key={key}>
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setExpanded(open ? null : key)}
                    className="inspector-file-row"
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <span
                        className="w-[22px] h-[22px] rounded-md text-[11px] font-semibold flex items-center justify-center shrink-0"
                        style={{
                          background: `color-mix(in srgb, ${badge.color} 14%, transparent)`,
                          color: badge.color
                        }}
                      >
                        {badge.label}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div title={f.path} className="font-medium font-mono truncate">{name}</div>
                        {dir && <div className="mt-0.5 text-[11px] font-mono dsh-text-sec truncate">{dir}</div>}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {f.staging && (
                        <span className="text-[10.5px] dsh-text-sec">
                          {f.staging === 'mixed' ? '部分暂存' : '已暂存'}
                        </span>
                      )}
                      <span className="text-[11px] font-mono tabular">
                        {f.added > 0 && <span style={{ color: 'var(--dsh-ok)' }}>+{f.added}{f.countsPartial && '*'}</span>}
                        {f.deleted > 0 && (
                          <span style={{ color: 'var(--dsh-err)' }} className="ml-1">
                            −{f.deleted}
                          </span>
                        )}
                      </span>
                      <CaretRight size={13} className={`dsh-text-ter dsh-chevron ${open ? 'rotate-90' : ''}`} />
                    </div>
                  </button>
                  {open && workspaceId && !gitError && (
                    <div className="dsh-hair-t">
                      <GitPatch key={revision} hostId={hostId} workspaceId={workspaceId} file={f}
                        query={applied} offset={offset} snapshotId={gitData?.snapshotId} showCounts={gitData?.countsDeferred} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
});
