import { useMemo, type ClipboardEvent } from 'react';
import { ChatsCircle, X } from '@phosphor-icons/react';
import { MAX_SESSION_REFERENCES, REFERENCE_CHARACTERS, REFERENCE_TURNS, sessionMention, sessionReferences } from '@pi-go/protocol';
import { selectActiveHost } from '../../store/sessionSelectors';
import { pastedSessionMention, referenceIssue } from '../../store/sessionReferences';
import { useAppStore } from '../../store/useAppStore';

export function pasteSessionId(event: ClipboardEvent<HTMLTextAreaElement>, setText: (text: string) => void) {
  const field = event.currentTarget;
  if (field.readOnly || event.defaultPrevented || event.clipboardData.files.length) return;
  const mention = pastedSessionMention(useAppStore.getState(), event.clipboardData.getData('text/plain'));
  if (!mention) return;
  event.preventDefault();
  field.setRangeText(mention, field.selectionStart, field.selectionEnd, 'end');
  setText(field.value);
}

interface Props {
  text: string;
  setText: (value: string) => void;
  disabled: boolean;
}

function ReferenceRow({ id, firstTurn, text, setText, disabled }: Props & { id: string; firstTurn?: number }) {
  const title = useAppStore(s => selectActiveHost(s)?.chats.find(c => c.id === id)?.title);
  const token = sessionMention({ sessionId: id, firstTurn });
  const replace = (newText: string) => setText(text.replaceAll(token, newText));
  return (
    <div className="flex items-center gap-2 min-w-0">
      <ChatsCircle size={16} aria-hidden className="shrink-0 text-[var(--dsh-accent)]" />
      <span className="truncate min-w-0 flex-1 text-xs font-medium" title={id}>{title || id}</span>
      <label className="inline-flex items-center shrink-0 gap-1 text-[11px] dsh-text-sec">
        起始轮次
        <input type="number" min={1} max={99999999} inputMode="numeric" placeholder="最近" disabled={disabled}
          className="w-16 h-6 rounded-md px-1.5 text-xs tabular bg-[var(--dsh-pill-bg)]" value={firstTurn ?? ''}
          onChange={event => {
            const value = event.target.valueAsNumber;
            if (!event.target.value || event.target.validity.valid) {
              replace(sessionMention({ sessionId: id, firstTurn: value || undefined }));
            }
          }} />
      </label>
      <button type="button" className="dsh-key-btn shrink-0 w-6 h-6 inline-flex items-center justify-center"
        title="取消引用，仅保留 ID" aria-label={'取消引用 ' + (title || id)} disabled={disabled} onClick={() => replace(id)}>
        <X size={13} />
      </button>
    </div>
  );
}

export function SessionReferenceTray(props: Props) {
  const refs = useMemo(() => sessionReferences(props.text), [props.text]);
  const issue = useAppStore(s => refs.length ? referenceIssue(s, props.text) : null);
  if (!refs.length) return null;
  return (
    <section aria-label="引用会话" className="mb-2 dsh-glass-card rounded-xl px-3 py-2 space-y-1.5">
      {refs.slice(0, MAX_SESSION_REFERENCES).map(({ sessionId, firstTurn }, index) =>
        <ReferenceRow {...props} key={sessionId + ':' + index} id={sessionId} firstTurn={firstTurn} />
      )}
      {issue ? (
        <p role="alert" className="text-[11.5px] text-[var(--dsh-err)]">{issue}</p>
      ) : (
        <p className="text-[11px] dsh-text-sec">发送时附带对话正文。每段最多 {REFERENCE_TURNS} 轮，合计最多 {REFERENCE_CHARACTERS.toLocaleString('zh-CN')} 字。</p>
      )}
    </section>
  );
}
