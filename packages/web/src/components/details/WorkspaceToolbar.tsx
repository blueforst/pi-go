import { ArrowClockwise, type Icon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

export function WorkspaceToolbar({ icon: Icon, children, actions, label, loading, disabled, onRefresh }: {
  icon: Icon;
  children: ReactNode;
  actions?: ReactNode;
  label: string;
  loading: boolean;
  disabled: boolean;
  onRefresh: () => void;
}) {
  return (
    <div className="inspector-workspace-toolbar">
      <Icon size={17} className="shrink-0 text-[var(--dsh-accent)]" aria-hidden />
      <div className="min-w-0 flex-1 flex items-center gap-1.5">{children}</div>
      <div className="inspector-actions">
        {actions}
        <button type="button" disabled={disabled || loading} title={label} aria-label={label}
          className="dsh-key-btn min-w-8 h-8 justify-center disabled:opacity-50" onClick={onRefresh}>
          <ArrowClockwise size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>
    </div>
  );
}
