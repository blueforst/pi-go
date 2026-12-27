import { useEffect } from 'react';
import { X } from '@phosphor-icons/react';
import { useAppFields } from '../../store/useAppFields';
import { PairingLinkForm } from '../PairingLinkForm';
import { SheetFrame, type SheetProps } from './SheetFrame';

export function PairingSheet({ closing, close }: SheetProps) {
  const { pairingHint, clearPairingHint } = useAppFields('pairingHint', 'clearPairingHint');
  useEffect(() => {
    if (pairingHint) clearPairingHint();
  }, [pairingHint, clearPairingHint]);

  return (
    <SheetFrame title="连接新主机" closing={closing} close={close}>
      <div className="flex items-center justify-between">
        <span className="text-[14px] font-semibold">连接新主机</span>
        <button type="button" onClick={close} className="w-7 h-7 rounded-full flex items-center justify-center pressable" style={{ background: 'var(--dsh-pill-bg)' }} aria-label="关闭">
          <X size={14} />
        </button>
      </div>
      {!closing && <PairingLinkForm initial={pairingHint} onConnected={close} />}
    </SheetFrame>
  );
}
