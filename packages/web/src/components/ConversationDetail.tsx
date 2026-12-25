import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowLeft,
  ArrowClockwise,
  CaretRight,
  Check,
  Copy,
  FileCode,
  FolderSimple,
  Gauge,
  GitBranch,
  GitCommit,
  GitDiff,
  MagnifyingGlass,
  Plus,
  Sparkle,
  TerminalWindow,
  WarningCircle
} from '@phosphor-icons/react';
import type {
  SessionTreeResult,
  WorkspaceFileEntry,
  WorkspaceFileReadResult,
  WorkspaceGitBranchesResult,
  WorkspaceGitChange,
  WorkspaceGitChangesResult
} from '@pi-go/protocol';
import { tokenizeCode } from '../lib/markdown';
import { liveTransport, type ChatItem, type HostItem, type WorkspaceItem, useAppStore } from '../store/useAppStore';

function fmtBytes(bytes?: number): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString();
}

function fmtCtx(n?: number): string {
  if (!n) return '128K';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function inferLang(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    ts: 'ts',
    tsx: 'tsx',
    js: 'js',
    jsx: 'jsx',
    mjs: 'js',
    cjs: 'js',
    json: 'json',
    py: 'python',
    rs: 'rust',
    go: 'go',
    sh: 'bash',
    bash: 'bash',
    yml: 'yaml',
    yaml: 'yaml',
    css: 'css',
    html: 'html',
    md: 'markdown'
  };
  return map[ext] || '';
}

function splitFilePath(p: string): { name: string; dir: string } {
  const idx = p.lastIndexOf('/');
  if (idx < 0) return { name: p, dir: '' };
  return { name: p.slice(idx + 1), dir: p.slice(0, idx) };
}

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

function CodePreview({ content, filePath }: { content: string; filePath: string }) {
  const lang = inferLang(filePath);
  const lines = content.split('\n');
  return (
    <div
      className="overflow-x-auto quiet-scroll font-mono text-[11.5px] leading-[1.6] py-1.5 select-text"
      style={{ background: 'var(--dsh-code-bg)' }}
    >
      {lines.map((line, idx) => {
        const tokens = tokenizeCode(line, lang);
        return (
          <div key={idx} className="px-2.5 flex gap-2 whitespace-pre">
            <span className="w-7 text-right shrink-0 select-none dsh-text-ter opacity-55 tabular">{idx + 1}</span>
            <span className="flex-1 min-w-0">
              {tokens.length === 0
                ? ' '
                : tokens.map((tok, ti) => (
                    <span key={ti} className={tok.kind === 'plain' ? undefined : `tok-${tok.kind}`}>
                      {tok.text}
                    </span>
                  ))}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function ConversationDetail({
  tab,
  host,
  chat,
  workspace
}: {
  tab: string;
  host: Omit<HostItem, 'chats'> | null;
  chat: ChatItem | null;
  workspace: WorkspaceItem | null;
}) {
  const { providers, activeModelKey, sendMessageOrCommand, showToast, openSettings } = useAppStore(
    useShallow((s) => ({
      providers: s.providers,
      activeModelKey: s.activeModelKey,
      sendMessageOrCommand: s.sendMessageOrCommand,
      showToast: s.showToast,
      openSettings: s.openSettings
    }))
  );

  // Trajectory state
  const [openStepKey, setOpenStepKey] = useState<string | null>(null);
  const [turnOpenMap, setTurnOpenMap] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Git Changes state
  const [gitData, setGitData] = useState<WorkspaceGitChangesResult | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const [expandedDiffPath, setExpandedDiffPath] = useState<string | null>(null);

  // Files explorer state
  const [fileDir, setFileDir] = useState('');
  const [fileEntries, setFileEntries] = useState<WorkspaceFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileSearch, setFileSearch] = useState('');
  const [previewFile, setPreviewFile] = useState<WorkspaceFileReadResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Git Branches state
  const [branchData, setBranchData] = useState<WorkspaceGitBranchesResult | null>(null);
  const [branchLoading, setBranchLoading] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [branchQuery, setBranchQuery] = useState('');
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [switchingBranch, setSwitchingBranch] = useState<string | null>(null);
  const [showRemoteBranches, setShowRemoteBranches] = useState(false);

  // Session Usage state (from sessions.tree)
  const [treeData, setTreeData] = useState<SessionTreeResult | null>(null);
  const lastTreeFetchedRef = useRef<{ sessionId: string; compactionCount: number } | null>(null);
  const [trajectoryLimit, setTrajectoryLimit] = useState(30);
  const [turnStepLimits, setTurnStepLimits] = useState<Record<string, number>>({});
  const [contextLimit, setContextLimit] = useState(40);
  const [usageLimit, setUsageLimit] = useState(40);

  const isConnected = liveTransport.isConnected && Boolean(host);
  const chatTurnCount = chat?.turns.length ?? 0;
  const chatStatus = chat?.status ?? 'idle';

  useEffect(() => {
    setTrajectoryLimit(30);
    setTurnStepLimits({});
    setContextLimit(40);
    setUsageLimit(40);
  }, [chat?.id]);

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1400);
  };

  // Load Git Changes
  const loadGitChanges = useCallback(async () => {
    if (!isConnected || !workspace) {
      setGitData(null);
      return;
    }
    setGitLoading(true);
    setGitError(null);
    try {
      const res = await liveTransport.rpc<WorkspaceGitChangesResult>({
        method: 'workspaces.gitChanges',
        params: { workspaceId: workspace.id }
      });
      setGitData(res);
      if (res.files.length === 1) {
        setExpandedDiffPath(res.files[0]!.path);
      }
    } catch (err) {
      setGitError(err instanceof Error ? err.message : String(err));
    } finally {
      setGitLoading(false);
    }
  }, [isConnected, workspace]);

  // Load Git Branches
  const loadGitBranches = useCallback(async () => {
    if (!isConnected || !workspace) {
      setBranchData(null);
      return;
    }
    setBranchLoading(true);
    setBranchError(null);
    try {
      const res = await liveTransport.rpc<WorkspaceGitBranchesResult>({
        method: 'workspaces.gitBranches',
        params: { workspaceId: workspace.id }
      });
      setBranchData(res);
    } catch (err) {
      setBranchError(err instanceof Error ? err.message : String(err));
    } finally {
      setBranchLoading(false);
    }
  }, [isConnected, workspace]);

  const handleCheckoutBranch = useCallback(
    async (branch: string, create = false) => {
      if (!isConnected || !workspace) return;
      const clean = branch.trim();
      if (!clean) return;
      setSwitchingBranch(clean);
      setBranchError(null);
      try {
        const res = await liveTransport.rpc<WorkspaceGitBranchesResult>({
          method: 'workspaces.gitCheckout',
          params: { workspaceId: workspace.id, branch: clean, create }
        });
        setBranchData(res);
        setCreatingBranch(false);
        setNewBranchName('');
        showToast(create ? `已创建并切换到分支 ${clean}` : `已切换到分支 ${clean}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setBranchError(msg);
        showToast(`分支操作失败：${msg}`);
      } finally {
        setSwitchingBranch(null);
      }
    },
    [isConnected, workspace, showToast]
  );

  // Load Workspace Files
  const loadFiles = useCallback(
    async (subPath: string) => {
      if (!isConnected || !workspace) {
        setFileEntries([]);
        return;
      }
      setFilesLoading(true);
      setFilesError(null);
      try {
        const res = await liveTransport.rpc<{ path: string; relativePath: string; entries: WorkspaceFileEntry[] }>({
          method: 'workspaces.files',
          params: { workspaceId: workspace.id, subPath }
        });
        setFileEntries(res.entries || []);
        setFileDir(res.relativePath || '');
      } catch (err) {
        setFilesError(err instanceof Error ? err.message : String(err));
      } finally {
        setFilesLoading(false);
      }
    },
    [isConnected, workspace]
  );

  const openFilePreview = useCallback(
    async (relativePath: string) => {
      if (!isConnected || !workspace) return;
      setPreviewLoading(true);
      try {
        const res = await liveTransport.rpc<WorkspaceFileReadResult>({
          method: 'workspaces.readFile',
          params: { workspaceId: workspace.id, relativePath }
        });
        setPreviewFile(res);
      } catch (err) {
        showToast(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPreviewLoading(false);
      }
    },
    [isConnected, workspace, showToast]
  );

  const sessionId = chat?.id;
  const compactionCount = chat?.compactionCount ?? 0;
  const needsTree = tab === 'context' || tab === 'usage';
  useEffect(() => {
    if (!needsTree || !isConnected || !sessionId || sessionId.startsWith('pending-')) {
      lastTreeFetchedRef.current = null;
      setTreeData(null);
      return;
    }
    const prev = lastTreeFetchedRef.current;
    if (chatStatus === 'running' && prev && prev.sessionId === sessionId && prev.compactionCount === compactionCount) {
      return;
    }
    let cancelled = false;
    void liveTransport.rpc<SessionTreeResult>({ method: 'sessions.tree', params: { sessionId } })
      .then((data) => {
        if (!cancelled) {
          lastTreeFetchedRef.current = { sessionId, compactionCount };
          setTreeData(data);
        }
      })
      .catch(() => {
        if (!cancelled) {
          lastTreeFetchedRef.current = null;
          setTreeData(null);
        }
      });
    return () => { cancelled = true; };
  }, [needsTree, isConnected, sessionId, chatStatus, compactionCount]);

  useEffect(() => {
    if (tab === 'changes') void loadGitChanges();
  }, [tab, loadGitChanges, chatStatus, chatTurnCount]);

  useEffect(() => {
    setFileDir('');
    setPreviewFile(null);
    setFileSearch('');
    if (tab === 'files') void loadFiles('');
  }, [tab, workspace?.id, loadFiles]);

  useEffect(() => {
    if (tab === 'tree') void loadGitBranches();
  }, [tab, loadGitBranches, workspace?.id, chatStatus]);

  const activeModelMeta = useMemo(() => {
    if (!activeModelKey || !activeModelKey.includes('/')) return null;
    const idx = activeModelKey.indexOf('/');
    const pId = activeModelKey.slice(0, idx);
    const mId = activeModelKey.slice(idx + 1);
    const prov = providers.find((p) => p.id === pId);
    const model = prov?.models.find((m) => m.id === mId);
    return model ? { providerId: pId, modelId: mId, name: model.shortName || model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens } : null;
  }, [activeModelKey, providers]);

  const { trajectoryTurns, totalStepCount, runningStepCount } = useMemo(() => {
    if (tab !== 'trajectory') {
      return { trajectoryTurns: [], totalStepCount: 0, runningStepCount: 0 };
    }
    const turns = chat?.turns ?? [];
    const list: Array<{
      turn: (typeof turns)[number];
      turnNumber: number;
      steps: Array<{ st: (typeof turns)[number]['steps'][number]; sIdx: number }>;
    }> = [];
    let totalSteps = 0;
    let runningSteps = 0;
    for (let tIdx = turns.length - 1; tIdx >= 0; tIdx--) {
      const turn = turns[tIdx]!;
      if (turn.steps.length === 0) continue;
      totalSteps += turn.steps.length;
      const steps = turn.steps.map((st, sIdx) => {
        if (st.running) runningSteps += 1;
        return { st, sIdx };
      });
      list.push({ turn, turnNumber: tIdx + 1, steps });
    }
    return { trajectoryTurns: list, totalStepCount: totalSteps, runningStepCount: runningSteps };
  }, [tab, chat?.turns]);

  const latestTrajectoryTurnId = trajectoryTurns[0]?.turn.id ?? null;

  useEffect(() => {
    setTurnOpenMap({});
  }, [chat?.id, latestTrajectoryTurnId]);

  const liveUsageSummary = useMemo(() => {
    const turns = chat?.turns ?? [];
    let liveInput = 0;
    let liveOutput = 0;
    let liveCacheRead = 0;
    let liveTotal = 0;
    let liveCost = 0;
    let liveLatestInput = 0;
    let latestTps: number | undefined;
    let maxTurnTok = 1;
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      if (t.usage) {
        liveInput += t.usage.input;
        liveOutput += t.usage.output;
        liveCacheRead += t.usage.cacheRead ?? 0;
        liveTotal += t.usage.totalTokens ?? t.usage.input + t.usage.output;
        liveCost += t.usage.cost ?? 0;
        const promptTok = t.usage.input + (t.usage.cacheRead ?? 0) + (t.usage.cacheWrite ?? 0);
        if (promptTok > 0) liveLatestInput = promptTok;
        const sum = t.usage.input + t.usage.output;
        if (sum > maxTurnTok) maxTurnTok = sum;
      }
      if (t.tps !== undefined) {
        latestTps = t.tps;
      }
    }
    return { liveInput, liveOutput, liveCacheRead, liveTotal, liveCost, liveLatestInput, latestTps, maxTurnTok };
  }, [chat?.turns]);

  // ──────────────────────── 1. TRAJECTORY ────────────────────────
  if (tab === 'trajectory') {
    const visibleTrajectory =
      trajectoryTurns.length > trajectoryLimit ? trajectoryTurns.slice(0, trajectoryLimit) : trajectoryTurns;
    const remainingTrajectory = trajectoryTurns.length - visibleTrajectory.length;

    return (
      <div className="space-y-3">
        {/* Quiet header */}
        <div className="px-1.5 flex items-center justify-between text-[11.5px]">
          <span className="font-medium dsh-text-sec">工具执行轨迹</span>
          <span className="text-[11px] dsh-text-ter tabular flex items-center gap-1.5">
            {runningStepCount > 0 && <span className="quiet-arc" style={{ width: 11, height: 11 }} />}
            <span>{runningStepCount > 0 ? `${runningStepCount} 项运行中` : `共 ${totalStepCount} 步`}</span>
          </span>
        </div>

        {totalStepCount === 0 ? (
          <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center space-y-1">
            <div className="text-xs font-medium">暂无工具调用记录</div>
            <div className="text-[11.5px] dsh-text-ter leading-relaxed">
              当 Pi 调用工具时，每一步的参数与输出会实时记录在这里。
            </div>
          </div>
        ) : (
          <>
          {visibleTrajectory.map(({ turn, turnNumber, steps }) => {
            const isLatest = turn.id === latestTrajectoryTurnId;
            const isTurnOpen = turnOpenMap[turn.id] ?? isLatest;
            const hasRunning = steps.some(({ st }) => st.running);
            const hasError = steps.some(({ st }) => st.isError);
            const stepLimit = turnStepLimits[turn.id] ?? 30;
            const hiddenTurnSteps = Math.max(0, steps.length - stepLimit);
            const visibleTurnSteps = hiddenTurnSteps > 0 ? steps.slice(hiddenTurnSteps) : steps;
            return (
              <div key={turn.id} className="dsh-glass-card rounded-[14px] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setTurnOpenMap((prev) => ({ ...prev, [turn.id]: !isTurnOpen }))}
                  className={`w-full px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-left text-[11.5px] hover:bg-[var(--dsh-pill-bg)] transition-colors ${
                    isTurnOpen ? 'dsh-hair-b' : ''
                  }`}
                >
                  <span className="font-medium truncate min-w-0 flex-1">
                    <span className="dsh-text-ter mr-1.5 tabular">#{turnNumber}</span>
                    {turn.userText || '对话轮次'}
                  </span>
                  <span className="dsh-text-ter shrink-0 tabular inline-flex items-center gap-1.5">
                    {hasRunning && <span className="quiet-arc" style={{ width: 11, height: 11 }} />}
                    {!hasRunning && hasError && <WarningCircle size={12} style={{ color: 'var(--dsh-err)' }} />}
                    <span>{steps.length} 步</span>
                    <CaretRight size={13} className={`dsh-text-ter dsh-chevron ${isTurnOpen ? 'rotate-90' : ''}`} />
                  </span>
                </button>
                <div className="dsh-collapse" data-open={isTurnOpen ? 'true' : 'false'}>
                  <div className="dsh-collapse-inner">
                    {isTurnOpen && (
                      <div className="divide-y divide-[var(--dsh-hairline)]">
                        {hiddenTurnSteps > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setTurnStepLimits((prev) => ({ ...prev, [turn.id]: (prev[turn.id] ?? 30) + 30 }))
                            }
                            className="w-full px-2.5 py-1.5 text-center text-[11px] font-medium hover:bg-[var(--dsh-pill-bg)] transition-colors"
                            style={{ color: 'var(--dsh-accent)' }}
                          >
                            显示更早 {Math.min(30, hiddenTurnSteps)} 步（还有 {hiddenTurnSteps} 步）
                          </button>
                        )}
                        {visibleTurnSteps.map(({ st, sIdx }) => {
                          const key = `${turn.id}:${sIdx}`;
                          const open = openStepKey === key;
                          const hasMeta = Boolean(st.toolName || st.running || st.durationMs !== undefined || st.isError);
                          return (
                            <div key={key}>
                              <button
                                type="button"
                                onClick={() => setOpenStepKey(open ? null : key)}
                                className="w-full px-2.5 py-1.5 flex items-center justify-between gap-1.5 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
                              >
                                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                  <span
                                    className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
                                    style={{
                                      background: st.isError
                                        ? 'color-mix(in srgb, var(--dsh-err) 14%, transparent)'
                                        : 'var(--dsh-pill-bg)',
                                      color: st.isError ? 'var(--dsh-err)' : 'var(--dsh-text-secondary)'
                                    }}
                                  >
                                    {st.isError ? <WarningCircle size={13} /> : <TerminalWindow size={13} />}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <div className="text-xs font-mono truncate">{st.text}</div>
                                    {hasMeta && (
                                      <div className="text-[10.5px] dsh-text-ter flex items-center gap-1.5">
                                        {st.toolName && <span className="font-mono">{st.toolName}</span>}
                                        {st.running && <span>{st.toolName ? '· 运行中' : '运行中'}</span>}
                                        {!st.running && st.durationMs !== undefined && (
                                          <span className="tabular">{st.toolName ? `· ${st.durationMs}ms` : `${st.durationMs}ms`}</span>
                                        )}
                                        {st.isError && (
                                          <span style={{ color: 'var(--dsh-err)' }}>
                                            {st.toolName || st.running || st.durationMs !== undefined ? '· 失败' : '失败'}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  {st.running ? (
                                    <span className="quiet-arc" style={{ width: 12, height: 12 }} />
                                  ) : st.detail ? (
                                    <CaretRight size={13} className={`dsh-text-ter dsh-chevron ${open ? 'rotate-90' : ''}`} />
                                  ) : null}
                                </div>
                              </button>
                              {st.detail && open && (
                                <div className="px-2.5 pb-2 pt-1 space-y-1.5 dsh-tab-enter">
                                  <div className="flex items-center justify-between text-[10.5px] dsh-text-ter">
                                    <span>参数与输出</span>
                                    <button
                                      type="button"
                                      onClick={() => copyText(key, st.detail!)}
                                      className="inline-flex items-center gap-1 hover:text-[var(--dsh-text)]"
                                    >
                                      {copiedKey === key ? <Check size={11} /> : <Copy size={11} />}
                                      <span>{copiedKey === key ? '已复制' : '复制'}</span>
                                    </button>
                                  </div>
                                  <pre
                                    className="text-[11px] font-mono dsh-text-sec whitespace-pre-wrap break-all rounded-xl p-2.5 max-h-56 overflow-y-auto quiet-scroll select-text"
                                    style={{ background: 'var(--dsh-code-bg)', border: '1px solid var(--dsh-hairline)' }}
                                  >
                                    {st.detail}
                                  </pre>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          {remainingTrajectory > 0 && (
            <button
              type="button"
              onClick={() => setTrajectoryLimit((n) => n + 30)}
              className="w-full py-2 rounded-full dsh-glass-pill text-[11.5px] font-medium dsh-text-sec pressable"
            >
              显示更早 {Math.min(30, remainingTrajectory)} 轮（剩余 {remainingTrajectory} 轮）
            </button>
          )}
          </>
        )}
      </div>
    );
  }

  // ──────────────────────── 2. GIT CHANGES & DIFF ────────────────────────
  if (tab === 'changes') {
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
              disabled={gitLoading}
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
        ) : files.length === 0 ? (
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
                  <div className="dsh-collapse" data-open={open ? 'true' : 'false'}>
                    <div className="dsh-collapse-inner">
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
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // ──────────────────────── 3. WORKSPACE FILES & PREVIEW ────────────────────────
  if (tab === 'files') {
    const q = fileSearch.trim().toLowerCase();
    const visibleEntries = q
      ? fileEntries.filter((e) => e.name.toLowerCase().includes(q))
      : fileEntries;
    const segments = fileDir ? fileDir.split('/') : [];

    if (previewFile) {
      return (
        <div className="space-y-2">
          <div className="dsh-glass-card rounded-[14px] p-2.5 flex items-center justify-between gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => setPreviewFile(null)}
              className="inline-flex items-center gap-1.5 font-medium pressable shrink-0"
            >
              <ArrowLeft size={14} />
              <span>返回</span>
            </button>
            <div className="min-w-0 flex-1 text-center">
              <div className="font-mono font-medium truncate">{splitFilePath(previewFile.relativePath).name}</div>
              <div className="text-[10.5px] dsh-text-ter tabular">
                {previewFile.binary ? '二进制文件' : `${previewFile.lineCount} 行 · ${fmtBytes(previewFile.size)}`}
                {previewFile.truncated ? ' · 已截断前 128KB' : ''}
              </div>
            </div>
            {!previewFile.binary && (
              <button
                type="button"
                onClick={() => copyText('file-preview', previewFile.content)}
                className="w-8 h-8 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] shrink-0"
                title="复制文件内容"
              >
                {copiedKey === 'file-preview' ? <Check size={14} style={{ color: 'var(--dsh-ok)' }} /> : <Copy size={14} />}
              </button>
            )}
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {previewFile.binary ? (
              <div className="p-3.5 text-center text-xs dsh-text-ter">
                不支持预览二进制文件（{fmtBytes(previewFile.size)}）
              </div>
            ) : (
              <CodePreview content={previewFile.content} filePath={previewFile.relativePath} />
            )}
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-2.5">
        <div className="space-y-2">
          <div className="px-1.5 flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1 min-w-0 overflow-x-auto quiet-scroll text-[11.5px]">
              <button
                type="button"
                onClick={() => void loadFiles('')}
                className="font-medium dsh-text-sec hover:text-[var(--dsh-text)] shrink-0 transition-colors"
              >
                {workspace?.name || '工作区'}
              </button>
              {segments.map((seg, i) => {
                const target = segments.slice(0, i + 1).join('/');
                return (
                  <React.Fragment key={target}>
                    <span className="dsh-text-ter">/</span>
                    <button
                      type="button"
                      onClick={() => void loadFiles(target)}
                      className="font-mono hover:underline truncate max-w-[110px]"
                    >
                      {seg}
                    </button>
                  </React.Fragment>
                );
              })}
            </div>
            <button
              type="button"
              disabled={filesLoading}
              onClick={() => void loadFiles(fileDir)}
              className="dsh-key-btn w-7 h-7 flex items-center justify-center shrink-0 disabled:opacity-50"
              title="刷新目录"
            >
              <ArrowClockwise size={13} className={filesLoading ? 'animate-spin' : ''} />
            </button>
          </div>
          {isConnected && workspace && (
            <div className="flex items-center gap-1.5 px-3 h-[34px] rounded-full" style={{ background: 'var(--dsh-pill-bg)' }}>
              <MagnifyingGlass size={13} className="dsh-text-ter shrink-0" />
              <input
                type="text"
                value={fileSearch}
                onChange={(e) => setFileSearch(e.target.value)}
                placeholder="过滤当前目录文件…"
                className="w-full bg-transparent text-xs focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
              />
            </div>
          )}
        </div>

        {filesError && (
          <div
            className="rounded-[14px] px-3 py-2 text-xs"
            style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
          >
            读取目录失败：{filesError}
          </div>
        )}

        {!isConnected || !workspace ? (
          <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center text-xs dsh-text-ter">
            连接宿主机并绑定工作区后可浏览文件并预览代码
          </div>
        ) : filesLoading || previewLoading ? (
          <div className="dsh-glass-card rounded-[14px] px-4 py-5 flex items-center justify-center gap-1.5 text-xs dsh-text-ter">
            <span className="quiet-arc" />
            <span>{previewLoading ? '正在加载文件内容…' : '正在加载目录…'}</span>
          </div>
        ) : (
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {fileDir && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const parent = segments.slice(0, -1).join('/');
                    void loadFiles(parent);
                  }}
                  className="w-full px-2.5 h-8 flex items-center gap-1.5 text-xs dsh-text-sec hover:bg-[var(--dsh-pill-bg)] transition-colors"
                >
                  <ArrowLeft size={13} />
                  <span className="font-mono">..</span>
                </button>
                <div className="dsh-hair-t" />
              </>
            )}
            {visibleEntries.length === 0 ? (
              <div className="p-3.5 text-center text-xs dsh-text-ter">
                {q ? `未找到匹配「${fileSearch}」的文件` : '当前目录为空'}
              </div>
            ) : (
              visibleEntries.map((ent, idx) => (
                <React.Fragment key={ent.relativePath}>
                  {idx > 0 && <div className="dsh-hair-t mx-3.5" />}
                  <button
                    type="button"
                    onClick={() => {
                      if (ent.isDir) {
                        setFileSearch('');
                        void loadFiles(ent.relativePath);
                      } else {
                        void openFilePreview(ent.relativePath);
                      }
                    }}
                    className="w-full px-2.5 h-8 flex items-center justify-between gap-1.5 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
                  >
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      {ent.isDir ? (
                        <FolderSimple size={15} className="dsh-text-sec shrink-0" weight="fill" />
                      ) : (
                        <FileCode size={15} className="dsh-text-ter shrink-0" />
                      )}
                      <span className="text-xs font-mono truncate">{ent.name}</span>
                    </div>
                    {ent.isDir ? (
                      <CaretRight size={13} className="dsh-text-ter shrink-0" />
                    ) : (
                      <span className="text-[10.5px] dsh-text-ter tabular shrink-0">{fmtBytes(ent.size)}</span>
                    )}
                  </button>
                </React.Fragment>
              ))
            )}
          </div>
        )}
      </div>
    );
  }

  // ──────────────────────── 4. GIT BRANCHES & RECENT COMMITS ────────────────────────
  if (tab === 'tree') {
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
                disabled={branchLoading}
                onClick={() => void loadGitBranches()}
                className="dsh-key-btn w-7 h-7 flex items-center justify-center disabled:opacity-50"
                title="刷新分支"
              >
                <ArrowClockwise size={13} className={branchLoading ? 'animate-spin' : ''} />
              </button>
            </div>
          </div>

          <div className="dsh-collapse" data-open={creatingBranch ? 'true' : 'false'}>
            <div className="dsh-collapse-inner">
              <div className="dsh-glass-card rounded-[14px] p-2 flex items-center gap-1.5">
                <input
                  type="text"
                  value={newBranchName}
                  onChange={(e) => setNewBranchName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newBranchName.trim()) {
                      void handleCheckoutBranch(newBranchName, true);
                    }
                  }}
                  placeholder="新分支名（如 feat/my-feature）"
                  className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs font-mono focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                />
                <button
                  type="button"
                  disabled={!newBranchName.trim() || switchingBranch !== null}
                  onClick={() => void handleCheckoutBranch(newBranchName, true)}
                  className="dsh-accent-btn px-2.5 py-1.5 rounded-full text-[11px] font-medium shrink-0 disabled:opacity-50"
                >
                  {switchingBranch ? '创建中…' : '创建并切换'}
                </button>
              </div>
            </div>
          </div>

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
        ) : branchData?.isGitRepo === false ? (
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
                          disabled={switchingBranch !== null}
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
                <div className="dsh-collapse" data-open={showRemoteBranches ? 'true' : 'false'}>
                  <div className="dsh-collapse-inner">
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
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  // ──────────────────────── 5. CONTEXT WINDOW & 6. TOKEN USAGE ────────────────────────
  const liveTurns = chat?.turns ?? [];
  const { liveInput, liveOutput, liveCacheRead, liveTotal, liveCost, liveLatestInput, latestTps, maxTurnTok } = liveUsageSummary;

  const totalInput = Math.max(liveInput, treeData?.usage.totalInput ?? 0);
  const totalOutput = Math.max(liveOutput, treeData?.usage.totalOutput ?? 0);
  const cacheRead = Math.max(liveCacheRead, treeData?.usage.cacheRead ?? 0);
  const totalTokens = Math.max(liveTotal, treeData?.usage.totalTokens ?? 0);
  const totalCost = Math.max(liveCost, treeData?.usage.totalCost ?? 0);
  const latestInput = liveLatestInput || treeData?.usage.latestInput || 0;
  const cacheDenom = totalInput + cacheRead;
  const cacheHitRate = cacheDenom > 0 ? Number(((cacheRead / cacheDenom) * 100).toFixed(1)) : undefined;

  if (tab === 'context') {
    const ctxLimit = activeModelMeta?.contextWindow ?? 128_000;
    const ctxPct = Math.min(100, (latestInput / Math.max(1, ctxLimit)) * 100);
    const remainingCtx = Math.max(0, ctxLimit - latestInput);
    const barColor = ctxPct >= 85 ? 'var(--dsh-err)' : ctxPct >= 65 ? 'var(--dsh-warn)' : 'var(--dsh-ok)';
    const compactionNodes = (treeData?.nodes ?? []).filter((n) => n.type === 'compaction');
    const latestCompaction = compactionNodes[compactionNodes.length - 1];

    const startIdx = Math.max(0, liveTurns.length - contextLimit);
    const visibleContextRows: Array<{
      turn: (typeof liveTurns)[number];
      turnNumber: number;
      inp: number;
      pct: number;
      delta: number | null;
    }> = [];
    for (let i = liveTurns.length - 1; i >= startIdx; i--) {
      const t = liveTurns[i]!;
      const inp = t.usage?.input ?? 0;
      const prevInp = i > 0 ? (liveTurns[i - 1]?.usage?.input ?? 0) : 0;
      const delta = i > 0 && inp > 0 && prevInp > 0 ? inp - prevInp : null;
      visibleContextRows.push({ turn: t, turnNumber: i + 1, inp, pct: Math.min(100, (inp / Math.max(1, ctxLimit)) * 100), delta });
    }
    const remainingContextRows = startIdx;

    return (
      <div className="space-y-3.5">
        {/* Context Window Gauge */}
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5 min-w-0">
              <Gauge size={13} className="shrink-0 opacity-75" />
              <span className="truncate">上下文窗口</span>
            </span>
            {chat && (
              <button
                type="button"
                onClick={() => sendMessageOrCommand('/compact')}
                className="dsh-key-btn px-2 py-0.5 text-[11px] font-medium shrink-0"
                title="触发会话上下文压缩"
              >
                压缩
              </button>
            )}
          </div>

          <div className="dsh-glass-card rounded-[14px] overflow-hidden text-xs">
            <div className="px-3.5 pt-3 pb-2.5 space-y-2">
              <div className="flex items-baseline justify-between gap-2">
                <span
                  className="text-[20px] font-semibold tabular tracking-tight leading-none"
                  style={{ color: latestInput > 0 ? barColor : 'var(--dsh-text)' }}
                >
                  {ctxPct.toFixed(1)}%
                </span>
                <span className="text-[11px] dsh-text-ter tabular truncate">
                  {fmtNum(latestInput)} / {fmtCtx(ctxLimit)} · 剩 {fmtNum(remainingCtx)}
                </span>
              </div>

              <div className="h-[5px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                <div
                  className="h-full rounded-full dsh-bar-fill"
                  style={{ width: `${Math.max(latestInput > 0 ? 2 : 0, ctxPct)}%`, background: barColor }}
                />
              </div>
            </div>

            <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

            <div className="flex items-stretch text-center">
              {[
                ['当前占用', fmtNum(latestInput)],
                ['窗口上限', fmtCtx(ctxLimit)],
                ['最大输出', activeModelMeta?.maxTokens ? fmtCtx(activeModelMeta.maxTokens) : '跟随模型']
              ].map(([label, val], idx) => (
                <React.Fragment key={label}>
                  {idx > 0 && (
                    <span
                      aria-hidden="true"
                      className="w-[0.5px] h-6 self-center shrink-0"
                      style={{ background: 'var(--dsh-hairline)' }}
                    />
                  )}
                  <div className="flex-1 min-w-0 py-2.5 px-2">
                    <div className="text-[14px] font-semibold tabular tracking-tight leading-tight truncate">{val}</div>
                    <div className="text-[10.5px] dsh-text-ter mt-0.5">{label}</div>
                  </div>
                </React.Fragment>
              ))}
            </div>

            {activeModelMeta && (
              <>
                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                <div className="px-3.5 py-2 flex items-center justify-between text-[11px] dsh-text-ter">
                  <span className="truncate">{activeModelMeta.name}</span>
                  <button
                    type="button"
                    onClick={() => openSettings('model-detail', activeModelMeta.providerId, activeModelMeta.modelId)}
                    className="hover:text-[var(--dsh-text)] transition-colors shrink-0"
                  >
                    调整窗口上限
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Compaction & Cache Summary */}
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
            <span className="font-medium dsh-text-sec">压缩与缓存</span>
            <span className="text-[11px] dsh-text-ter tabular">
              {compactionNodes.length > 0 ? `已压缩 ${compactionNodes.length} 次` : '尚未压缩'}
            </span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden text-xs">
            <div className="flex items-stretch text-center">
              <div className="flex-1 min-w-0 px-3 py-2.5">
                <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">
                  {cacheHitRate !== undefined ? `${cacheHitRate}%` : '—'}
                </div>
                <div className="text-[10.5px] dsh-text-ter mt-0.5">缓存命中率</div>
              </div>
              <span aria-hidden="true" className="w-[0.5px] h-6 self-center shrink-0" style={{ background: 'var(--dsh-hairline)' }} />
              <div className="flex-1 min-w-0 px-3 py-2.5">
                <div className="text-[15px] font-semibold tabular tracking-tight leading-tight">{fmtNum(cacheRead)}</div>
                <div className="text-[10.5px] dsh-text-ter mt-0.5">缓存读取</div>
              </div>
            </div>
            {latestCompaction?.preview && (
              <>
                <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                <div className="px-3.5 py-2 text-[11px] dsh-text-sec leading-relaxed line-clamp-3">
                  最近压缩：{latestCompaction.preview}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Per-turn Context Growth */}
        <div>
          <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
            <span className="font-medium dsh-text-sec">轮次上下文增长</span>
            <span className="text-[11px] dsh-text-ter tabular">{liveTurns.length} 轮</span>
          </div>
          <div className="dsh-glass-card rounded-[14px] overflow-hidden">
            {visibleContextRows.length === 0 ? (
              <div className="px-3.5 py-4 text-center text-xs dsh-text-ter">发起对话后将逐轮展示上下文占用变化</div>
            ) : (
              <div>
                {visibleContextRows.map(({ turn, turnNumber, inp, pct, delta }, idx) => {
                  const rowBarColor = pct >= 85 ? 'var(--dsh-err)' : pct >= 65 ? 'var(--dsh-warn)' : 'var(--dsh-ok)';
                  return (
                    <React.Fragment key={turn.id}>
                      {idx > 0 && <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />}
                      <div className="px-3.5 py-2 space-y-1.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[12px]">
                            <span className="dsh-text-ter mr-1.5 tabular">#{turnNumber}</span>
                            {turn.userText || '消息'}
                          </span>
                          <span className="text-[11px] dsh-text-sec tabular shrink-0 inline-flex items-center gap-1.5">
                            {delta !== null && delta !== 0 && (
                              <span style={{ color: delta > 0 ? 'var(--dsh-text-tertiary)' : 'var(--dsh-ok)' }}>
                                {delta > 0 ? `+${fmtNum(delta)}` : `−${fmtNum(Math.abs(delta))}`}
                              </span>
                            )}
                            <span>{inp > 0 ? `${fmtNum(inp)} (${pct.toFixed(1)}%)` : '—'}</span>
                          </span>
                        </div>
                        {inp > 0 && (
                          <div className="h-[4px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                            <div
                              className="h-full rounded-full dsh-bar-fill"
                              style={{ width: `${Math.max(2, pct)}%`, background: rowBarColor }}
                            />
                          </div>
                        )}
                      </div>
                    </React.Fragment>
                  );
                })}
                {remainingContextRows > 0 && (
                  <>
                    <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                    <button
                      type="button"
                      onClick={() => setContextLimit((n) => n + 40)}
                      className="w-full py-2 text-[11.5px] font-medium dsh-text-sec hover:bg-[var(--dsh-pill-bg)] transition-colors"
                    >
                      显示更早 {Math.min(40, remainingContextRows)} 轮（剩余 {remainingContextRows} 轮）
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ──────────────────────── 6. TOKEN USAGE ────────────────────────
  const usageStartIdx = Math.max(0, liveTurns.length - usageLimit);
  const visibleUsageRows: Array<{ t: (typeof liveTurns)[number]; turnNumber: number }> = [];
  for (let i = liveTurns.length - 1; i >= usageStartIdx; i--) {
    visibleUsageRows.push({ t: liveTurns[i]!, turnNumber: i + 1 });
  }
  const remainingUsageRows = usageStartIdx;

  return (
    <div className="space-y-3.5">
      {/* Compact KPI Card */}
      <div>
        <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
          <span className="font-medium dsh-text-sec inline-flex items-center gap-1.5">
            <Sparkle size={13} className="opacity-75 shrink-0" />
            <span>会话累计用量</span>
          </span>
          {totalCost > 0 && (
            <span className="text-[11px] dsh-text-ter tabular">
              估算 ${totalCost.toFixed(4)}
            </span>
          )}
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <div className="px-3.5 pt-3 pb-2.5 flex items-baseline justify-between gap-2">
            <div>
              <div className="text-[20px] font-semibold tabular tracking-tight leading-none">{fmtNum(totalTokens)}</div>
              <div className="text-[10.5px] dsh-text-ter mt-1">累计总 Token</div>
            </div>
            <div className="text-right">
              <div className="text-[14px] font-medium tabular tracking-tight leading-none">
                {latestTps !== undefined ? (
                  <>
                    {latestTps}
                    <span className="text-[10.5px] font-normal dsh-text-ter ml-0.5">tok/s</span>
                  </>
                ) : (
                  '—'
                )}
              </div>
              <div className="text-[10.5px] dsh-text-ter mt-1">生成速度</div>
            </div>
          </div>

          <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />

          <div className="flex items-stretch text-center">
            {[
              ['输入', fmtNum(totalInput)],
              ['输出', fmtNum(totalOutput)],
              ['缓存读取', fmtNum(cacheRead)],
              ['命中率', cacheHitRate !== undefined ? `${cacheHitRate}%` : '—']
            ].map(([label, val], idx) => (
              <React.Fragment key={label}>
                {idx > 0 && (
                  <span
                    aria-hidden="true"
                    className="w-[0.5px] h-6 self-center shrink-0"
                    style={{ background: 'var(--dsh-hairline)' }}
                  />
                )}
                <div className="flex-1 min-w-0 px-1.5 py-2.5">
                  <div className="text-[13px] font-medium tabular tracking-tight leading-tight truncate">{val}</div>
                  <div className="text-[10.5px] dsh-text-ter mt-0.5">{label}</div>
                </div>
              </React.Fragment>
            ))}
          </div>
        </div>
      </div>

      {/* Per-turn breakdown */}
      <div>
        <div className="px-1.5 pb-1.5 flex items-center justify-between text-[11.5px]">
          <span className="font-medium dsh-text-sec">分轮次明细</span>
          <span className="text-[11px] dsh-text-ter tabular">{liveTurns.length} 轮</span>
        </div>
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {visibleUsageRows.length === 0 ? (
            <div className="px-3.5 py-4 text-center text-xs dsh-text-ter">发起对话后将逐轮统计 Token 消耗</div>
          ) : (
            <div>
              {visibleUsageRows.map(({ t, turnNumber }, idx) => {
                const inp = t.usage?.input ?? 0;
                const out = t.usage?.output ?? 0;
                const sum = inp + out;
                const pct = sum > 0 ? Math.max(4, (sum / maxTurnTok) * 100) : 0;
                return (
                  <React.Fragment key={t.id}>
                    {idx > 0 && <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />}
                    <div className="px-3.5 py-2 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px]">
                          <span className="dsh-text-ter mr-1.5 tabular">#{turnNumber}</span>
                          {t.userText || '消息'}
                        </span>
                        <span className="text-[11px] dsh-text-sec tabular shrink-0">
                          {sum > 0 ? `${fmtNum(inp)} · ${fmtNum(out)}` : t.stats || '—'}
                        </span>
                      </div>
                      {pct > 0 && (
                        <div className="h-[4px] rounded-full overflow-hidden" style={{ background: 'var(--dsh-pill-bg)' }}>
                          <div
                            className="h-full rounded-full dsh-bar-fill"
                            style={{ width: `${pct}%`, background: 'var(--dsh-accent)', opacity: 0.55 }}
                          />
                        </div>
                      )}
                    </div>
                  </React.Fragment>
                );
              })}
              {remainingUsageRows > 0 && (
                <>
                  <div className="mx-3.5 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                  <button
                    type="button"
                    onClick={() => setUsageLimit((n) => n + 40)}
                    className="w-full py-2 text-[11.5px] font-medium dsh-text-sec hover:bg-[var(--dsh-pill-bg)] transition-colors"
                  >
                    显示更早 {Math.min(40, remainingUsageRows)} 轮（剩余 {remainingUsageRows} 轮）
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
