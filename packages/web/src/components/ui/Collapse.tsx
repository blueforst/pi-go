import type { ReactNode } from 'react';

interface CollapseProps {
  open: boolean;
  contentClassName?: string;
  children: ReactNode;
}

// Keep content mounted for transitions and drafts. CSS height alone leaves
// hidden controls reachable by keyboard and screen readers.
export function Collapse({ open, contentClassName, children }: CollapseProps) {
  return (
    <div className="dsh-collapse" data-open={open} inert={!open} aria-hidden={!open}>
      <div className={contentClassName ? `dsh-collapse-inner ${contentClassName}` : 'dsh-collapse-inner'}>
        {children}
      </div>
    </div>
  );
}
