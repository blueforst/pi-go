import { Check, Copy } from '@phosphor-icons/react';
import { useCopyFeedback } from '../useCopyFeedback';

export function CopyableCommand({ command }: { command: string }) {
  const { copiedKey, copyText } = useCopyFeedback();
  const copied = copiedKey === 'command';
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
        onClick={() => void copyText('command', command)}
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
