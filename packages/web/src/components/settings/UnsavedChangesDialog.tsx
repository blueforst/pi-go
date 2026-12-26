import { WarningCircle, X } from '@phosphor-icons/react';
import { SheetFrame } from '../sheets/SheetFrame';

interface Props {
  pageTitle: string;
  back: boolean;
  saving: boolean;
  disabled: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}

export function UnsavedChangesDialog({ pageTitle, back, saving, disabled, onCancel, onDiscard, onSave }: Props) {
  return (
    <SheetFrame title="有未保存的更改" busy={saving} close={saving ? undefined : onCancel}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <WarningCircle size={18} weight="fill" className="shrink-0" style={{ color: 'var(--dsh-warn)' }} />
          <span className="text-[14.5px] font-semibold truncate">有未保存的更改</span>
        </div>
        <button
          type="button" onClick={onCancel} aria-label="关闭确认窗口"
          className="w-7 h-7 rounded-full flex items-center justify-center pressable disabled:opacity-45 shrink-0"
          style={{ background: 'var(--dsh-pill-bg)' }}
        >
          <X size={14} />
        </button>
      </div>
      <div className="text-[12.5px] dsh-text-sec leading-relaxed">
        「{pageTitle}」还有未保存的修改，{back ? '返回上一级' : '切换'}前是否保存？
      </div>
      {disabled && (
        <div
          className="text-[11.5px] rounded-xl px-2.5 py-1.5"
          style={{ color: 'var(--dsh-warn)', background: 'color-mix(in srgb, var(--dsh-warn) 12%, transparent)' }}
        >
          当前存在校验错误或未连接宿主机，暂无法保存。可继续编辑或放弃更改。
        </div>
      )}
      <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
        <button
          type="button" onClick={onCancel}
          className="h-8 px-3 rounded-full text-xs font-medium dsh-text-sec pressable disabled:opacity-50"
          style={{ background: 'var(--dsh-pill-bg)' }}
        >
          继续编辑
        </button>
        <button
          type="button" onClick={onDiscard}
          className="h-8 px-3 rounded-full text-xs font-medium pressable disabled:opacity-50"
          style={{ background: 'color-mix(in srgb, var(--dsh-err) 12%, transparent)', color: 'var(--dsh-err)' }}
        >
          放弃更改
        </button>
        <button
          type="button" disabled={disabled} onClick={onSave}
          className="h-8 px-3.5 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center gap-1.5 pressable disabled:opacity-50"
        >
          {saving ? '保存中…' : back ? '保存并返回' : '保存并切换'}
        </button>
      </div>
    </SheetFrame>
  );
}
