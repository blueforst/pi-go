import { useCallback, useEffect, useState } from 'react';
import { ArrowClockwise, CaretRight, GitBranch, GitDiff } from '@phosphor-icons/react';
import { WORKSPACE_GIT_PAGE_SIZE, type WorkspaceGitChange, type WorkspaceGitChangesResult } from '@pi-go/protocol';
import { Collapse } from '../ui/Collapse';
import { GitPatch } from './GitPatch';
import { PageNav } from './PreviewPages';
import { useHostRequest } from '../useHostRequest';
import { splitFilePath, type WorkspaceViewProps } from './workspace';

function fileKey(file: WorkspaceGitChange) {
  return JSON.stringify([file.status, file.path]);
}

export function GitChanges({ hostId, workspace, running, turns }: WorkspaceViewProps & { running: boolean; turns: number }) {
  const { data: gitData, loading: gitLoading, error: gitError, run } = useHostRequest<WorkspaceGitChangesResult>(hostId);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);

  const loadGitChanges = useCallback(() => {
    if (!workspaceId) return;
    return run({ method: 'workspaces.gitChanges', params: { workspaceId, summaryOnly: true, offset } }, result => {
      setExpanded(prev => {
        if ((result.totalFiles ?? result.files.length) === 1 && result.files[0]) return fileKey(result.files[0]);
        return result.files.some(f => fileKey(f) === prev) ? prev : null;
      });
    });
  }, [workspaceId, run, offset]);

  useEffect(() => { void loadGitChanges(); }, [loadGitChanges, running, turns]);

  const files: WorkspaceGitChange[] = gitError ? [] : gitData?.files ?? [];
  const total = gitData?.totalFiles ?? files.length;
  const paged = total > files.length;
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
      <div className="px-1.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
        <div className="min-w-0 flex flex-1 items-center gap-1.5">
          <GitDiff size={13} className="dsh-text-sec opacity-75 shrink-0" />
          <span className="font-medium dsh-text-sec shrink-0">工作区改动</span>
          {!gitError && gitData?.branch && (
            <span
              title={gitData.branch} className="px-2 py-0.5 rounded-full text-[10.5px] font-mono font-medium inline-flex items-center gap-1 min-w-0"
              style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
            >
              <GitBranch size={10} className="shrink-0" />
              <span className="truncate">{gitData.branch}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {files.length > 0 && (
            <span className="text-[11px] dsh-text-ter tabular">
              {paged ? '本页 ' : ''}{files.length} 文件 · <span style={{ color: 'var(--dsh-ok)' }}>+{totalAdded}{partial && '*'}</span>{' '}
              <span style={{ color: 'var(--dsh-err)' }}>−{totalDeleted}</span>
            </span>
          )}
          <button
            type="button"
            disabled={!isConnected || gitLoading}
            onClick={() => void loadGitChanges()}
            className="dsh-key-btn w-7 h-7 flex items-center justify-center shrink-0 disabled:opacity-50"
            title="刷新 Git 改动"
          >
            <ArrowClockwise size={13} className={gitLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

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
      ) : gitLoading && !gitData ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 flex items-center justify-center gap-1.5 text-xs dsh-text-ter">
          <span className="quiet-arc" />
          <span>正在检查工作区改动…</span>
        </div>
      ) : gitError ? null : files.length === 0 ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center space-y-1">
          <div className="text-xs font-medium">{gitData?.isGitRepo === false ? '未检测到 Git 仓库' : '工作区干净'}</div>
          <div className="text-[11.5px] dsh-text-ter">
            {workspace ? `目录：${workspace.path}` : '请先绑定工作区目录'}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <PageNav label="改动文件" total={total} offset={gitData?.offset ?? offset}
            limit={WORKSPACE_GIT_PAGE_SIZE} onChange={setOffset} />
          {partial && <p className="text-[11px] dsh-text-sec">* 大文件新增行数仅统计已读取的部分</p>}
          {files.map((f) => {
            const key = fileKey(f);
            const open = expanded === key;
            const badge = statusBadge(f.status);
            const { name, dir } = splitFilePath(f.path);
            return (
              <div key={key} className="dsh-glass-card rounded-[14px] overflow-hidden">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : key)}
                  className="w-full px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
                >
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span
                      className="w-5 h-5 rounded-md text-[10px] font-semibold flex items-center justify-center shrink-0"
                      style={{
                        background: `color-mix(in srgb, ${badge.color} 14%, transparent)`,
                        color: badge.color
                      }}
                    >
                      {badge.label}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div title={f.path} className="text-xs font-medium font-mono truncate">{name}</div>
                      {dir && <div className="text-[10.5px] font-mono dsh-text-ter truncate">{dir}</div>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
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
                <Collapse open={open}>
                  {open && workspaceId && !gitLoading && !gitError && (
                    <div className="dsh-hair-t">
                      <GitPatch hostId={hostId} workspaceId={workspaceId} file={f} />
                    </div>
                  )}
                </Collapse>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
