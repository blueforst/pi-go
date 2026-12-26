import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUUpLeft, CaretRight, Check, Copy, FilePlus, FileText, GitDiff, GitFork } from '@phosphor-icons/react';
import { attachmentSummary } from '@pi-go/protocol';
import type { ChatTurn } from '../../store/types';
import { AssistantMarkdown } from '../AssistantMarkdown';
import { UserMessage } from '../composer/Attachments';
import type { createTurnObserver } from '../turnVisibility';
import { useCopyFeedback } from '../useCopyFeedback';
import { ReplyActions, type TurnActions } from './ReplyActions';
import { TurnProcess, type ProcessState } from './TurnProcess';

interface ChatTurnRowProps extends TurnActions {
  observe: ReturnType<typeof createTurnObserver>;
  chatId: string;
  turn: ChatTurn;
  turnRunning: boolean;
  foldCompletedSteps: boolean;
  replyFontClass: string;
}

export const ChatTurnRow = memo(function ChatTurnRow({
  observe, chatId, turn, turnRunning, foldCompletedSteps, replyFontClass, ...actions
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

  const [process, setProcess] = useState<ProcessState>({});
  const { copiedKey, copyText } = useCopyFeedback();
  const userCopied = copiedKey === 'user';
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
              onClick={() => void copyText('user', attachmentSummary(turn.userText))}
              className="dsh-act-btn"
              style={{ color: userCopied ? 'var(--dsh-ok)' : undefined }}
              title="复制消息"
              aria-label="复制消息"
            >
              {userCopied ? <Check size={13} weight="bold" /> : <Copy size={13} />}
            </button>
            <button
              type="button"
              onClick={() => actions.onRecallTurn(turn)}
              className="dsh-act-btn"
              title="撤回并编辑"
              aria-label="撤回并编辑"
            >
              <ArrowUUpLeft size={13} />
            </button>
            <button
              type="button"
              onClick={() => actions.onForkTurn(turn)}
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
          <TurnProcess
            keyPrefix={`${chatId}:${turn.id}`}
            thinking={turn.thinking}
            thinkingDuration={turn.thinkingDuration}
            hasReply={Boolean(turn.reply)}
            steps={turn.steps}
            turnRunning={turnRunning}
            foldCompletedSteps={foldCompletedSteps}
            state={process}
            update={setProcess}
          />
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
                  onClick={actions.onOpenChanges}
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
              onClick={actions.onOpenChanges}
              className="w-full h-8 px-3 dsh-hair-t flex items-center justify-between text-xs font-medium hover:bg-[var(--dsh-pill-bg)] transition-colors"
              style={{ color: 'var(--dsh-accent)' }}
            >
              <span>查看改动</span>
              <CaretRight size={13} />
            </button>
          </div>
        )}

        {!turnRunning && turn.reply && <ReplyActions turn={turn} {...actions} />}
      </div>
    </div>
  );
});

// A text delta replaces only the final turn. Avoid constructing a new
// React element per loaded history row on every frame of a long response.
export type RowOptions = Omit<ChatTurnRowProps, 'turn' | 'turnRunning'>;
export const CompletedTurns = memo(function CompletedTurns({ turns, options }: {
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
