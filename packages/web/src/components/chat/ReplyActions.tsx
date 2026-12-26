import { usageDescription } from '../../store/turnUsage';
import { useState } from 'react';
import { ActionMenu } from '../ui/ActionMenu';
import {
  ArrowCounterClockwise,
  ArrowUUpLeft,
  CaretRight,
  ChartBar,
  Check,
  Copy,
  DotsThree,
  GitDiff,
  GitFork,
  Lightbulb,
  Sparkle,
  type Icon
} from '@phosphor-icons/react';
import { attachmentSummary } from '@pi-go/protocol';
import type { ChatTurn } from '../../store/types';
import { useCopyFeedback } from '../useCopyFeedback';

export interface TurnActions {
  onOpenChanges: () => void;
  onOpenTrajectory: () => void;
  onOpenUsage: () => void;
  onRecallTurn: (turn: ChatTurn) => void;
  onRegenerateTurn: (turn: ChatTurn) => void;
  onForkTurn: (turn: ChatTurn) => void;
}

export function ReplyActions({
  turn, onRecallTurn, onForkTurn, onRegenerateTurn, onOpenTrajectory, onOpenChanges, onOpenUsage
}: TurnActions & { turn: ChatTurn }) {
  const { copiedKey, copyText } = useCopyFeedback();
  const copied = copiedKey === 'assistant';
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);

  function action(label: string, Icon: Icon, run: () => void) {
    return (
      <button type="button" role="menuitem" onClick={() => { setAnchor(null); run(); }}
        className="w-full px-2.5 py-1.5 rounded-[9px] text-xs text-left flex items-center gap-2 hover:bg-[var(--dsh-pill-bg)] transition-colors">
        <Icon size={13} className="dsh-text-sec shrink-0" />
        <span>{label}</span>
      </button>
    );
  }

  function copyTurn() {
    const full = turn.userText ? `User:\n${attachmentSummary(turn.userText)}\n\nAssistant:\n${turn.reply}` : turn.reply;
    void copyText('turn', full, '已复制本轮问答');
  }

  return (
    <div className="flex items-center justify-between gap-2 pt-0.5 -ml-1">
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => void copyText('assistant', turn.reply)}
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
        <button
          type="button"
          onClick={event => setAnchor(anchor ? null : event.currentTarget)}
          className="dsh-act-btn"
          style={anchor ? { background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text)' } : undefined}
          title="更多操作"
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={Boolean(anchor)}
        >
          <DotsThree size={16} weight="bold" />
        </button>
        {anchor && (
          <ActionMenu anchor={anchor} label="回答操作" onDismiss={() => setAnchor(null)}>
            {turn.userText && action('撤回并编辑提问', ArrowUUpLeft, () => onRecallTurn(turn))}
            {turn.userText && action('从此处分叉新对话', GitFork, () => onForkTurn(turn))}
            {action('复制问答全文', Copy, copyTurn)}
            {turn.thinking && action('复制思考过程', Lightbulb,
              () => void copyText('thinking', turn.thinking || '', '已复制思考过程'))}
            {(turn.steps.length > 0 || turn.changedFiles.length > 0 || Boolean(turn.stats)) && (
              <div className="my-0.5 dsh-hair-t" />
            )}
            {turn.steps.length > 0 && action('查看执行轨迹', Sparkle, onOpenTrajectory)}
            {turn.changedFiles.length > 0 && action('查看代码改动', GitDiff, onOpenChanges)}
            {turn.stats && action('查看用量详情', ChartBar, onOpenUsage)}
          </ActionMenu>
        )}
      </div>
      {turn.stats && (
        <button
          type="button"
          onClick={onOpenUsage}
          title={turn.usage && usageDescription(turn.usage)}
          className="min-w-0 px-1.5 py-0.5 rounded-md text-[11px] dsh-text-ter tabular flex items-center gap-0.5 hover:bg-[var(--dsh-pill-bg)]"
        >
          <span className="truncate">{turn.stats}</span>
          <CaretRight size={11} />
        </button>
      )}
    </div>
  );
}
