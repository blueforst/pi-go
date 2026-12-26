import { isImeKey } from '../../lib/keyboard';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

interface ActionMenuProps {
  anchor: HTMLElement;
  label: string;
  align?: 'start' | 'end';
  onDismiss: () => void;
  children: ReactNode;
}

/** Escape scrolling and transformed ancestors, including the mobile sidebar. */
export function ActionMenu({ anchor, label, align = 'start', onDismiss, children }: ActionMenuProps) {
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onDismiss);
  useLayoutEffect(() => { dismiss.current = onDismiss; });

  useLayoutEffect(() => {
    const el = panel.current!;
    const rect = anchor.getBoundingClientRect();
    const gap = 6;
    const width = window.innerWidth;
    const height = window.visualViewport?.height ?? window.innerHeight;
    const above = rect.top - gap;
    const below = height - rect.bottom - gap;
    const upward = el.offsetHeight > below && above > below;
    const left = align === 'start' ? rect.left : rect.right - el.offsetWidth;
    el.style.maxHeight = Math.max(60, (upward ? above : below) - gap) + 'px';
    el.style.left = Math.max(gap, Math.min(width - el.offsetWidth - gap, left)) + 'px';
    el.style.top = Math.max(gap, upward ? above - el.offsetHeight : rect.bottom + gap) + 'px';

    const items = () => Array.from(el.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:enabled'));
    const outside = (event: Event) => {
      if (event.target instanceof Node && !el.contains(event.target) && !anchor.contains(event.target)) dismiss.current();
    };
    const close = () => dismiss.current();
    const keydown = (e: KeyboardEvent) => {
      if (isImeKey(e)) return;
      if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
        }
        anchor.focus({ preventScroll: true });
        close();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const buttons = items();
      const current = buttons.findIndex(b => b === document.activeElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
        : (current + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      e.preventDefault();
      e.stopPropagation();
      buttons[next]?.focus();
    };
    items()[0]?.focus({ preventScroll: true });
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside);
    window.addEventListener('scroll', outside, true);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', keydown, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside);
      window.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', keydown, true);
    };
  }, [anchor, align]);

  return createPortal(
    <div ref={panel} role="menu" aria-label={label}
      className="fixed z-50 w-44 max-w-[95vw] dsh-composer quiet-scroll overflow-y-auto rounded-[13px] p-1 space-y-0.5"
      style={{ background: 'var(--dsh-popover-bg)', boxShadow: 'var(--dsh-popover-shadow)' }}>
      {children}
    </div>, document.body
  );
}
