import { isImeKey } from '../../lib/keyboard';
import { useState } from 'react';
import { X } from '@phosphor-icons/react';
import { selectActiveHost } from '../../store/sessionSelectors';
import type { ExtensionUiRequestItem } from '../../store/types';
import { useAppStore } from '../../store/useAppStore';
import { SheetFrame } from './SheetFrame';

export function ExtensionRequest({ activeExtReq }: { activeExtReq: ExtensionUiRequestItem }) {
  const respondExtensionUi = useAppStore(s => s.respondExtensionUi);
  const sessionTitle = useAppStore(s => selectActiveHost(s)?.chats.find(c => c.id === activeExtReq.sessionId)?.title);
  const [extDraft, setExtDraft] = useState(() =>
    activeExtReq.kind === 'editor' && typeof activeExtReq.payload.prefill === 'string' ? activeExtReq.payload.prefill : '');
  const title = typeof activeExtReq.payload.title === 'string' ? activeExtReq.payload.title : '扩展请求';
  const message = typeof activeExtReq.payload.message === 'string' ? activeExtReq.payload.message : '';
  const options = Array.isArray(activeExtReq.payload.options)
    ? activeExtReq.payload.options.map((x) => String(x))
    : [];
  const placeholder =
    typeof activeExtReq.payload.placeholder === 'string' ? activeExtReq.payload.placeholder : '请输入…';

  return (
    <SheetFrame title={title} busy={activeExtReq.sending}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[14px] font-semibold truncate">{title}</span>
        <button
          type="button"
          onClick={() => void respondExtensionUi(activeExtReq, { cancelled: true })}
          className="w-7 h-7 rounded-full flex items-center justify-center pressable"
          style={{ background: 'var(--dsh-pill-bg)' }}
          aria-label="取消"
        >
          <X size={14} />
        </button>
      </div>
      <div className="text-[11.5px] dsh-text-ter truncate" aria-live="polite">
        {activeExtReq.sending ? '正在提交…' : sessionTitle || activeExtReq.sessionId}
      </div>
      {message && <div className="text-[12.5px] dsh-text-sec whitespace-pre-wrap">{message}</div>}

      {activeExtReq.kind === 'select' && (
        <div className="space-y-1.5 max-h-60 overflow-y-auto quiet-scroll">
          {options.map((opt) => (
            <button
              key={opt}
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq, { value: opt })}
              className="w-full text-left px-3 py-2 rounded-xl text-[13px] hover:bg-[var(--dsh-pill-bg)] border pressable"
              style={{ borderColor: 'var(--dsh-border)' }}
            >
              {opt}
            </button>
          ))}
        </div>
      )}

      {activeExtReq.kind === 'confirm' && (
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => void respondExtensionUi(activeExtReq, { confirmed: false })}
            className="px-3.5 py-1.5 rounded-full text-xs dsh-text-sec pressable"
            style={{ background: 'var(--dsh-pill-bg)' }}
          >
            拒绝
          </button>
          <button
            type="button"
            onClick={() => void respondExtensionUi(activeExtReq, { confirmed: true })}
            className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
          >
            确认
          </button>
        </div>
      )}

      {activeExtReq.kind === 'input' && (
        <div className="space-y-2.5">
          <input
            value={extDraft}
            onChange={(e) => setExtDraft(e.target.value)}
            placeholder={placeholder}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isImeKey(e.nativeEvent)) {
                e.preventDefault();
                void respondExtensionUi(activeExtReq, { value: extDraft });
              }
            }}
            className="w-full rounded-xl px-3 py-2 text-[13px] focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq, { cancelled: true })}
              className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq, { value: extDraft })}
              className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
            >
              提交
            </button>
          </div>
        </div>
      )}

      {activeExtReq.kind === 'editor' && (
        <div className="space-y-2.5">
          <textarea
            value={extDraft}
            onChange={(e) => setExtDraft(e.target.value)}
            rows={6}
            className="w-full rounded-xl px-3 py-2 text-[12.5px] font-mono focus:outline-none resize-y"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq, { cancelled: true })}
              className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
              style={{ background: 'var(--dsh-pill-bg)' }}
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void respondExtensionUi(activeExtReq, { value: extDraft })}
              className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold pressable"
            >
              提交
            </button>
          </div>
        </div>
      )}
    </SheetFrame>
  );
}
