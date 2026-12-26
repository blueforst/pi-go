import { isImeKey } from '../../lib/keyboard';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { SheetFrame } from '../sheets/SheetFrame';

interface Props {
  title: string;
  description: string;
  remove: () => Promise<boolean>;
}

export function ConfirmRemoval({ title, description, remove }: Props) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    try {
      if (await remove()) setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="w-full min-h-9 rounded-2xl px-3 py-2 break-all text-xs font-medium pressable"
        style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
      >
        {title}
      </button>
      {open && createPortal(
        <div onKeyDown={event => {
          if (isImeKey(event.nativeEvent)) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            if (!busy) setOpen(false);
          }
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') event.preventDefault();
        }}>
          <SheetFrame title={title} busy={busy} close={busy ? undefined : () => setOpen(false)}>
            <h3 className="text-sm font-semibold break-all">{title}</h3>
            <p className="text-xs dsh-text-sec leading-relaxed">{description}</p>
            <div className="flex gap-2 justify-end">
              <button type="button" className="dsh-key-btn text-xs px-4 h-8" onClick={() => setOpen(false)}>取消</button>
              <button
                type="button" onClick={() => void confirm()}
                className="rounded-full px-4 h-8 text-xs font-semibold pressable text-white"
                style={{ background: 'var(--dsh-err)' }}
              >
                {busy ? '正在删除…' : '确认删除'}
              </button>
            </div>
          </SheetFrame>
        </div>,
        document.body
      )}
    </>
  );
}
