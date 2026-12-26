import { create } from 'zustand';
import type { AttachmentReceipt } from '@pi-go/protocol';
import type { LocalAttachment } from '../lib/attachmentTransfer';

export interface AttachmentScope {
  hostId: string;
  chatId: string | null;
  workspaceId: string;
}

export interface PreparedAttachments extends AttachmentScope {
  original: string;
  files: readonly LocalAttachment[];
  receipts: AttachmentReceipt[];
}

type Draft = readonly LocalAttachment[];
const empty: Draft = [];
const useDrafts = create<ReadonlyMap<string, Draft>>(() => new Map());
let nextKey = 0;

export function newAttachment(file: File): LocalAttachment {
  return { key: ++nextKey, file };
}

export function attachmentKey({ hostId, chatId, workspaceId }: AttachmentScope): string {
  return JSON.stringify([hostId, chatId, chatId ? '' : workspaceId]);
}

export function useAttachmentDraft(key: string) {
  return useDrafts(drafts => drafts.get(key) ?? empty);
}

export function getAttachmentDraft(key: string): Draft {
  return useDrafts.getState().get(key) ?? empty;
}

export function setAttachmentDraft(key: string, files: Draft) {
  const drafts = useDrafts.getState();
  if (!files.length && !drafts.has(key)) return;
  const next = new Map(drafts);
  if (files.length) next.set(key, files);
  else next.delete(key);
  useDrafts.setState(next, true);
}

export function restoreAttachmentDraft(batch: PreparedAttachments, chatId: string | null) {
  const key = attachmentKey({ ...batch, chatId });
  merge(key, batch.files);
}

function merge(key: string, files: Draft) {
  const existing = getAttachmentDraft(key);
  const missing = files.filter(file => !existing.includes(file));
  if (missing.length) setAttachmentDraft(key, [...missing, ...existing]);
}

export function rebindAttachmentDraft(hostId: string, fromId: string, toId: string) {
  if (fromId === toId) return;
  const from = attachmentKey({ hostId, chatId: fromId, workspaceId: '' });
  const existing = getAttachmentDraft(from);
  if (!existing.length) return;
  merge(attachmentKey({ hostId, chatId: toId, workspaceId: '' }), existing);
  setAttachmentDraft(from, empty);
}

export function clearSessionAttachments(hostId: string, chatId: string) {
  setAttachmentDraft(attachmentKey({ hostId, chatId, workspaceId: '' }), empty);
}
