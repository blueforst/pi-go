import { AttachmentPicker, AttachmentTray, DropHint, UserMessage } from './composer/Attachments';
import { useAttachmentComposer } from './composer/useAttachmentComposer';
import { useHostInfo } from '../store/useAppFields';
import { Collapse } from './ui/Collapse';
import { restoreComposerDraft, useComposerDraft } from '../store/composerDrafts';
import { selectActiveChat, selectWorkspace } from '../store/sessionSelectors';
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowCircleDown,
  ArrowCircleUp,
  ArrowCounterClockwise,
  ArrowDown,
  ArrowUUpLeft,
  ArrowUp,
  Bug,
  CaretDown,
  CaretRight,
  ChartBar,
  Check,
  CheckCircle,
  Compass,
  Copy,
  DotsThree,
  FilePlus,
  FileText,
  FolderSimple,
  GitBranch,
  GitDiff,
  GitFork,
  Lightbulb,
  List,
  PencilSimple,
  SidebarSimple,
  Sparkle,
  Stop,
  TerminalWindow,
  TestTube,
  WarningCircle,
  X
} from '@phosphor-icons/react';
import { useShallow } from 'zustand/react/shallow';
import { attachmentSummary, clampThinkingLevel } from '@pi-go/protocol';
import type { AdaptiveLayoutPlan } from '../lib/layout';
import { pluginRegistry } from '../lib/plugins';
import type { ChatStep, ChatTurn } from '../store/types';
import { BUILTIN_SLASH_COMMANDS } from '../lib/commands';
import { THINKING_LABELS } from '../store/modelSelection';
import { useAppStore } from '../store/useAppStore';
import {
  captureVisibleTurnAnchor,
  createTurnObserver,
  historyPrefetchTriggerPx,
  restoreVisibleTurnAnchor,
  type VisibleTurnAnchor
} from './turnVisibility';
import { AssistantMarkdown } from './AssistantMarkdown';
import { ToolStepDetail } from './ToolStepDetail';
import { PiGoLogo } from './PiGoLogo';

const STEP_LABELS: Record<ChatStep['kind'], string> = {
  read: '读取',
  edit: '编辑',
  run: '运行',
  think: '思考'
};

const INITIAL_RENDER_WINDOW = 60;
const RENDER_WINDOW_STEP = 40;
const INITIAL_STEP_WINDOW = 24;
const STEP_WINDOW_STEP = 30;

function renderStepIcon(kind: ChatStep['kind']) {
  if (kind === 'read') return <FileText size={15} style={{ color: 'var(--dsh-accent)' }} />;
  if (kind === 'edit') return <PencilSimple size={15} style={{ color: 'var(--dsh-warn)' }} />;
  if (kind === 'run') return <TerminalWindow size={15} className="dsh-text-sec" />;
  return <Lightbulb size={15} style={{ color: 'var(--dsh-brand-blue)' }} />;
}

function greeting(): string {
  const h = new Date().getHours();
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 13) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function CopyableCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      className="rounded-[10px] pl-2.5 pr-1 py-1 flex items-start gap-1.5"
      style={{ background: 'var(--dsh-inline-bg)', color: 'var(--dsh-text)' }}
    >
      <code className="flex-1 min-w-0 py-[3px] font-mono text-[11px] leading-[1.5] break-all select-text">
        <span className="dsh-cmd-prompt">$</span>
        {command}
      </code>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(command).catch(() => {});
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        }}
        className="dsh-code-btn shrink-0"
        style={{ color: copied ? 'var(--dsh-ok)' : undefined }}
        title="复制命令"
        aria-label="复制命令"
      >
        {copied ? <Check size={14} weight="bold" className="dsh-check-pop" /> : <Copy size={14} />}
      </button>
    </div>
  );
}

interface ChatTurnRowProps {
  observe: ReturnType<typeof createTurnObserver>;
  chatId: string;
  turn: ChatTurn;
  turnRunning: boolean;
  foldCompletedSteps: boolean;
  replyFontClass: string;
  onOpenChanges: () => void;
  onOpenTrajectory: () => void;
  onOpenUsage: () => void;
  onRecallTurn: (turn: ChatTurn) => void;
  onRegenerateTurn: (turn: ChatTurn) => void;
  onForkTurn: (turn: ChatTurn) => void;
  onShowToast: (msg: string) => void;
}

const ChatTurnRow = memo(function ChatTurnRow({
  observe,
  chatId,
  turn,
  turnRunning,
  foldCompletedSteps,
  replyFontClass,
  onOpenChanges,
  onOpenTrajectory,
  onOpenUsage,
  onRecallTurn,
  onRegenerateTurn,
  onForkTurn,
  onShowToast
}: ChatTurnRowProps) {
  const row = useRef<HTMLDivElement>(null);
  const [hiddenHeight, setHiddenHeight] = useState<number | null>(null);
  useEffect(() => {
    if (turnRunning || !row.current) {
      setHiddenHeight(null);
      return;
    }
    return observe(row.current, setHiddenHeight);
  }, [observe, turnRunning]);

  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [thinkingMounted, setThinkingMounted] = useState(false);
  const [traceOverride, setTraceOverride] = useState<boolean | null>(null);
  const [traceMounted, setTraceMounted] = useState(() => turnRunning || !foldCompletedSteps);
  const [stepWindow, setStepWindow] = useState(INITIAL_STEP_WINDOW);
  const [openSteps, setOpenSteps] = useState<Record<number, boolean>>({});
  const [mountedSteps, setMountedSteps] = useState<Record<number, boolean>>({});
  const [copied, setCopied] = useState(false);
  const [userCopied, setUserCopied] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMoreOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  const traceOpen = traceOverride ?? !foldCompletedSteps;
  const shouldShowTrace = turnRunning || traceOpen;
  useEffect(() => {
    if (shouldShowTrace && !traceMounted) setTraceMounted(true);
  }, [shouldShowTrace, traceMounted]);

  const hasProcessBlock = Boolean(turn.thinking || turn.steps.length > 0);
  const { totalAdd, totalDel } = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const f of turn.changedFiles) {
      add += parseInt(f.add.replace('+', ''), 10) || 0;
      del += parseInt(f.del.replace('-', ''), 10) || 0;
    }
    return { totalAdd: add, totalDel: del };
  }, [turn.changedFiles]);

  if (!turnRunning && hiddenHeight !== null) {
    return <div ref={row} data-turn-id={turn.id} aria-hidden="true" style={{ height: hiddenHeight }} />;
  }
  const hiddenStepCount = Math.max(0, turn.steps.length - stepWindow);
  const visibleSteps = hiddenStepCount > 0 ? turn.steps.slice(hiddenStepCount) : turn.steps;

  return (
    <div ref={row} data-turn-id={turn.id} className="space-y-2 min-w-0 dsh-turn-enter">
      {turn.userText && (
        <div className="group/user flex flex-col items-end gap-1">
          <div className="dsh-user-bubble rounded-[16px] rounded-br-[5px] px-3 py-1.5 text-[14px] max-w-[85%] sm:max-w-[78%] leading-[1.55] whitespace-pre-wrap break-words select-text">
            <UserMessage message={turn.userText} />
          </div>
          <div className="flex items-center gap-0.5 mr-0.5 opacity-75 sm:opacity-0 sm:group-hover/user:opacity-100 focus-within:opacity-100 transition-opacity">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(attachmentSummary(turn.userText)).catch(() => {});
                setUserCopied(true);
                window.setTimeout(() => setUserCopied(false), 1400);
              }}
              className="dsh-act-btn"
              style={{ color: userCopied ? 'var(--dsh-ok)' : undefined }}
              title="复制消息"
              aria-label="复制消息"
            >
              {userCopied ? <Check size={13} weight="bold" /> : <Copy size={13} />}
            </button>
            <button
              type="button"
              onClick={() => onRecallTurn(turn)}
              className="dsh-act-btn"
              title="撤回并编辑"
              aria-label="撤回并编辑"
            >
              <ArrowUUpLeft size={13} />
            </button>
            <button
              type="button"
              onClick={() => onForkTurn(turn)}
              className="dsh-act-btn"
              title="从此处分叉新对话"
              aria-label="从此处分叉新对话"
            >
              <GitFork size={13} />
            </button>
          </div>
        </div>
      )}

      <div className="space-y-1.5 min-w-0">
        {hasProcessBlock && (
          <div className="space-y-0.5 min-w-0">
            {turn.thinking && (
              <div>
                <button
                  type="button"
                  onClick={() => {
                    setThinkingMounted(true);
                    setThinkingOpen((v) => !v);
                  }}
                  className="dsh-stream-row inline-flex items-center gap-1.5 text-left"
                >
                  <span className="w-5 h-5 flex items-center justify-center shrink-0">
                    <Lightbulb
                      size={14}
                      style={{ color: turnRunning ? 'var(--dsh-brand-blue)' : 'var(--dsh-text-tertiary)' }}
                    />
                  </span>
                  <span className={`text-[12.5px] font-medium ${turnRunning && !turn.reply ? 'dsh-shimmer-text' : 'dsh-text-sec'}`}>
                    {turnRunning && !turn.reply ? '思考中…' : `已思考${turn.thinkingDuration ? ` · ${turn.thinkingDuration}` : ''}`}
                  </span>
                  <CaretRight size={13} className={`dsh-text-ter dsh-chevron shrink-0 ${thinkingOpen ? 'rotate-90' : ''}`} />
                </button>
                {thinkingMounted && (
                  <Collapse open={thinkingOpen}>
                    <div className="dsh-stream-guide pt-0.5 pb-1.5">
                      <div className="text-[12.5px] dsh-text-sec leading-relaxed select-text whitespace-pre-wrap break-words">
                        {turn.thinking}
                      </div>
                    </div>
                  </Collapse>
                )}
              </div>
            )}

            {!turnRunning && turn.steps.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => {
                    setTraceMounted(true);
                    setTraceOverride((cur) => !(cur ?? !foldCompletedSteps));
                  }}
                  className="dsh-stream-row inline-flex items-center gap-1.5 text-left"
                >
                  <span className="w-5 h-5 flex items-center justify-center shrink-0">
                    <CheckCircle size={14} style={{ color: 'var(--dsh-ok)' }} />
                  </span>
                  <span className="text-[12.5px] dsh-text-sec">已完成 · {turn.steps.length} 步</span>
                  <CaretRight size={13} className={`dsh-text-ter dsh-chevron shrink-0 ${traceOpen ? 'rotate-90' : ''}`} />
                </button>
              </div>
            )}

            {turn.steps.length > 0 && traceMounted && (
              <Collapse open={shouldShowTrace} contentClassName="space-y-0.5">
                {hiddenStepCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setStepWindow((w) => w + STEP_WINDOW_STEP)}
                    className="dsh-stream-row inline-flex items-center gap-1.5 text-left text-[11.5px] font-medium"
                    style={{ color: 'var(--dsh-accent)' }}
                  >
                    <span className="w-5 h-5 flex items-center justify-center shrink-0">
                      <ArrowUp size={12} />
                    </span>
                    <span>
                      展开更早 {Math.min(STEP_WINDOW_STEP, hiddenStepCount)} 步（上方还有 {hiddenStepCount} 步）
                    </span>
                  </button>
                )}
                <div className="dsh-step-list space-y-0.5">
                {visibleSteps.map((st, offset) => {
                  const idx = hiddenStepCount + offset;
                  const key = `${chatId}:${turn.id}:${idx}`;
                  const open = Boolean(openSteps[idx]);
                  const detailMounted = Boolean(mountedSteps[idx]);
                  const [addPart, delPart] = (st.diff ?? '').split(' ');
                  return (
                    <div key={key} className="dsh-step-item min-w-0">
                      <button
                        type="button"
                        onClick={() => {
                          setMountedSteps((m) => (m[idx] ? m : { ...m, [idx]: true }));
                          setOpenSteps((m) => ({ ...m, [idx]: !m[idx] }));
                        }}
                        aria-expanded={st.detail ? open : undefined}
                        className="dsh-stream-row w-full flex items-center justify-between gap-2 text-left"
                      >
                        <div className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span className="w-5 h-5 flex items-center justify-center shrink-0">
                            {st.isError ? <WarningCircle size={15} style={{ color: 'var(--dsh-err)' }} /> : renderStepIcon(st.kind)}
                          </span>
                          <span className="text-[12.5px] dsh-text-sec shrink-0">{STEP_LABELS[st.kind]}</span>
                          <span className="text-[11.5px] dsh-text-ter font-mono truncate">{st.text}</span>
                        </div>
                        <span className="flex items-center gap-1.5 shrink-0">
                          {st.running ? (
                            <span className="quiet-arc shrink-0" />
                          ) : st.diff ? (
                            <span className="text-[11.5px] font-mono tabular">
                              <span style={{ color: 'var(--dsh-ok)' }}>{addPart}</span>
                              {delPart && delPart !== '-0' && (
                                <span style={{ color: 'var(--dsh-err)' }} className="ml-1">{delPart.replace('-', '−')}</span>
                              )}
                            </span>
                          ) : !st.running && typeof st.durationMs === 'number' && st.durationMs >= 1000 ? (
                            <span className="text-[10.5px] tabular dsh-text-ter">{(st.durationMs / 1000).toFixed(1)}s</span>
                          ) : null}
                          {st.detail && (
                            <CaretRight size={11} className={`dsh-text-ter dsh-chevron opacity-60 ${open ? 'rotate-90' : ''}`} />
                          )}
                        </span>
                      </button>
                      {st.detail && detailMounted && (
                        <Collapse open={open}>
                          <ToolStepDetail step={st} />
                        </Collapse>
                      )}
                    </div>
                  );
                })}
                </div>
              </Collapse>
            )}
          </div>
        )}

        {turnRunning && !turn.reply && !turn.thinking && turn.steps.length === 0 && (
          <div className="flex items-center gap-2 py-0.5 text-[12.5px]">
            <span className="quiet-arc" />
            <span className="dsh-shimmer-text font-medium">思考中…</span>
          </div>
        )}

        {turn.reply && (
          <div className="min-w-0">
            <AssistantMarkdown text={turn.reply} streaming={turnRunning} fontSizeClass={replyFontClass} />
          </div>
        )}

        {turn.changedFiles.length > 0 && (
          <div className="dsh-glass-card rounded-[14px] overflow-hidden mt-2">
            <div className="px-3 pt-2.5 pb-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-6 h-6 rounded-[8px] flex items-center justify-center shrink-0" style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}>
                  <GitDiff size={14} weight="bold" />
                </span>
                <span className="text-[12.5px] font-semibold truncate">改动了 {turn.changedFiles.length} 个文件</span>
              </div>
              <span className="text-[11.5px] font-mono tabular shrink-0">
                <span style={{ color: 'var(--dsh-ok)' }}>+{totalAdd}</span>
                {totalDel > 0 && <span style={{ color: 'var(--dsh-err)' }} className="ml-1.5">−{totalDel}</span>}
              </span>
            </div>
            <div className="pb-0.5">
              {turn.changedFiles.map((f) => (
                <button
                  key={f.path}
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
                    <span className="text-[12.5px] font-medium truncate shrink-0">{f.name}</span>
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
        )}

        {!turnRunning && turn.reply && (
          <div className="flex items-center justify-between gap-2 pt-0.5 -ml-1">
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(turn.reply).catch(() => {});
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1400);
                }}
                className="dsh-act-btn"
                style={{ color: copied ? 'var(--dsh-ok)' : undefined }}
                title="复制回答"
                aria-label="复制回答"
              >
                {copied ? <Check size={14} weight="bold" /> : <Copy size={14} />}
              </button>
              {turn.userText && (
                <button
                  type="button"
                  onClick={() => onForkTurn(turn)}
                  className="dsh-act-btn"
                  title="从此处分叉新对话"
                  aria-label="从此处分叉新对话"
                >
                  <GitFork size={14} />
                </button>
              )}
              {turn.userText && (
                <button
                  type="button"
                  onClick={() => onRegenerateTurn(turn)}
                  className="dsh-act-btn"
                  title="重新回答"
                  aria-label="重新回答"
                >
                  <ArrowCounterClockwise size={14} />
                </button>
              )}
              <div ref={moreMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setMoreOpen((v) => !v)}
                  className="dsh-act-btn"
                  style={moreOpen ? { background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-primary)' } : undefined}
                  title="更多操作"
                  aria-label="更多操作"
                  aria-expanded={moreOpen}
                >
                  <DotsThree size={16} weight="bold" />
                </button>
                {moreOpen && (
                  <div
                    role="menu"
                    className="absolute left-0 bottom-full mb-1.5 z-30 min-w-[176px] dsh-composer rounded-[13px] p-1 space-y-0.5"
                    style={{ background: 'var(--dsh-popover-bg)', boxShadow: 'var(--dsh-popover-shadow)' }}
                  >
                    {turn.userText && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onRecallTurn(turn);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                      >
                        <ArrowUUpLeft size={13} className="dsh-text-sec shrink-0" />
                        <span>撤回并编辑提问</span>
                      </button>
                    )}
                    {turn.userText && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onForkTurn(turn);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                      >
                        <GitFork size={13} className="dsh-text-sec shrink-0" />
                        <span>从此处分叉新对话</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        const full = turn.userText
                          ? `User:\n${attachmentSummary(turn.userText)}\n\nAssistant:\n${turn.reply}`
                          : turn.reply;
                        void navigator.clipboard?.writeText(full).catch(() => {});
                        onShowToast('已复制本轮问答');
                      }}
                      className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                    >
                      <Copy size={13} className="dsh-text-sec shrink-0" />
                      <span>复制问答全文</span>
                    </button>
                    {turn.thinking && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          void navigator.clipboard?.writeText(turn.thinking || '').catch(() => {});
                          onShowToast('已复制思考过程');
                        }}
                        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                      >
                        <Lightbulb size={13} className="dsh-text-sec shrink-0" />
                        <span>复制思考过程</span>
                      </button>
                    )}
                    {(turn.steps.length > 0 || turn.changedFiles.length > 0 || Boolean(turn.stats)) && (
                      <div className="my-0.5 dsh-hair-t" />
                    )}
                    {turn.steps.length > 0 && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onOpenTrajectory();
                        }}
                        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                      >
                        <Sparkle size={13} className="dsh-text-sec shrink-0" />
                        <span>查看执行轨迹</span>
                      </button>
                    )}
                    {turn.changedFiles.length > 0 && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onOpenChanges();
                        }}
                        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                      >
                        <GitDiff size={13} className="dsh-text-sec shrink-0" />
                        <span>查看代码改动</span>
                      </button>
                    )}
                    {turn.stats && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          onOpenUsage();
                        }}
                        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors"
                      >
                        <ChartBar size={13} className="dsh-text-sec shrink-0" />
                        <span>查看用量详情</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
            {turn.stats && (
              <button
                type="button"
                onClick={onOpenUsage}
                className="px-1.5 py-0.5 rounded-md text-[11px] dsh-text-ter tabular flex items-center gap-0.5 hover:bg-[var(--dsh-pill-bg)]"
              >
                <span className="truncate">{turn.stats}</span>
                <CaretRight size={11} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

// A text delta replaces only the final turn. Avoid constructing a new
// React element per loaded history row on every frame of a long response.
type RowOptions = Omit<ChatTurnRowProps, 'turn' | 'turnRunning'>;
const CompletedTurns = memo(function CompletedTurns({ turns, options }: {
  turns: ChatTurn[];
  options: RowOptions;
}) {
  return turns.slice(0, -1).map(turn => (
    <ChatTurnRow key={turn.id} {...options} turn={turn} turnRunning={false} />
  ));
}, (prev, next) => {
  if (prev.options !== next.options || prev.turns.length !== next.turns.length) return false;
  for (let i = 0; i < prev.turns.length - 1; i++) {
    if (prev.turns[i] !== next.turns[i]) return false;
  }
  return true;
});

export function ChatPane({
  plan,
  onToggleLeft,
  onToggleRight
}: {
  plan: AdaptiveLayoutPlan;
  onToggleLeft: () => void;
  onToggleRight: () => void;
}) {
  const {
    connectedHostId,
    blankWsId,
    hostCommands,
    providers,
    activeModelKey,
    activeThinking,
    steerMode,
    chatFontSize,
    foldCompletedSteps,
    setBlankWsId,
    selectModel,
    loadOlderTurns,
    loadNewerTurns,
    jumpToLatestTurns,
    sendMessageOrCommand,
    abortActiveChat,
    rewindTurn,
    forkFromTurn,
    openSettings,
    setRightOpen,
    setRightView,
    setRightExpanded,
    setDetailTab,
    setActiveSheet,
    showToast
  } = useAppStore(
    useShallow((s) => ({
      connectedHostId: s.connectedHostId,
      blankWsId: s.blankWsId,
      hostCommands: s.hostCommands,
      providers: s.providers,
      activeModelKey: s.activeModelKey,
      activeThinking: s.activeThinking,
      steerMode: s.steerMode,
      chatFontSize: s.chatFontSize,
      foldCompletedSteps: s.foldCompletedSteps,
      setBlankWsId: s.setBlankWsId,
      selectModel: s.selectModel,
      loadOlderTurns: s.loadOlderTurns,
      loadNewerTurns: s.loadNewerTurns,
      jumpToLatestTurns: s.jumpToLatestTurns,
      sendMessageOrCommand: s.sendMessageOrCommand,
      abortActiveChat: s.abortActiveChat,
      rewindTurn: s.rewindTurn,
      forkFromTurn: s.forkFromTurn,
      openSettings: s.openSettings,
      setRightOpen: s.setRightOpen,
      setRightView: s.setRightView,
      setRightExpanded: s.setRightExpanded,
      setDetailTab: s.setDetailTab,
      setActiveSheet: s.setActiveSheet,
      showToast: s.showToast
    }))
  );

  const host = useHostInfo();
  const isLiveConnected = Boolean(host && connectedHostId === host.id);
  const chat = useAppStore(selectActiveChat);
  const ws = selectWorkspace(host, chat?.wsId ?? blankWsId);

  const [inputText, setInputText] = useComposerDraft(host?.id ?? '', chat?.id ?? null);
  const attachments = useAttachmentComposer({
    hostId: host?.id ?? '', chatId: chat?.id ?? null, workspaceId: ws?.id ?? ''
  }, Boolean(chat?.createFailed));
  const hasAttachments = attachments.files.length > 0;
  const uploading = Boolean(attachments.progress);
  const composerRef = useRef<HTMLDivElement>(null);
  const [modelPopOpen, setModelPopOpen] = useState(false);
  const [wsPopOpen, setWsPopOpen] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [renderWindow, setRenderWindow] = useState(INITIAL_RENDER_WINDOW);
  const [turnActionConfirm, setTurnActionConfirm] = useState<{
    mode: 'recall' | 'regenerate';
    turnId: string;
    userText: string;
    laterTurnCount: number;
    busy: boolean;
  } | null>(null);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const observe = useMemo(createTurnObserver, []);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const readingAnchorRef = useRef<VisibleTurnAnchor | null>(null);
  const prevWindowEdgesRef = useRef<{ chatId: string; firstId: string; lastId: string }>({
    chatId: '',
    firstId: '',
    lastId: ''
  });
  const lastScrollTopRef = useRef(0);
  const suppressScrollTriggerRef = useRef(false);
  const jumpToBottomPendingRef = useRef(false);
  const modelPopRef = useRef<HTMLDivElement>(null);
  const wsPopRef = useRef<HTMLDivElement>(null);
  const slashListRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeSheet = useAppStore((s) => s.activeSheet);
  const pendingDraftRestore = useAppStore((s) => s.pendingDraftRestore);
  const clearPendingDraftRestore = useAppStore((s) => s.clearPendingDraftRestore);
  const clientUpdate = useAppStore((s) => s.clientUpdate);
  const applyClientUpdate = useAppStore((s) => s.applyClientUpdate);

  useEffect(() => {
    setTurnActionConfirm(null);
  }, [host?.id, chat?.id]);

  useEffect(() => {
    if (!turnActionConfirm) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !turnActionConfirm.busy) {
        e.preventDefault();
        setTurnActionConfirm(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [turnActionConfirm]);

  useEffect(() => {
    if (!pendingDraftRestore) return;
    const { hostId, chatId, text, force, focus } = pendingDraftRestore;
    restoreComposerDraft(hostId, chatId, text, force);
    clearPendingDraftRestore();
    if (focus) {
      requestAnimationFrame(() => {
        const state = useAppStore.getState();
        if (state.activeHostId !== hostId || state.activeChatId !== chatId) return;
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      });
    }
  }, [pendingDraftRestore, clearPendingDraftRestore]);

  // Model popover: Escape / outside click / any sheet opening closes it
  useEffect(() => {
    if (!modelPopOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setModelPopOpen(false);
    };
    const onPointer = (e: PointerEvent) => {
      if (modelPopRef.current && !modelPopRef.current.contains(e.target as Node)) setModelPopOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [modelPopOpen]);

  // Blank-chat workspace selector popover: Escape / outside click closes it
  useEffect(() => {
    if (!wsPopOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWsPopOpen(false);
    };
    const onPointer = (e: PointerEvent) => {
      if (wsPopRef.current && !wsPopRef.current.contains(e.target as Node)) setWsPopOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [wsPopOpen]);

  useEffect(() => {
    if (activeSheet) {
      setModelPopOpen(false);
      setWsPopOpen(false);
    }
  }, [activeSheet]);

  const pinnedModels = useMemo(
    () =>
      providers.flatMap((p) =>
        p.authType === 'none'
          ? []
          : p.models
              .filter((m) => m.pinned)
              .map((m) => ({
                key: `${p.id}/${m.id}`,
                providerName: p.name,
                ...m
              }))
      ),
    [providers]
  );

  const currentModelObj = useMemo(() => {
    const all = providers.flatMap((p) =>
      p.models.map((m) => ({ key: `${p.id}/${m.id}`, providerName: p.name, ...m }))
    );
    return all.find((x) => x.key === activeModelKey) ?? pinnedModels[0] ?? all[0];
  }, [providers, activeModelKey, pinnedModels]);

  const allCommands = useMemo(() => {
    const seen = new Set<string>();
    const merged = [...BUILTIN_SLASH_COMMANDS, ...hostCommands, ...pluginRegistry.getComposerCommands()];
    return merged.filter((c) => {
      if (seen.has(c.name)) return false;
      seen.add(c.name);
      return true;
    });
  }, [hostCommands]);

  const slashQuery =
    !hasAttachments && inputText.startsWith('/') && !inputText.includes(' ') && !inputText.includes('\n')
      ? inputText.toLowerCase()
      : null;
  const slashMatches = useMemo(() => {
    if (slashQuery === null) return [];
    return allCommands.filter(
      (c) => c.name.toLowerCase().includes(slashQuery) || c.description.toLowerCase().includes(slashQuery.slice(1))
    );
  }, [slashQuery, allCommands]);
  const lastSlashMatchesRef = useRef(slashMatches);
  if (slashMatches.length > 0) lastSlashMatchesRef.current = slashMatches;
  const slashDisplayMatches = slashMatches.length > 0 ? slashMatches : lastSlashMatchesRef.current;

  // Keep selected slash command visible inside popover when navigating with ArrowUp/ArrowDown
  useEffect(() => {
    if (slashMatches.length === 0) return;
    if (slashIdx >= slashMatches.length) {
      setSlashIdx(0);
      return;
    }
    const container = slashListRef.current;
    const item = slashItemRefs.current[slashIdx];
    if (!container || !item) return;
    if (slashIdx === 0) {
      container.scrollTop = 0;
      return;
    }
    const pad = 6;
    const itemTop = item.offsetTop;
    const itemBottom = itemTop + item.offsetHeight;
    if (itemTop - pad < container.scrollTop) {
      container.scrollTop = Math.max(0, itemTop - pad);
    } else if (itemBottom + pad > container.scrollTop + container.clientHeight) {
      container.scrollTop = itemBottom + pad - container.clientHeight;
    }
  }, [slashIdx, slashMatches.length]);

  const isRunning = chat?.status === 'running';
  const showStop = Boolean(isRunning && !inputText.trim() && !hasAttachments);
  const replyFontClass =
    chatFontSize === 'compact' ? 'text-[13.5px]' : chatFontSize === 'large' ? 'text-[16.5px]' : 'text-[15px]';

  // Auto-resize composer textarea cleanly (1 line -> up to 160px)
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (!inputText) {
      el.style.overflowY = 'hidden';
      return;
    }
    const next = Math.min(el.scrollHeight, 160);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden';
  }, [inputText]);

  // Keep the latest reply above the floating composer as attachments or
  // multiline text change its height, without moving a reader up the history.
  useLayoutEffect(() => {
    const bar = composerRef.current;
    const scroller = scrollRef.current;
    if (!bar || !scroller || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      scroller.style.paddingBottom = `${Math.max(112, bar.offsetHeight + 36)}px`;
      if (pinnedToBottomRef.current && !chat?.hasNewerTurns && chat) {
        scroller.scrollTop = scroller.scrollHeight;
        lastScrollTopRef.current = scroller.scrollTop;
      }
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [chat?.id, chat?.hasNewerTurns]);

  const allTurns = chat?.turns ?? [];
  const hasNewerTurns = Boolean(chat?.hasNewerTurns);
  const hiddenLocalTurns = hasNewerTurns ? 0 : Math.max(0, allTurns.length - renderWindow);
  const visibleTurns = useMemo(
    () => (hiddenLocalTurns > 0 ? allTurns.slice(hiddenLocalTurns) : allTurns),
    [allTurns, hiddenLocalTurns]
  );
  const firstVisibleTurnId = visibleTurns[0]?.id ?? '';
  const tailVisibleTurn = visibleTurns[visibleTurns.length - 1];
  const lastVisibleTurnId = tailVisibleTurn?.id ?? '';
  const tailTurnRunning = Boolean(
    isRunning && !chat?.awaitingRemoteTurn && !hasNewerTurns && tailVisibleTurn && tailVisibleTurn.id === allTurns[allTurns.length - 1]?.id
  );
  const hasMoreAbove = hiddenLocalTurns > 0 || Boolean(chat?.hasOlderTurns);

  const handleLoadOlder = useCallback(() => {
    if (!chat) return;
    const el = scrollRef.current;
    if (el) {
      const anchor = captureVisibleTurnAnchor(el);
      if (anchor) readingAnchorRef.current = anchor;
    }
    if (hiddenLocalTurns > 0) {
      setRenderWindow((w) => w + RENDER_WINDOW_STEP);
      return;
    }
    if (chat.hasOlderTurns && !chat.loadingOlderTurns && !chat.loadingNewerTurns) {
      setRenderWindow((w) => Math.max(w + RENDER_WINDOW_STEP, allTurns.length + RENDER_WINDOW_STEP));
      void loadOlderTurns(chat.id);
    }
  }, [allTurns.length, chat, hiddenLocalTurns, loadOlderTurns]);

  const handleLoadNewer = useCallback(() => {
    if (!chat || !chat.hasNewerTurns || chat.loadingNewerTurns || chat.loadingOlderTurns) return;
    const el = scrollRef.current;
    if (el) {
      const anchor = captureVisibleTurnAnchor(el);
      if (anchor) readingAnchorRef.current = anchor;
    }
    void loadNewerTurns(chat.id);
  }, [chat, loadNewerTurns]);

  // Preserve exact visual reading anchor across bidirectional prepends, appends,
  // and opposite-end memory reclamation (ZCode / DeepSeek Harness pattern).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const chatId = chat?.id ?? '';
    const prev = prevWindowEdgesRef.current;
    prevWindowEdgesRef.current = { chatId, firstId: firstVisibleTurnId, lastId: lastVisibleTurnId };
    if (!el || !chatId || prev.chatId !== chatId) return;

    if (jumpToBottomPendingRef.current && !hasNewerTurns) {
      jumpToBottomPendingRef.current = false;
      readingAnchorRef.current = null;
      pinnedToBottomRef.current = true;
      setShowScrollBottom(false);
      const before = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      if (Math.abs(el.scrollTop - before) >= 0.5) {
        suppressScrollTriggerRef.current = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            suppressScrollTriggerRef.current = false;
          });
        }
      }
      return;
    }

    if (firstVisibleTurnId && prev.firstId && firstVisibleTurnId !== prev.firstId && readingAnchorRef.current) {
      const before = el.scrollTop;
      restoreVisibleTurnAnchor(el, readingAnchorRef.current);
      lastScrollTopRef.current = el.scrollTop;
      if (Math.abs(el.scrollTop - before) >= 0.5) {
        suppressScrollTriggerRef.current = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            suppressScrollTriggerRef.current = false;
          });
        }
      }
    }
  }, [chat?.id, firstVisibleTurnId, lastVisibleTurnId, visibleTurns.length, hasNewerTurns]);

  // Keep stream scrolled to bottom (rAF-coalesced) when pinned at the real live tail
  const lastTurn = allTurns[allTurns.length - 1];
  const streamSignature = `${chat?.id ?? ''}:${lastTurn?.id ?? ''}:${lastTurn?.reply.length ?? 0}:${lastTurn?.thinking?.length ?? 0}:${lastTurn?.steps.length ?? 0}:${chat?.queuedMsg ?? ''}`;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !chat || hasNewerTurns || !pinnedToBottomRef.current) return;
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current);
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (scrollRef.current && pinnedToBottomRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
          lastScrollTopRef.current = scrollRef.current.scrollTop;
        }
      });
    } else {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
    return () => {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, [streamSignature, chat?.id, hasNewerTurns]);

  useEffect(() => {
    if (hasNewerTurns) {
      pinnedToBottomRef.current = false;
      setShowScrollBottom(true);
    }
  }, [hasNewerTurns]);

  useEffect(() => {
    pinnedToBottomRef.current = !hasNewerTurns;
    readingAnchorRef.current = null;
    jumpToBottomPendingRef.current = false;
    suppressScrollTriggerRef.current = false;
    setShowScrollBottom(hasNewerTurns);
    setRenderWindow(INITIAL_RENDER_WINDOW);
    const el = scrollRef.current;
    if (el && !hasNewerTurns) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  }, [host?.id, chat?.id]);

  const handleStreamScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (suppressScrollTriggerRef.current) {
      suppressScrollTriggerRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    const curTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = curTop;

    const distanceFromBottom = el.scrollHeight - curTop - el.clientHeight;
    const isNearBottom = !hasNewerTurns && distanceFromBottom < 80;
    pinnedToBottomRef.current = isNearBottom;
    setShowScrollBottom(Boolean(chat) && (!isNearBottom || hasNewerTurns));

    if (!isNearBottom) {
      const anchor = captureVisibleTurnAnchor(el);
      if (anchor) readingAnchorRef.current = anchor;
    } else {
      readingAnchorRef.current = null;
    }

    if (!chat) return;
    const prefetchPx = historyPrefetchTriggerPx(el.clientHeight);
    const scrollingUp = curTop < prevTop;
    const scrollingDown = curTop > prevTop;

    if (
      (scrollingUp || curTop < 100) &&
      curTop < prefetchPx &&
      hasMoreAbove &&
      !chat.loadingOlderTurns &&
      !chat.loadingNewerTurns
    ) {
      handleLoadOlder();
    } else if (
      (scrollingDown || distanceFromBottom < 120) &&
      distanceFromBottom < prefetchPx &&
      hasNewerTurns &&
      !chat.loadingNewerTurns &&
      !chat.loadingOlderTurns
    ) {
      handleLoadNewer();
    }
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (chat?.hasNewerTurns) {
      jumpToBottomPendingRef.current = true;
      pinnedToBottomRef.current = true;
      setRenderWindow(INITIAL_RENDER_WINDOW);
      void jumpToLatestTurns(chat.id);
      return;
    }
    pinnedToBottomRef.current = true;
    readingAnchorRef.current = null;
    setShowScrollBottom(false);
    if (renderWindow > INITIAL_RENDER_WINDOW) {
      setRenderWindow(INITIAL_RENDER_WINDOW);
    }
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const handleSubmit = () => {
    if (showStop) {
      abortActiveChat();
      return;
    }
    const text = inputText.trim();
    if (uploading || (!text && !hasAttachments)) return;
    if (!hasAttachments && text === '/model') {
      setInputText('');
      setModelPopOpen(true);
      return;
    }
    pinnedToBottomRef.current = true;
    readingAnchorRef.current = null;
    jumpToBottomPendingRef.current = Boolean(chat?.hasNewerTurns);
    if (renderWindow > INITIAL_RENDER_WINDOW) {
      setRenderWindow(INITIAL_RENDER_WINDOW);
    }
    if (hasAttachments) {
      void attachments.submit(text);
      return;
    }
    const accepted = sendMessageOrCommand(text);
    if (accepted !== false) {
      setInputText('');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Respect IME composition (Chinese/Japanese/Korean input methods)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % slashMatches.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        const picked = slashMatches[slashIdx];
        if (picked) setInputText(`${picked.name} `);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setInputText('');
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const picked = slashMatches[slashIdx];
        if (picked) {
          if (picked.name === '/name') {
            setInputText('/name ');
          } else if (picked.name === '/model') {
            setInputText('');
            setModelPopOpen(true);
          } else {
            sendMessageOrCommand(picked.name);
            setInputText('');
          }
        }
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const openChangesTab = useCallback(() => {
    setRightOpen(true);
    setRightView('detail');
    setDetailTab('changes');
    if (plan.tier !== 'phone') setRightExpanded(true);
  }, [plan.tier, setDetailTab, setRightExpanded, setRightOpen, setRightView]);

  const openTrajectoryTab = useCallback(() => {
    setRightOpen(true);
    setRightView('detail');
    setDetailTab('trajectory');
  }, [setDetailTab, setRightOpen, setRightView]);

  const openUsageTab = useCallback(() => {
    setRightOpen(true);
    setRightView('detail');
    setDetailTab('usage');
  }, [setDetailTab, setRightOpen, setRightView]);

  const getLaterTurnCount = useCallback(
    (turnId: string): number => {
      if (!chat) return 0;
      const idx = chat.turns.findIndex((t) => t.id === turnId);
      if (idx < 0) return 0;
      const inWindowAfter = chat.turns.length - 1 - idx;
      if (!chat.hasNewerTurns) return inWindowAfter;
      if (typeof chat.totalTurns === 'number') {
        const approxRemaining = Math.max(inWindowAfter + 1, chat.totalTurns - 1 - idx);
        return approxRemaining;
      }
      return inWindowAfter + 1;
    },
    [chat]
  );

  const handleRecallTurn = useCallback(
    (turn: ChatTurn) => {
      if (!turn.userText) return;
      const later = getLaterTurnCount(turn.id);
      if (later === 0 && !chat?.hasNewerTurns) {
        void rewindTurn(turn.id);
        return;
      }
      setTurnActionConfirm({
        mode: 'recall',
        turnId: turn.id,
        userText: turn.userText,
        laterTurnCount: later,
        busy: false
      });
    },
    [chat?.hasNewerTurns, getLaterTurnCount, rewindTurn]
  );

  const handleRegenerateTurn = useCallback(
    (turn: ChatTurn) => {
      if (!turn.userText) return;
      const later = getLaterTurnCount(turn.id);
      if (later === 0 && !chat?.hasNewerTurns) {
        void rewindTurn(turn.id, { resendText: turn.userText });
        return;
      }
      setTurnActionConfirm({
        mode: 'regenerate',
        turnId: turn.id,
        userText: turn.userText,
        laterTurnCount: later,
        busy: false
      });
    },
    [chat?.hasNewerTurns, getLaterTurnCount, rewindTurn]
  );

  const handleForkTurn = useCallback(
    (turn: ChatTurn) => {
      void forkFromTurn(turn.id);
    },
    [forkFromTurn]
  );

  const rowOptions = useMemo<RowOptions>(
    () => ({
      observe,
      chatId: chat?.id ?? '',
      foldCompletedSteps,
      replyFontClass,
      onOpenChanges: openChangesTab,
      onOpenTrajectory: openTrajectoryTab,
      onOpenUsage: openUsageTab,
      onRecallTurn: handleRecallTurn,
      onRegenerateTurn: handleRegenerateTurn,
      onForkTurn: handleForkTurn,
      onShowToast: showToast
    }),
    [
      observe,
      chat?.id,
      foldCompletedSteps,
      replyFontClass,
      openChangesTab,
      openTrajectoryTab,
      openUsageTab,
      handleRecallTurn,
      handleRegenerateTurn,
      handleForkTurn,
      showToast
    ]
  );

  const isMultiLine = inputText.includes('\n') || inputText.length > 48;

  return (
    <div className="flex-1 flex flex-col min-w-0 relative h-full overflow-hidden" {...attachments.dropHandlers}>
      {attachments.dragging && <DropHint />}
      {/* TopFade + Floating Glass Header */}
      <div className="absolute inset-x-0 top-0 h-16 dsh-top-fade z-10" />
      <header className="absolute inset-x-0 top-0 z-20 px-2.5 sm:px-3.5 pt-2 flex items-center justify-between gap-1.5 pointer-events-none">
        <div className="flex-1 min-w-0 flex items-center gap-1.5 pointer-events-auto">
          {plan.leftMode !== 'sidebar' && (
            <button
              type="button"
              onClick={onToggleLeft}
              className="w-9 h-9 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
              title="展开侧边栏"
            >
              <List size={16} />
            </button>
          )}
          <button
            type="button"
            onClick={() => (host ? onToggleRight() : setActiveSheet('pair'))}
            className="h-9 pl-3 pr-3.5 rounded-full dsh-glass-pill flex items-center gap-2 min-w-0 max-w-full sm:max-w-[min(440px,100%)] pressable"
          >
            <span className="relative flex w-2 h-2 shrink-0">
              {isRunning && (
                <span className="absolute inset-0 rounded-full animate-ping opacity-60" style={{ background: 'var(--dsh-brand-blue)' }} />
              )}
              <span
                className="relative w-2 h-2 rounded-full"
                style={{
                  background: isRunning
                    ? 'var(--dsh-brand-blue)'
                    : isLiveConnected
                      ? 'var(--dsh-ok)'
                      : 'var(--dsh-text-tertiary)'
                }}
              />
            </span>
            <div className="min-w-0 flex flex-col justify-center text-left">
              <div key={chat?.id ?? 'none'} className="text-[12.5px] font-semibold truncate leading-[1.25] dsh-title-enter">
                {chat ? chat.title : host ? '新对话' : 'Pi-Go'}
              </div>
              <div className="text-[10.5px] dsh-text-ter truncate leading-[1.25]">
                {isRunning
                  ? '生成中'
                  : host
                    ? `${host.name} · ${ws?.name || host.shortStatus}`
                    : '未配对'}
              </div>
            </div>
          </button>
        </div>

        <div ref={modelPopRef} className="shrink-0 flex items-center gap-1 pointer-events-auto relative">
          {(clientUpdate.phase === 'downloading' ||
            clientUpdate.phase === 'ready' ||
            clientUpdate.phase === 'installing' ||
            clientUpdate.phase === 'native_required') && (
            <button
              type="button"
              onClick={() => {
                if (clientUpdate.phase === 'downloading' || clientUpdate.phase === 'installing') {
                  openSettings('about');
                } else {
                  void applyClientUpdate();
                }
              }}
              className="h-9 px-2.5 rounded-full dsh-glass-pill flex items-center gap-1 text-xs font-medium pressable shrink-0 relative"
              style={{
                color: 'var(--dsh-accent)',
                borderColor: 'color-mix(in srgb, var(--dsh-accent) 32%, transparent)'
              }}
              title={
                clientUpdate.phase === 'downloading'
                  ? `正在后台下载新版本 v${clientUpdate.availableVersion || ''} (${clientUpdate.progressPct ?? 0}%)`
                  : clientUpdate.phase === 'installing'
                    ? '正在安装更新…'
                    : clientUpdate.phase === 'native_required'
                      ? `发现新版本 v${clientUpdate.availableVersion || ''}，点击升级安装包`
                      : clientUpdate.platform === 'desktop-tauri'
                        ? `新版本 v${clientUpdate.availableVersion || ''} 已下载就绪，点击安装并重启`
                        : clientUpdate.platform === 'mobile-capacitor'
                          ? `新版本 v${clientUpdate.availableVersion || ''} 已就绪，点击应用并重载`
                          : `发现新版本 v${clientUpdate.availableVersion || ''}，点击刷新页面`
              }
              aria-label="应用新版本更新"
            >
              {clientUpdate.phase === 'downloading' ? (
                <ArrowCircleDown size={15} className="animate-pulse shrink-0" />
              ) : (
                <ArrowCircleUp size={15} weight="fill" className="shrink-0" />
              )}
              <span className="hidden sm:inline">
                {clientUpdate.phase === 'downloading'
                  ? `下载中 ${clientUpdate.progressPct ?? 0}%`
                  : clientUpdate.phase === 'installing'
                    ? '更新中…'
                    : clientUpdate.phase === 'native_required'
                      ? `升级 v${clientUpdate.availableVersion}`
                      : clientUpdate.platform === 'desktop-tauri'
                        ? '重启更新'
                        : '刷新更新'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setModelPopOpen((v) => !v)}
            className={`h-9 rounded-full dsh-glass-pill flex items-center gap-1 text-xs font-medium pressable ${
              plan.tier === 'phone' ? 'px-2.5' : 'px-3'
            }`}
            aria-label="切换模型与思考深度"
            aria-expanded={modelPopOpen}
          >
            <Sparkle size={14} weight={modelPopOpen ? 'fill' : 'regular'} className="shrink-0" style={{ color: 'var(--dsh-accent)' }} />
            <span className={`truncate max-w-[164px] ${plan.tier === 'phone' ? 'hidden' : ''}`}>
              {chat?.model && chat.model !== 'Pi RPC'
                ? chat.model
                : currentModelObj
                  ? (() => {
                      const lvls = currentModelObj.thinkingLevels ?? ['off'];
                      const eff = clampThinkingLevel(lvls, activeThinking);
                      const showT = lvls.length > 1 || lvls[0] !== 'off';
                      const label = currentModelObj.shortName || currentModelObj.name;
                      return showT ? `${label} · ${THINKING_LABELS[eff] || eff}` : label;
                    })()
                  : '选择模型'}
            </span>
            <CaretDown size={11} className={`dsh-text-ter shrink-0 dsh-chevron ${modelPopOpen ? 'rotate-180' : ''}`} />
          </button>

          {!plan.effectiveRightOpen && (
            <button
              type="button"
              onClick={onToggleRight}
              className="w-9 h-9 rounded-full dsh-glass-pill flex items-center justify-center pressable shrink-0"
              title="对话概览与详情"
              aria-label="打开对话概览与详情"
            >
              <SidebarSimple size={16} />
            </button>
          )}

          {/* Pinned-Only Model Quick Switcher Popover */}
          <div
            aria-hidden={!modelPopOpen}
            data-open={modelPopOpen ? 'true' : 'false'}
            className="dsh-popover dsh-popover-top-right absolute right-0 top-11 w-[276px] sm:w-72 dsh-composer rounded-[16px] p-2 space-y-1.5 z-40"
          >
            <div className="px-1.5 flex items-center justify-between text-[10.5px] dsh-text-ter">
              <span>快捷模型（来自设置勾选）</span>
              <span className="font-mono">{pinnedModels.length} 个</span>
            </div>
            <div className="space-y-0.5 max-h-[200px] overflow-y-auto quiet-scroll">
              {pinnedModels.map((m) => {
                const active = m.key === activeModelKey;
                return (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => {
                      setModelPopOpen(false);
                      void selectModel(m.key, activeThinking).then((ok) => {
                        if (ok) showToast(`已切换模型：${m.name}`);
                      });
                    }}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left pressable hover:bg-[var(--dsh-pill-bg)]"
                    style={{ background: active ? 'var(--dsh-active-row)' : 'transparent' }}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold truncate">{m.name}</div>
                      <div className="text-[10.5px] dsh-text-ter truncate">{m.providerName}</div>
                    </div>
                    {active && <Check size={13} weight="bold" className="dsh-check-pop" style={{ color: 'var(--dsh-accent)' }} />}
                  </button>
                );
              })}
              {pinnedModels.length === 0 && (
                <div className="py-3 text-center text-xs dsh-text-ter">
                  {isLiveConnected ? '还没有配置并勾选快捷模型' : '连接宿主机后将同步 Pi 模型配置'}
                </div>
              )}
            </div>

            {currentModelObj &&
              (() => {
                const levels = currentModelObj.thinkingLevels && currentModelObj.thinkingLevels.length > 0
                  ? currentModelObj.thinkingLevels
                  : ['off'];
                const effectiveThinking = clampThinkingLevel(levels, activeThinking);
                if (levels.length > 1) {
                  const compactPills = levels.length >= 6;
                  return (
                    <div className="pt-1.5 dsh-hair-t space-y-1">
                      <div className="px-1.5 flex items-center justify-between gap-2 text-[10.5px] dsh-text-ter">
                        <span>思考深度</span>
                        <span className="truncate max-w-[150px] font-mono opacity-80">
                          {currentModelObj.shortName || currentModelObj.name}
                        </span>
                      </div>
                      <div
                        className="p-0.5 rounded-full flex items-center gap-0.5"
                        style={{ background: 'var(--dsh-pill-bg)' }}
                      >
                        {levels.map((lvl) => {
                          const active = lvl === effectiveThinking;
                          return (
                            <button
                              key={lvl}
                              type="button"
                              onClick={() => void selectModel(activeModelKey, lvl)}
                              className={`flex-1 min-w-0 py-0.5 px-1 rounded-full whitespace-nowrap font-medium pressable ${
                                compactPills ? 'text-[10.5px]' : 'text-[11px]'
                              }`}
                              style={{
                                background: active ? 'var(--dsh-glass-strong)' : 'transparent',
                                color: active ? 'var(--dsh-text)' : 'var(--dsh-text-secondary)'
                              }}
                              title={`${THINKING_LABELS[lvl] || lvl} (${lvl})`}
                            >
                              {THINKING_LABELS[lvl] || lvl}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                }
                if (levels[0] && levels[0] !== 'off') {
                  return (
                    <div className="pt-1.5 dsh-hair-t px-1.5 flex items-center justify-between gap-2 text-[10.5px] dsh-text-ter">
                      <span>思考深度</span>
                      <span
                        className="px-2 py-0.5 rounded-full font-medium"
                        style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
                      >
                        固定 · {THINKING_LABELS[levels[0]] || levels[0]}
                      </span>
                    </div>
                  );
                }
                return null;
              })()}

            <div className="pt-1 dsh-hair-t">
              <button
                type="button"
                onClick={() => {
                  setModelPopOpen(false);
                  openSettings('models');
                }}
                className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between text-xs font-medium pressable hover:bg-[var(--dsh-pill-bg)]"
                style={{ color: 'var(--dsh-accent)' }}
              >
                <span>管理 Pi 供应商与勾选模型</span>
                <CaretRight size={13} />
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Main Scrollable Stream */}
      <div
        ref={scrollRef}
        data-chat-scroll
        onScroll={handleStreamScroll}
        className="flex-1 overflow-y-auto overflow-x-hidden quiet-scroll px-3 sm:px-5 pt-16 pb-28"
        onClick={() => modelPopOpen && setModelPopOpen(false)}
      >
        {!host || !isLiveConnected ? (
          /* Real Unpaired / Connecting Onboarding State (Zero Demo Data) */
          <div key="onboarding" className="min-h-full flex flex-col justify-center py-4">
            <div className="max-w-[440px] w-full mx-auto text-center space-y-3.5 dsh-turn-enter">
              <PiGoLogo size={44} className="mx-auto drop-shadow-sm" />
              <div className="space-y-1">
                <h1 className="text-lg font-bold tracking-tight">
                  {host ? `正在连接 ${host.name}` : '连接你的 Pi-Go 宿主机'}
                </h1>
                <p className="text-xs sm:text-[13px] dsh-text-sec leading-relaxed [text-wrap:balance]">
                  {host
                    ? `${host.shortStatus} · 若宿主机已重置，请重新输入 8 位配对码绑定。`
                    : '连接宿主机上的 Pi，首次访问输入一次性 8 位配对码即可完成绑定。'}
                </p>
              </div>
              <div className="dsh-glass-card rounded-[14px] p-3 text-left space-y-2 text-xs dsh-text-sec">
                <div className="font-semibold text-[var(--dsh-text)]">配对步骤</div>
                <div className="leading-relaxed space-y-1.5">
                  <div>
                    1. 在宿主机运行 <code className="dsh-inline-code whitespace-nowrap">pi-go pair</code>，Docker 环境运行：
                  </div>
                  <CopyableCommand command="docker exec -it pi-go-host node packages/host/dist/cli.js pair" />
                </div>
                <div className="leading-relaxed">2. 点击下方按钮，填入一次性 8 位配对码（用后失效）</div>
              </div>
              <button
                type="button"
                onClick={() => setActiveSheet('pair')}
                className="h-9 px-5 rounded-full dsh-accent-btn text-xs font-semibold"
              >
                输入 8 位配对码连接宿主机
              </button>
            </div>
          </div>
        ) : !chat ? (
          /* Real Connected Blank New Chat View (DSH Go Style) */
          <div key="blank-chat" className="min-h-full flex flex-col justify-center py-4">
            <div className="max-w-[520px] w-full mx-auto text-center space-y-3.5 dsh-turn-enter">
              <PiGoLogo size={44} className="mx-auto drop-shadow-sm" />
              <div className="space-y-0.5">
                <h1 className="text-[20px] font-bold tracking-tight">{greeting()}，想让 Pi 做点什么？</h1>
                <p className="text-xs dsh-text-sec">
                  已连接 <span className="font-medium" style={{ color: 'var(--dsh-text)' }}>{host.name}</span> · 选择工作区后即可开始
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs dsh-text-sec">
                <div ref={wsPopRef} className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      if (host.workspaces.length === 0) {
                        setActiveSheet('picker');
                        return;
                      }
                      setWsPopOpen((v) => !v);
                    }}
                    className="px-2.5 py-1 rounded-full pressable inline-flex items-center gap-1.5"
                    style={{ background: 'var(--dsh-pill-bg)' }}
                    title={ws ? `新对话将绑定目录：${ws.path}` : '选择工作区目录'}
                  >
                    <FolderSimple size={13} className="dsh-text-ter shrink-0" />
                    <span className="truncate max-w-[180px]">工作区：{ws?.name || '选择工作区'}</span>
                    <CaretDown size={11} className={`dsh-text-ter dsh-chevron shrink-0 ${wsPopOpen ? 'rotate-180' : ''}`} />
                  </button>

                  <div
                    aria-hidden={!wsPopOpen}
                    data-open={wsPopOpen ? 'true' : 'false'}
                    className="dsh-popover dsh-popover-top-left absolute left-1/2 -translate-x-1/2 top-9 w-64 dsh-composer rounded-[14px] p-1.5 space-y-0.5 text-left z-40"
                  >
                    <div className="px-2 py-1 flex items-center justify-between text-[10.5px] dsh-text-ter">
                      <span>为本次新对话选择工作区</span>
                      <span className="font-mono">{host.workspaces.length}</span>
                    </div>
                    <div className="max-h-48 overflow-y-auto quiet-scroll space-y-0.5">
                      {wsPopOpen && host.workspaces.map((w) => {
                        const selected = w.id === (ws?.id ?? blankWsId);
                        return (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => {
                              setBlankWsId(w.id);
                              setWsPopOpen(false);
                            }}
                            className="dsh-session-tile w-full px-2 py-1.5 text-xs flex items-center justify-between gap-2 text-left"
                            data-active={selected ? 'true' : 'false'}
                            title={w.path}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="font-medium truncate">{w.name}</div>
                              <div className="text-[10px] font-mono dsh-text-ter truncate">{w.path}</div>
                            </div>
                            {selected && <Check size={12} weight="bold" style={{ color: 'var(--dsh-accent)' }} />}
                          </button>
                        );
                      })}
                    </div>
                    <div className="mx-1.5 my-1 h-[0.5px]" style={{ background: 'var(--dsh-hairline)' }} />
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setWsPopOpen(false);
                          setActiveSheet('picker');
                        }}
                        className="flex-1 py-1.5 px-2 rounded-[9px] text-[11.5px] font-medium pressable hover:bg-[var(--dsh-pill-bg)] text-center"
                        style={{ color: 'var(--dsh-accent)' }}
                      >
                        ＋ 添加主机目录
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setWsPopOpen(false);
                          openSettings('workspaces');
                        }}
                        className="py-1.5 px-2.5 rounded-[9px] text-[11.5px] font-medium dsh-text-sec pressable hover:bg-[var(--dsh-pill-bg)]"
                      >
                        管理
                      </button>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveSheet('picker')}
                  className="px-2.5 py-1 rounded-full pressable"
                  style={{ background: 'var(--dsh-pill-bg)' }}
                >
                  ＋ 浏览主机目录
                </button>
                {pinnedModels.length === 0 && (
                  <button
                    type="button"
                    onClick={() => openSettings('models')}
                    className="px-2.5 py-1 rounded-full pressable font-medium"
                    style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                  >
                    配置模型 API Key →
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-0.5 text-left">
                {[
                  { t: '讲讲这个工作区', s: '检查目录结构与入口', Icon: Compass },
                  { t: '排查当前代码问题', s: '定位根因并验证修复', Icon: Bug },
                  { t: '补充自动化测试', s: '覆盖关键边界条件', Icon: TestTube },
                  { t: '检查 git 状态与改动', s: '查看最近提交与本地变更', Icon: GitBranch }
                ].map((card, ci) => (
                  <button
                    key={card.t}
                    type="button"
                    onClick={() => {
                      setInputText(card.t);
                      inputRef.current?.focus();
                    }}
                    className="dsh-glass-card dsh-suggest-card dsh-turn-enter rounded-[14px] p-2.5 flex items-start gap-2.5 text-left"
                    style={{ animationDelay: `${60 + ci * 40}ms` }}
                  >
                    <span className="dsh-suggest-icon shrink-0">
                      <card.Icon size={15} weight="duotone" />
                    </span>
                    <span className="min-w-0 space-y-0.5">
                      <span className="block text-[12.5px] font-semibold">{card.t}</span>
                      <span className="block text-[11.5px] dsh-text-sec">{card.s}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          /* Real Active Multi-Turn Conversation */
          <div key={JSON.stringify([host.id, chat.id])} className="max-w-[740px] w-full mx-auto space-y-4 dsh-tab-enter">
            {(chat.historyRequest?.kind === 'open' || chat.historyRequest?.kind === 'resume') && !chat.turns.length && (
              <div role="status" className="flex items-center justify-center gap-2 py-6 text-xs dsh-text-sec">
                <span className="quiet-arc" style={{ width: 12, height: 12 }} />
                正在加载会话…
              </div>
            )}
            {chat.historyError && (
              <div role="alert" className="text-center py-4 text-xs dsh-text-sec space-y-2">
                <p className="break-words">会话加载失败，{chat.historyError}</p>
                <button type="button" className="h-7 px-3 rounded-full dsh-glass-pill pressable"
                  onClick={() => useAppStore.getState().selectChat(chat.id)}>重新加载</button>
              </div>
            )}
            {(hasMoreAbove || chat.loadingOlderTurns) && (
              <div className="flex justify-center pb-1">
                <button
                  type="button"
                  disabled={Boolean(chat.loadingOlderTurns)}
                  onClick={handleLoadOlder}
                  className="h-7 px-3 rounded-full dsh-glass-pill text-[11.5px] font-medium dsh-text-sec inline-flex items-center gap-1.5 pressable disabled:opacity-60"
                >
                  {chat.loadingOlderTurns ? (
                    <>
                      <span className="quiet-arc" style={{ width: 11, height: 11 }} />
                      <span>正在加载更早的对话…</span>
                    </>
                  ) : (
                    <span>
                      加载更早的对话
                      {typeof chat.totalTurns === 'number' && chat.totalTurns > visibleTurns.length
                        ? hasNewerTurns
                          ? `（当前窗口 ${visibleTurns.length} / 共 ${chat.totalTurns} 轮）`
                          : `（已显示最近 ${visibleTurns.length} / ${chat.totalTurns} 轮）`
                        : hiddenLocalTurns > 0
                          ? `（还有 ${hiddenLocalTurns} 轮）`
                          : ''}
                    </span>
                  )}
                </button>
              </div>
            )}

            <CompletedTurns turns={visibleTurns} options={rowOptions} />
            {tailVisibleTurn && (
              <ChatTurnRow
                key={tailVisibleTurn.id}
                {...rowOptions}
                turn={tailVisibleTurn}
                turnRunning={tailTurnRunning}
              />
            )}

            {(hasNewerTurns || chat.loadingNewerTurns) && (
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={Boolean(chat.loadingNewerTurns)}
                  onClick={handleLoadNewer}
                  className="h-7 px-3 rounded-full dsh-glass-pill text-[11.5px] font-medium dsh-text-sec inline-flex items-center gap-1.5 pressable disabled:opacity-60"
                >
                  {chat.loadingNewerTurns ? (
                    <>
                      <span className="quiet-arc" style={{ width: 11, height: 11 }} />
                      <span>正在加载后续对话…</span>
                    </>
                  ) : (
                    <span>继续加载后续对话（下方已自动回收）</span>
                  )}
                </button>
              </div>
            )}

            {/* Queued Follow-up Strip */}
            {!hasNewerTurns && chat.queuedMsg && (
              <div className="pt-1 space-y-1">
                <div className="flex justify-end">
                  <div className="dsh-user-bubble rounded-[16px] rounded-br-[5px] px-3 py-1.5 text-[14px] max-w-[85%] sm:max-w-[78%] whitespace-pre-wrap break-words opacity-85">
                    <UserMessage message={chat.queuedMsg} />
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2.5 text-[11.5px] px-1">
                  <span className="dsh-text-ter">排队中 · 本轮结束后发送</span>
                  <button type="button" onClick={() => showToast('已改为插话')} className="font-medium" style={{ color: 'var(--dsh-accent)' }}>
                    改为插话
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom Fade + Floating Composer */}
      <div className="absolute inset-x-0 bottom-0 h-20 dsh-bottom-fade z-10" />
      <div ref={composerRef} className="absolute inset-x-0 bottom-0 z-20 px-2.5 sm:px-4 dsh-safe-bottom pt-1 pointer-events-none">
        <div className="max-w-[740px] mx-auto relative pointer-events-auto">
          {showScrollBottom && (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute -top-10 left-1/2 -translate-x-1/2 h-8 px-3 rounded-full dsh-glass-pill dsh-pop-in text-[11.5px] font-medium inline-flex items-center gap-1 pressable"
              title={hasNewerTurns ? '回到最新对话' : '回到底部'}
            >
              <ArrowDown size={12} />
              <span>{hasNewerTurns ? '回到最新对话' : '回到底部'}</span>
            </button>
          )}

          <div
            ref={slashListRef}
            aria-hidden={slashMatches.length === 0}
            data-open={slashMatches.length > 0 ? 'true' : 'false'}
            className="dsh-popover dsh-popover-bottom absolute inset-x-0 bottom-full mb-1.5 dsh-composer rounded-[16px] p-1.5 space-y-0.5 max-h-60 overflow-y-auto quiet-scroll"
          >
            <div className="px-2 py-0.5 flex items-center justify-between text-[10.5px] dsh-text-ter">
              <span>斜杠指令（↑↓ 选择 · Tab 补全 · Enter 执行）</span>
              <span className="font-mono">{slashDisplayMatches.length}</span>
            </div>
            {slashDisplayMatches.map((cmd, idx) => (
              <button
                key={cmd.name}
                ref={(el) => {
                  slashItemRefs.current[idx] = el;
                }}
                type="button"
                onClick={() => {
                  if (cmd.name === '/name') setInputText('/name ');
                  else if (cmd.name === '/model') {
                    setInputText('');
                    setModelPopOpen(true);
                  } else {
                    sendMessageOrCommand(cmd.name);
                    setInputText('');
                  }
                  inputRef.current?.focus();
                }}
                className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left pressable hover:bg-[var(--dsh-pill-bg)]"
                style={{ background: idx === slashIdx ? 'var(--dsh-active-row)' : 'transparent' }}
              >
                <div className="min-w-0">
                  <div className="text-xs font-mono font-semibold">{cmd.usage || cmd.name}</div>
                  <div className="text-[10.5px] dsh-text-ter truncate">{cmd.description}</div>
                </div>
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-mono shrink-0" style={{ background: 'var(--dsh-pill-bg)' }}>
                  {cmd.source}
                </span>
              </button>
            ))}
          </div>

          <AttachmentTray composer={attachments} />
          <div
            className={`dsh-composer px-2 py-1.5 flex gap-1.5 ${
              isMultiLine ? 'rounded-[16px] items-end' : 'rounded-[22px] items-center'
            }`}
          >
            <button
              type="button"
              onClick={() => {
                if (!host) {
                  setActiveSheet('pair');
                  return;
                }
                if (chat) {
                  setRightOpen(true);
                  setRightView('detail');
                  setDetailTab('files');
                } else {
                  setActiveSheet('picker');
                }
              }}
              className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 pressable"
              style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
              title={
                chat
                  ? ws
                    ? `浏览会话工作区「${ws.name}」文件`
                    : '浏览工作区文件'
                  : '选择或添加新对话的工作区目录'
              }
              aria-label={chat ? '浏览会话工作区文件' : '选择工作区目录'}
            >
              <FolderSimple size={16} />
            </button>
            <AttachmentPicker composer={attachments} />

            <textarea
              ref={inputRef}
              rows={1}
              value={inputText}
              onPaste={attachments.onPaste}
              readOnly={uploading}
              onChange={(e) => {
                setInputText(e.target.value);
                setSlashIdx(0);
              }}
              onKeyDown={handleKeyDown}
              placeholder={
                isRunning
                  ? steerMode === 'queue'
                    ? '生成中 · 发送将加入队列'
                    : '生成中 · 可直接插话'
                  : plan.tier === 'phone' || plan.tier === 'compact'
                    ? '给 Pi 发消息，输入 / 呼出指令'
                    : '给 Pi 发消息，Shift+Enter 换行，输入 / 呼出指令…'
              }
              className="dsh-composer-input flex-1 min-w-0 bg-transparent text-[14px] leading-[1.42] py-1 px-1 resize-none max-h-[160px] quiet-scroll focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />

            <button
              type="button"
              onClick={handleSubmit}
              disabled={uploading || (!showStop && !inputText.trim() && !hasAttachments)}
              className={`w-8 h-8 rounded-full dsh-accent-btn flex items-center justify-center shrink-0 ${showStop ? 'dsh-running-ring' : ''}`}
              title={showStop ? '停止生成' : '发送'}
              aria-label={showStop ? '停止生成' : '发送'}
            >
              {showStop ? <Stop size={14} weight="fill" /> : <ArrowUp size={15} weight="bold" />}
            </button>
          </div>
        </div>
      </div>

      {turnActionConfirm && (
        <div
          className="dsh-modal-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3"
          style={{ background: 'rgba(16, 22, 36, 0.34)', backdropFilter: 'blur(4px)' }}
          onClick={() => {
            if (!turnActionConfirm.busy) setTurnActionConfirm(null);
          }}
        >
          <div
            className="dsh-modal-sheet dsh-composer rounded-[20px] w-full max-w-[390px] p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-labelledby="turn-action-confirm-title"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <WarningCircle size={18} weight="fill" className="shrink-0" style={{ color: 'var(--dsh-warn)' }} />
                <span id="turn-action-confirm-title" className="text-[14.5px] font-semibold truncate">
                  {turnActionConfirm.mode === 'recall' ? '撤回并编辑此条消息？' : '从本轮重新回答？'}
                </span>
              </div>
              <button
                type="button"
                disabled={turnActionConfirm.busy}
                onClick={() => setTurnActionConfirm(null)}
                className="w-7 h-7 rounded-full flex items-center justify-center pressable disabled:opacity-45 shrink-0"
                style={{ background: 'var(--dsh-pill-bg)' }}
                aria-label="取消"
              >
                <X size={14} />
              </button>
            </div>
            <div className="text-[12.5px] dsh-text-sec leading-relaxed">
              {turnActionConfirm.mode === 'recall'
                ? `将撤回本条提问及其后的 ${turnActionConfirm.laterTurnCount} 轮对话，并把原内容填回输入框。如需保留当前对话，可选择「分叉并编辑」。`
                : `将撤回本轮及其后的 ${turnActionConfirm.laterTurnCount} 轮对话并重新生成回答。如需保留当前对话，可选择「从此处分叉」。`}
            </div>
            <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
              <button
                type="button"
                disabled={turnActionConfirm.busy}
                onClick={() => setTurnActionConfirm(null)}
                className="h-8 px-3 rounded-full text-xs font-medium dsh-text-sec pressable disabled:opacity-50"
                style={{ background: 'var(--dsh-pill-bg)' }}
              >
                取消
              </button>
              <button
                type="button"
                disabled={turnActionConfirm.busy}
                onClick={() => {
                  const target = turnActionConfirm;
                  setTurnActionConfirm({ ...target, busy: true });
                  void forkFromTurn(target.turnId).finally(() => setTurnActionConfirm(null));
                }}
                className="h-8 px-3 rounded-full text-xs font-medium pressable disabled:opacity-50"
                style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
              >
                {turnActionConfirm.mode === 'recall' ? '分叉并编辑' : '从此处分叉'}
              </button>
              <button
                type="button"
                disabled={turnActionConfirm.busy}
                onClick={() => {
                  const target = turnActionConfirm;
                  setTurnActionConfirm({ ...target, busy: true });
                  void rewindTurn(
                    target.turnId,
                    target.mode === 'regenerate' ? { resendText: target.userText } : undefined
                  ).finally(() => setTurnActionConfirm(null));
                }}
                className="h-8 px-3.5 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center gap-1.5 pressable disabled:opacity-50"
              >
                {turnActionConfirm.busy && (
                  <span
                    className="quiet-arc"
                    style={{
                      width: 12,
                      height: 12,
                      borderColor: 'color-mix(in srgb, currentColor 28%, transparent)',
                      borderTopColor: 'currentColor'
                    }}
                  />
                )}
                <span>
                  {turnActionConfirm.busy
                    ? '处理中…'
                    : turnActionConfirm.mode === 'recall'
                      ? '撤回并编辑'
                      : '撤回并重答'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
