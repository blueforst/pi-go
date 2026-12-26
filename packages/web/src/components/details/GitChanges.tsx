import { useCallback, useEffect, useState } from 'react';
import { ArrowClockwise, CaretRight, Check, Copy, GitBranch, GitDiff } from '@phosphor-icons/react';
import type { WorkspaceGitChange, WorkspaceGitChangesResult } from '@pi-go/protocol';
import { Collapse } from '../ui/Collapse';
import { useCopyFeedback } from '../useCopyFeedback';
import { useInspectorRequest } from './useInspectorRequest';
import { splitFilePath, type WorkspaceViewProps } from './workspace';

function DiffBlock({ diff }: { diff: string }) {
  const lines = diff.split('\n');
  return (
    <div
      className="overflow-x-auto quiet-scroll font-mono text-[11px] leading-[1.55] py-1.5 select-text"
      style={{ background: 'var(--dsh-code-bg)' }}
    >
      {lines.map((line, i) => {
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
      })}
    </div>
  );
}

export function GitChanges({ hostId, workspace, running, turns }: WorkspaceViewProps & { running: boolean; turns: number }) {
  const { data: gitData, loading: gitLoading, error: gitError, run } = useInspectorRequest<WorkspaceGitChangesResult>(hostId);
  const [expandedDiffPath, setExpandedDiffPath] = useState<string | null>(null);
  const { copiedKey, copyText } = useCopyFeedback();
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);

  const loadGitChanges = useCallback(() => {
    if (!workspaceId) return;
    return run({ method: 'workspaces.gitChanges', params: { workspaceId } }, result => {
      if (result.files.length === 1) setExpandedDiffPath(result.files[0]!.path);
    });
  }, [workspaceId, run]);

  useEffect(() => { void loadGitChanges(); }, [loadGitChanges, running, turns]);

  const files: WorkspaceGitChange[] = gitData?.files ?? [];
  const totalAdded = files.reduce((acc, f) => acc + f.added, 0);
  const totalDeleted = files.reduce((acc, f) => acc + f.deleted, 0);

  const statusBadge = (st: WorkspaceGitChange['status']) => {
    if (st === 'A' || st === '?') return { label: st === '?' ? '新' : '增', color: 'var(--dsh-ok)' };
    if (st === 'D') return { label: '删', color: 'var(--dsh-err)' };
    if (st === 'R') return { label: '移', color: 'var(--dsh-accent)' };
    return { label: '改', color: 'var(--dsh-warn)' };
  };

  return (
    <div className="space-y-2.5">
      <div className="px-1.5 flex items-center justify-between gap-2 text-[11.5px]">
        <div className="min-w-0 flex items-center gap-1.5">
          <GitDiff size={13} className="dsh-text-sec opacity-75 shrink-0" />
          <span className="font-medium dsh-text-sec">工作区改动</span>
          {gitData?.branch && (
            <span
              className="px-2 py-0.5 rounded-full text-[10.5px] font-mono font-medium inline-flex items-center gap-1 shrink-0"
              style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
            >
              <GitBranch size={10} />
              {gitData.branch}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {files.length > 0 && (
            <span className="text-[11px] dsh-text-ter tabular">
              {files.length} 文件 · <span style={{ color: 'var(--dsh-ok)' }}>+{totalAdded}</span>{' '}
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
      ) : gitError && !gitData ? null : files.length === 0 ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center space-y-1">
          <div className="text-xs font-medium">{gitData?.isGitRepo === false ? '未检测到 Git 仓库' : '工作区干净'}</div>
          <div className="text-[11.5px] dsh-text-ter">
            {workspace ? `目录：${workspace.path}` : '请先绑定工作区目录'}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          {files.map((f) => {
            const open = expandedDiffPath === f.path;
            const badge = statusBadge(f.status);
            const { name, dir } = splitFilePath(f.path);
            return (
              <div key={f.path} className="dsh-glass-card rounded-[14px] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setExpandedDiffPath(open ? null : f.path)}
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
                      <div className="text-xs font-medium font-mono truncate">{name}</div>
                      {dir && <div className="text-[10.5px] font-mono dsh-text-ter truncate">{dir}</div>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[11px] font-mono tabular">
                      {f.added > 0 && <span style={{ color: 'var(--dsh-ok)' }}>+{f.added}</span>}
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
                  <div className="dsh-hair-t">
                    {f.diff ? (
                      <>
                        <div className="px-2.5 py-1.5 flex items-center justify-between text-[10.5px] dsh-text-ter dsh-hair-b">
                          <span className="font-mono truncate">{f.path}</span>
                          <button
                            type="button"
                            onClick={() => copyText(`diff:${f.path}`, f.diff)}
                            className="inline-flex items-center gap-1 hover:text-[var(--dsh-text)] shrink-0 ml-2"
                          >
                            {copiedKey === `diff:${f.path}` ? <Check size={11} /> : <Copy size={11} />}
                            <span>{copiedKey === `diff:${f.path}` ? '已复制' : '复制 Diff'}</span>
                          </button>
                        </div>
                        <DiffBlock diff={f.diff} />
                      </>
                    ) : (
                      <div className="px-2.5 py-3 text-[11.5px] dsh-text-ter">二进制文件或暂无文本差异</div>
                    )}
                  </div>
                </Collapse>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
