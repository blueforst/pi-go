import { X } from '@phosphor-icons/react';
import { useAppFields } from '../../store/useAppFields';
import { SheetFrame, type SheetProps } from './SheetFrame';

export function FeatureMenu({ closing, close }: SheetProps) {
  const { setRightOpen, setRightView, setDetailTab, setActiveSheet } = useAppFields(
    'setRightOpen', 'setRightView', 'setDetailTab', 'setActiveSheet'
  );

  return (
    <SheetFrame title="全部功能" closing={closing} close={close}>
      <div className="flex items-center justify-between">
        <span className="text-[14px] font-semibold">全部功能</span>
        <button type="button" onClick={close} className="w-7 h-7 rounded-full flex items-center justify-center pressable" style={{ background: 'var(--dsh-pill-bg)' }}>
          <X size={14} />
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2 text-left text-xs">
        {[
          { label: '工作区文件树', desc: '浏览远端文件与预览', action: () => { setRightOpen(true); setRightView('detail'); setDetailTab('files'); close(); } },
          { label: 'Git 分支', desc: '查看与切换工作区分支', action: () => { setRightOpen(true); setRightView('detail'); setDetailTab('tree'); close(); } },
          { label: '添加主机目录', desc: '远端目录选择器', action: () => setActiveSheet('picker') },
          { label: '连接新主机', desc: '8 位滚动码 / 扫码', action: () => setActiveSheet('pair') }
        ].map((item) => (
          <button key={item.label} type="button" onClick={item.action} className="dsh-glass-card rounded-xl p-2.5 space-y-0.5 pressable text-left hover:bg-[var(--dsh-pill-bg)]">
            <div className="font-semibold">{item.label}</div>
            <div className="dsh-text-ter text-[11px]">{item.desc}</div>
          </button>
        ))}
      </div>
    </SheetFrame>
  );
}
