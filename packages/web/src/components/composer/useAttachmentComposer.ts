import { referenceIssue } from '../../store/sessionReferences';
import { composerKey, type ComposerScope } from '../../store/composerScope';
import { useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { attachmentLimitError, type AttachmentTarget } from '@pi-go/protocol';
import { discardUploads, uploadAttachments, type UploadProgress } from '../../lib/attachmentTransfer';
import { liveTransport } from '../../lib/runtime';
import { isSlashCommand } from '../../lib/commands';
import {
  getAttachmentDraft, newAttachment, setAttachmentDraft, useAttachmentDraft
} from '../../store/attachmentDrafts';
import { getDraftText, setDraftText } from '../../store/composerDrafts';
import { isPendingChatId } from '../../store/sessionSelectors';
import { useAppFields } from '../../store/useAppFields';
import { useAppStore } from '../../store/useAppStore';

export function useAttachmentComposer(scope: ComposerScope, createFailed: boolean) {
  const { hostId, chatId, workspaceId } = scope;
  const key = composerKey(scope);
  const files = useAttachmentDraft(key);
  const { connectedHostId, fileUploadsSupported, showToast } = useAppFields('connectedHostId', 'fileUploadsSupported', 'showToast');
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    setProgress(null);
    setError('');
    setDragging(false);
    return () => {
      // Navigation must never deliver an old draft into the new conversation.
      active.current?.abort();
      active.current = null;
    };
  }, [key]);

  function ready() {
    if (!hostId || connectedHostId !== hostId) {
      showToast('请先连接宿主机');
      return false;
    }
    if (!fileUploadsSupported) {
      showToast('当前宿主机不支持聊天附件，请先更新 Host');
      return false;
    }
    return !active.current;
  }

  function add(selected: FileList | null) {
    if (!selected?.length || !ready()) return;
    const next = [...getAttachmentDraft(key), ...Array.from(selected, newAttachment)];
    const problem = attachmentLimitError(next.map(item => item.file));
    if (problem) return showToast(problem);
    setError('');
    setAttachmentDraft(key, next);
  }

  function remove(id: number) {
    if (active.current) return;
    const current = getAttachmentDraft(key);
    discardUploads(liveTransport, hostId, current.filter(item => item.key === id));
    setAttachmentDraft(key, current.filter(item => item.key !== id));
    setError('');
  }

  function cancel() {
    active.current?.abort();
    active.current = null;
    // Only local files can start a new upload. Cancelling a recalled
    // attachment would revoke the draft's only handle to the original.
    discardUploads(liveTransport, hostId, files.filter(item => !('uploadId' in item.file)));
    setProgress(null);
    setError('已取消上传，附件仍保留在草稿中');
  }

  async function submit(original: string) {
    if (!ready() || !files.length) return;
    const issue = referenceIssue(useAppStore.getState(), original);
    if (issue) return showToast(issue);
    if (isSlashCommand(original, useAppStore.getState().hostCommands)) return showToast('请将斜杠指令和附件分开发送');
    if (!chatId && !workspaceId) {
      showToast('附件已保留在本机，请选择工作区后再次发送');
      useAppStore.getState().setActiveSheet('picker');
      return;
    }
    if (isPendingChatId(chatId) && !createFailed) return showToast('新对话正在创建，完成后即可发送附件');
    const target: AttachmentTarget = chatId && !createFailed ? { sessionId: chatId } : { workspaceId };
    const attempt = new AbortController();
    active.current = attempt;
    setError('');
    try {
      const receipts = await uploadAttachments({
        files, target, hostId, text: original, transport: liveTransport, signal: attempt.signal, onProgress: setProgress
      });
      if (attempt.signal.aborted || active.current !== attempt) return;
      if (files !== getAttachmentDraft(key) || getDraftText(key).trim() !== original) {
        setError('草稿内容已变更，请确认后重新发送');
        return;
      }
      const accepted = useAppStore.getState().sendMessageOrCommand(original, { ...scope, files, receipts, original });
      if (!accepted) return;
      setAttachmentDraft(key, []);
      setDraftText(key, '');
    } catch (err) {
      if (!attempt.signal.aborted) setError(err instanceof Error ? err.message : '上传失败，请重试');
    } finally {
      if (active.current === attempt) {
        active.current = null;
        setProgress(null);
      }
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!event.clipboardData.files.length) return;
    event.preventDefault();
    add(event.clipboardData.files);
  }

  function handleFileDrag(event: DragEvent) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = active.current ? 'none' : 'copy';
    if (!active.current) setDragging(true);
  }

  function onDrop(event: DragEvent) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    setDragging(false);
    if (Array.from(event.dataTransfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
      showToast('请先将文件夹压缩为文件再发送');
      return;
    }
    add(event.dataTransfer.files);
  }

  return {
    key, files, progress, error, dragging, cancel, remove, submit, input, add, onPaste,
    choose: () => { if (ready()) input.current?.click(); },
    dropHandlers: {
      // WebView2 can release over a new child before its first dragover.
      onDragEnter: handleFileDrag,
      onDragOver: handleFileDrag,
      onDrop,
      onDragLeave(event: DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }
    }
  };
}

export type AttachmentComposer = ReturnType<typeof useAttachmentComposer>;
