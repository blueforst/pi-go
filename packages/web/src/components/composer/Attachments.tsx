import { memo, useEffect, useState } from 'react';
import { Check, File as FileSymbol, FileImage, Paperclip, X } from '@phosphor-icons/react';
import {
  ATTACHMENT_BATCH_BYTES, ATTACHMENT_COUNT, ATTACHMENT_FILE_BYTES, ATTACHMENT_IMAGE_BYTES,
  ATTACHMENT_RETENTION_DAYS, splitAttachmentPrompt,
  type AttachmentFile
} from '@pi-go/protocol';
import { formatBytes } from '../../lib/format';
import { useCopyFeedback } from '../useCopyFeedback';
import type { AttachmentComposer } from './useAttachmentComposer';

const hint = `添加附件，支持拖放或粘贴图片。最多 ${ATTACHMENT_COUNT} 个，每个不超过 ${formatBytes(ATTACHMENT_FILE_BYTES)}，`
  + `总计 ${formatBytes(ATTACHMENT_BATCH_BYTES)}，其中图片最多 ${formatBytes(ATTACHMENT_IMAGE_BYTES)}`;

export function AttachmentPicker({ composer }: { composer: AttachmentComposer }) {
  return (
    <>
      <input
        key={composer.key}
        type="file"
        aria-label="选择聊天附件"
        ref={composer.input}
        multiple
        hidden
        onChange={event => {
          composer.add(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />
      <button
        type="button"
        onClick={composer.choose}
        disabled={Boolean(composer.progress)}
        className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 pressable disabled:opacity-50"
        style={{ background: 'var(--dsh-pill-bg)', color: 'var(--dsh-text-secondary)' }}
        title={hint}
        aria-label="添加附件"
      >
        <Paperclip size={17} />
      </button>
    </>
  );
}

function FileIcon({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return url ? <img src={url} alt="" draggable={false} onError={() => setUrl('')} className="size-8 rounded-lg object-cover shrink-0" />
    : <FileSymbol size={21} className="shrink-0 dsh-text-sec" />;
}

export function AttachmentTray({ composer }: { composer: AttachmentComposer }) {
  const { files, progress, error, remove, cancel } = composer;
  if (!files.length) return null;
  const percent = progress?.total ? Math.floor(progress.sent * 100 / progress.total) : 0;
  return (
    <section aria-label="待发送附件" className="dsh-composer rounded-[16px] p-2 mb-1.5 min-w-0">
      <div className="flex gap-1.5 overflow-x-auto quiet-scroll">
        {files.map(({ file, key }) => (
          <div key={key} className="max-w-[82%] shrink-0 flex items-center gap-2 rounded-xl px-2 py-1.5"
            style={{ background: 'var(--dsh-pill-bg)' }}>
            {'uploadId' in file
              ? (file.imageType ? <FileImage size={21} className="shrink-0 dsh-text-sec" /> : <FileSymbol size={21} className="shrink-0 dsh-text-sec" />)
              : <FileIcon file={file} />}
            <div className="min-w-0">
              <div className="truncate max-w-[155px] text-xs font-medium" title={file.name}>{file.name}</div>
              <div className="text-[11px] tabular dsh-text-sec">{'uploadId' in file && '已上传 · '}{formatBytes(file.size)}</div>
            </div>
            <button type="button" aria-label={`移除附件 ${file.name}`} disabled={!!progress} onClick={() => remove(key)}
              className="size-7 rounded-full flex items-center justify-center dsh-text-sec hover:bg-[var(--dsh-hover)] disabled:opacity-40">
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
      {progress ? (
        <div className="flex items-center gap-2 px-1 pt-1.5 text-[11.5px]">
          <span className="shrink-0 tabular">上传 {progress.index + 1}/{files.length} · {percent}%</span>
          <progress value={percent} max={100} aria-label="附件上传进度" className="flex-1 min-w-0 h-1.5 accent-[var(--dsh-accent)]" />
          <button type="button" onClick={cancel} className="shrink-0 text-[var(--dsh-accent)] font-medium">取消上传</button>
        </div>
      ) : (
        <div className="text-[11px] dsh-text-sec pt-1.5 px-1 flex justify-between gap-1" title={hint}>
          <span>{files.length} 个 · {formatBytes(files.reduce((n, f) => n + f.file.size, 0))}</span>
          <span>{files.some(f => 'uploadId' in f.file) ? '自首次上传起保存' : '发送时上传 · Host 保存'} {ATTACHMENT_RETENTION_DAYS} 天</span>
        </div>
      )}
      {error && <div role="status" className="text-xs text-[var(--dsh-warn)] break-words pt-1 px-1">{error}</div>}
    </section>
  );
}

export function DropHint() {
  return (
    <div className="absolute inset-3 z-40 rounded-[20px] border-2 border-dashed border-[var(--dsh-accent)] pointer-events-none flex items-center justify-center"
      style={{ background: 'color-mix(in srgb, var(--dsh-accent) 8%, transparent)' }}>
      <span className="dsh-glass-pill px-5 py-3 text-sm font-medium inline-flex items-center gap-2">
        <Paperclip size={20} />松开添加到当前草稿
      </span>
    </div>
  );
}

function SentFiles({ files }: { files: AttachmentFile[] }) {
  const { copiedKey, copyText } = useCopyFeedback();
  return (
    <div className="flex flex-wrap items-center gap-1 py-0.5">
      {files.map((file, index) => (
        <button type="button" key={index} title={`复制宿主机路径：${file.path}`}
          aria-label={`复制附件路径 ${file.name}`}
          onClick={() => void copyText(file.path, file.path)}
          className="flex items-center gap-1 min-w-0 max-w-full rounded-lg py-1 px-1.5 text-xs"
          style={{ background: 'color-mix(in srgb, currentColor 8%, transparent)' }}>
          {copiedKey === file.path ? <Check size={15} className="shrink-0" /> :
            file.imageType ? <FileImage size={15} className="shrink-0" /> : <FileSymbol size={15} className="shrink-0" />}
          <span className="truncate max-w-[180px]">{file.name}</span>
          <span className="shrink-0 opacity-75 tabular">{formatBytes(file.size)}</span>
        </button>
      ))}
    </div>
  );
}

export const UserMessage = memo(function UserMessage({ message }: { message: string }) {
  const { text, files } = splitAttachmentPrompt(message);
  return <>{text}{files.length > 0 && <SentFiles files={files} />}</>;
});
