import { useState } from 'react';
import { X } from '@phosphor-icons/react';
import { useAppStore } from '../../store/useAppStore';
import { SheetFrame, type SheetProps } from './SheetFrame';

export function DiagramSheet({ closing, close }: SheetProps) {
  const mermaidModalSvg = useAppStore(s => s.mermaidModalSvg);
  const [mmdZoom, setMmdZoom] = useState(1.1);
  return (
    <SheetFrame title="图表预览" wide closing={closing} close={close}>
      <div className="px-3 h-10 dsh-hair-b flex items-center justify-between gap-2 shrink-0">
        <span className="text-xs font-mono font-semibold" style={{ color: 'var(--dsh-accent)' }}>mermaid · 图表预览</span>
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => setMmdZoom((z) => Math.max(0.5, z - 0.2))} className="w-6 h-6 rounded-full text-sm pressable" style={{ background: 'var(--dsh-pill-bg)' }}>−</button>
          <span className="text-xs font-mono tabular w-10 text-center dsh-text-sec">{Math.round(mmdZoom * 100)}%</span>
          <button type="button" onClick={() => setMmdZoom((z) => Math.min(2.5, z + 0.2))} className="w-6 h-6 rounded-full text-sm pressable" style={{ background: 'var(--dsh-pill-bg)' }}>＋</button>
          <button type="button" onClick={() => setMmdZoom(1)} className="px-2 h-6 rounded-full text-[11px] dsh-text-sec pressable" style={{ background: 'var(--dsh-pill-bg)' }}>复位</button>
          <button type="button" onClick={close} className="w-6 h-6 rounded-full flex items-center justify-center ml-0.5 pressable" style={{ background: 'var(--dsh-pill-bg)' }}>
            <X size={13} />
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-auto quiet-scroll p-3.5 flex items-center justify-center" style={{ background: 'var(--dsh-code-bg)' }}>
        <div style={{ transform: `scale(${mmdZoom})` }} className="dsh-motion-transform origin-center" dangerouslySetInnerHTML={{ __html: mermaidModalSvg }} />
      </div>
    </SheetFrame>
  );
}
