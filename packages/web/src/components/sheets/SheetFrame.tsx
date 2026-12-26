import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface SheetProps {
  closing: boolean;
  close: () => void;
}

interface FrameProps extends Partial<SheetProps> {
  title: string;
  children: ReactNode;
  wide?: boolean;
  busy?: boolean;
}

function keepFocus(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== 'Tab' || event.defaultPrevented) return;
  const root = event.currentTarget;
  const focusable = [...root.querySelectorAll<HTMLElement>(
    'button, input, textarea, select, a[href], [tabindex]'
  )].filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && el.getClientRects().length);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) {
    event.preventDefault();
  } else if (event.shiftKey && (event.target === root || event.target === first)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && event.target === last) {
    event.preventDefault();
    first.focus();
  }
}

export function SheetFrame({ title, closing, close, children, wide, busy }: FrameProps) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = frame.current;
    const previous = document.activeElement;
    if (!node || closing || node.contains(previous)) return;
    node.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected && node.contains(document.activeElement)) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [closing]);
  const position = wide ? 'items-center p-2.5 sm:p-4' : 'items-end sm:items-center p-0 sm:p-3';
  const size = wide
    ? 'rounded-[18px] max-w-4xl max-h-[90%] flex flex-col overflow-hidden'
    : 'rounded-t-[20px] sm:rounded-[20px] max-w-md max-h-full overflow-y-auto quiet-scroll p-3.5 space-y-2.5';
  return (
    <div
      role="dialog"
      aria-label={title}
      aria-modal="true"
      tabIndex={-1}
      ref={frame}
      inert={closing}
      onKeyDown={keepFocus}
      onClick={event => { if (event.target === event.currentTarget) close?.(); }}
      className={`dsh-modal-backdrop ${closing ? 'is-closing' : ''} absolute inset-0 z-50 flex justify-center outline-none ${position}`}
      style={{
        background: wide ? 'rgba(16, 22, 36, 0.42)' : 'rgba(16, 22, 36, 0.34)',
        backdropFilter: wide ? 'blur(6px)' : 'blur(4px)'
      }}
    >
      <fieldset disabled={busy} aria-busy={Boolean(busy)} className={`min-w-0 dsh-modal-sheet dsh-composer w-full ${size}`}>
        {children}
      </fieldset>
    </div>
  );
}
