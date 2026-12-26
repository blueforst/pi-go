import { isImeKey } from '../../lib/keyboard';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowClockwise, CaretRight, GitBranch, GitCommit, MagnifyingGlass, Plus } from '@phosphor-icons/react';
import type { WorkspaceGitBranchesResult } from '@pi-go/protocol';
import { useAppFields } from '../../store/useAppFields';
import { Collapse } from '../ui/Collapse';
import { useCopyFeedback } from '../useCopyFeedback';
import { useHostRequest } from '../useHostRequest';
import type { WorkspaceViewProps } from './workspace';

export function GitBranches({ hostId, workspace, running }: WorkspaceViewProps & { running: boolean }) {
  const { data: branchData, loading: branchLoading, error: branchError, run } = useHostRequest<WorkspaceGitBranchesResult>(hostId);
  const { copiedKey, copyText } = useCopyFeedback();
  const { showToast } = useAppFields('showToast');
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);
  const checkout = useRef(false);
  const [branchQuery, setBranchQuery] = useState('');
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [switchingBranch, setSwitchingBranch] = useState<string | null>(null);
  const [showRemoteBranches, setShowRemoteBranches] = useState(false);

  const loadGitBranches = useCallback(() => {
    if (!workspaceId || checkout.current) return;
    return run({ method: 'workspaces.gitBranches', params: { workspaceId } });
  }, [workspaceId, run]);

  useEffect(() => { void loadGitBranches(); }, [loadGitBranches, running]);

  async function handleCheckoutBranch(branch: string, create = false) {
    const clean = branch.trim();
    if (!hostId || !workspaceId || !clean || checkout.current || running) return;
    checkout.current = true;
    setSwitchingBranch(clean);
    try {
      await run({ method: 'workspaces.gitCheckout', params: { workspaceId, branch: clean, create } }, () => {
        setCreatingBranch(false);
        setNewBranchName('');
        showToast(create ? `已创建并切换到分支 ${clean}` : `已切换到分支 ${clean}`);
      }, error => showToast(`分支操作失败：${error}`));
    } finally {
      checkout.current = false;
      setSwitchingBranch(null);
    }
  }

  const q = branchQuery.trim().toLowerCase();
  const localBranches = (branchData?.local ?? []).filter(
    (b) => !q || b.name.toLowerCase().includes(q) || b.lastCommitSubject.toLowerCase().includes(q)
  );
  const remoteBranches = (branchData?.remote ?? []).filter(
    (b) => !q || b.name.toLowerCase().includes(q) || b.lastCommitSubject.toLowerCase().includes(q)
  );
  const recentCommits = branchData?.recentCommits ?? [];

  return (
    <div className="space-y-2.5">
      {/* Quiet branch header + create new branch */}
      <div className="space-y-2">
        <div className="px-1.5 flex items-center justify-between gap-2 text-[11.5px]">
          <div className="min-w-0 flex items-center gap-1.5">
            <GitBranch size={13} className="dsh-text-sec opacity-75 shrink-0" />
            <span className={`truncate font-medium ${branchData?.isGitRepo ? 'font-mono text-[var(--dsh-text)]' : 'dsh-text-sec'}`}>
              {branchData?.isGitRepo
                ? branchData.currentBranch || 'HEAD'
                : workspace?.name || 'Git 分支'}
            </span>
            {branchData?.detached && (
              <span
                className="px-1.5 py-0.5 rounded-full text-[10px] shrink-0"
                style={{ background: 'color-mix(in srgb, var(--dsh-warn) 14%, transparent)', color: 'var(--dsh-warn)' }}
              >
                游离 HEAD
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {branchData?.isGitRepo && (
              <button
                type="button"
                onClick={() => setCreatingBranch((v) => !v)}
                className="dsh-key-btn h-7 px-2 text-[11px] font-medium inline-flex items-center gap-1"
                style={creatingBranch ? { background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' } : undefined}
              >
                <Plus size={11} />
                <span>{creatingBranch ? '收起' : '新建'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={!isConnected || branchLoading}
              onClick={() => void loadGitBranches()}
              className="dsh-key-btn w-7 h-7 flex items-center justify-center disabled:opacity-50"
              title="刷新分支"
            >
              <ArrowClockwise size={13} className={branchLoading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        <Collapse open={creatingBranch}>
          <div className="dsh-glass-card rounded-[14px] p-2 flex items-center gap-1.5">
            <input
              type="text"
              disabled={switchingBranch !== null}
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeKey(e.nativeEvent) && newBranchName.trim()) {
                  void handleCheckoutBranch(newBranchName, true);
                }
              }}
              placeholder="新分支名（如 feat/my-feature）"
              className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
              style={{ background: 'var(--dsh-pill-bg)' }}
            />
            <button
              type="button"
              disabled={!newBranchName.trim() || running || switchingBranch !== null}
              onClick={() => void handleCheckoutBranch(newBranchName, true)}
              className="dsh-accent-btn px-2.5 py-1.5 rounded-full text-[11px] font-medium shrink-0 disabled:opacity-50"
            >
              {switchingBranch ? '创建中…' : '创建并切换'}
            </button>
          </div>
        </Collapse>

        {branchData?.isGitRepo && (branchData.local.length > 4 || branchData.remote.length > 0) && (
          <div className="flex items-center gap-1.5 px-3 h-[34px] rounded-full" style={{ background: 'var(--dsh-pill-bg)' }}>
            <MagnifyingGlass size={13} className="dsh-text-ter shrink-0" />
            <input
              type="text"
              value={branchQuery}
              onChange={(e) => setBranchQuery(e.target.value)}
              placeholder="搜索本地或远程分支…"
              className="w-full bg-transparent text-xs focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />
          </div>
        )}
      </div>

      {running && branchData?.isGitRepo && (
        <p className="px-2 text-[11.5px] dsh-text-sec">会话运行中，结束后可切换分支</p>
      )}
      {branchError && (
        <div
          className="rounded-[14px] px-3 py-2 text-xs break-words"
          style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
        >
          {branchError}
        </div>
      )}

      {!isConnected || !workspace ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center text-xs dsh-text-ter">
          连接宿主机并绑定工作区后可管理 Git 分支与查看提交记录
        </div>
      ) : branchLoading && !branchData ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 flex items-center justify-center gap-1.5 text-xs dsh-text-ter">
          <span className="quiet-arc" />
          <span>正在读取 Git 分支…</span>
        </div>
      ) : branchError && !branchData ? null : branchData?.isGitRepo === false ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center space-y-1">
          <div className="text-xs font-medium">未检测到 Git 仓库</div>
          <div className="text-[11.5px] dsh-text-ter font-mono break-all">{workspace.path}</div>
        </div>
      ) : (
        <>
          {/* Local branches */}
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            <div className="px-2.5 py-1.5 dsh-hair-b flex items-center justify-between text-xs">
              <span className="font-semibold">本地分支</span>
              <span className="text-[11px] dsh-text-ter tabular">{localBranches.length}</span>
            </div>
            {localBranches.length === 0 ? (
              <div className="p-2.5 text-center text-xs dsh-text-ter">
                {q ? `未找到匹配「${branchQuery}」的本地分支` : '暂无本地分支'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--dsh-hairline)]">
                {localBranches.map((b) => (
                  <div key={b.name} className="px-2.5 py-1.5 flex items-start justify-between gap-1.5 text-xs">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className={`font-mono truncate ${b.current ? 'font-semibold' : 'font-medium'}`}>
                          {b.name}
                        </span>
                        {b.current && (
                          <span
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-medium shrink-0"
                            style={{ background: 'color-mix(in srgb, var(--dsh-ok) 13%, transparent)', color: 'var(--dsh-ok)' }}
                          >
                            当前
                          </span>
                        )}
                        {(b.ahead || b.behind) && (
                          <span
                            className="px-1.5 py-0.5 rounded-md text-[10px] font-mono tabular shrink-0"
                            style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                          >
                            {b.ahead ? `↑${b.ahead}` : ''}
                            {b.ahead && b.behind ? ' ' : ''}
                            {b.behind ? `↓${b.behind}` : ''}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] dsh-text-ter truncate">
                        <span className="font-mono mr-1.5">{b.lastCommitHash}</span>
                        <span>{b.lastCommitSubject}</span>
                      </div>
                      {b.lastCommitDate && (
                        <div className="text-[10.5px] dsh-text-ter opacity-75">{b.lastCommitDate}</div>
                      )}
                    </div>
                    {!b.current && (
                      <button
                        type="button"
                        disabled={running || switchingBranch !== null}
                        onClick={() => void handleCheckoutBranch(b.name, false)}
                        className="dsh-soft-btn px-2.5 py-1 rounded-full text-[11px] font-medium shrink-0 disabled:opacity-50"
                      >
                        {switchingBranch === b.name ? '切换中' : '切换'}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Recent commits on current branch */}
          {recentCommits.length > 0 && (
            <div className="dsh-glass-card rounded-[14px] overflow-hidden">
              <div className="px-2.5 py-1.5 dsh-hair-b flex items-center justify-between text-xs">
                <span className="font-semibold flex items-center gap-1.5">
                  <GitCommit size={14} className="dsh-text-sec" />
                  <span>最近提交</span>
                </span>
                <span className="text-[11px] dsh-text-ter tabular">{recentCommits.length}</span>
              </div>
              <div className="divide-y divide-[var(--dsh-hairline)]">
                {recentCommits.map((c) => (
                  <div key={c.hash} className="px-2.5 py-1.5 flex items-start justify-between gap-1.5 text-xs">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="text-[12px] font-medium line-clamp-2 leading-snug">{c.subject}</div>
                      <div className="text-[10.5px] dsh-text-ter flex items-center gap-1.5 truncate">
                        <span>{c.author}</span>
                        <span>·</span>
                        <span>{c.relativeDate}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(`commit:${c.hash}`, c.shortHash)}
                      className="px-2 py-0.5 rounded-md font-mono text-[10.5px] shrink-0 pressable hover:opacity-80"
                      style={{ background: 'var(--dsh-pill-bg)', color: copiedKey === `commit:${c.hash}` ? 'var(--dsh-ok)' : 'var(--dsh-text-secondary)' }}
                      title="点击复制 Commit Hash"
                    >
                      {copiedKey === `commit:${c.hash}` ? '已复制' : c.shortHash}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Remote branches (collapsible) */}
          {remoteBranches.length > 0 && (
            <div className="dsh-glass-card rounded-[14px] overflow-hidden">
              <button
                type="button"
                onClick={() => setShowRemoteBranches((v) => !v)}
                className="w-full px-2.5 py-1.5 flex items-center justify-between text-xs hover:bg-[var(--dsh-pill-bg)] transition-colors"
              >
                <span className="font-semibold">远程分支（{remoteBranches.length}）</span>
                <CaretRight size={13} className={`dsh-text-ter dsh-chevron ${showRemoteBranches ? 'rotate-90' : ''}`} />
              </button>
              <Collapse open={showRemoteBranches}>
                <div className="dsh-hair-t divide-y divide-[var(--dsh-hairline)]">
                  {remoteBranches.map((rb) => (
                    <div key={rb.name} className="px-2.5 py-1.5 space-y-0.5 text-xs">
                      <div className="font-mono text-[11.5px] truncate">{rb.name}</div>
                      <div className="text-[10.5px] dsh-text-ter truncate">
                        <span className="font-mono mr-1.5">{rb.lastCommitHash}</span>
                        <span>{rb.lastCommitSubject}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </Collapse>
            </div>
          )}
        </>
      )}
    </div>
  );
}
