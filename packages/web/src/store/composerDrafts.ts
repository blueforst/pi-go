import { clearSessionAttachments, rebindAttachmentDraft } from './attachmentDrafts';
import { useCallback } from 'react';
import { create } from 'zustand';

// Keep drafts in this tab's memory only. A separate store avoids invalidating
// the sidebar, history and inspector whenever the user types a character.
const useDrafts = create<ReadonlyMap<string, string>>(() => new Map());
const keyFor = (hostId: string, chatId: string | null) => JSON.stringify([hostId, chatId]);

export function getComposerDraft(hostId: string, chatId: string | null): string {
  return useDrafts.getState().get(keyFor(hostId, chatId)) ?? '';
}

export function setComposerDraft(hostId: string, chatId: string | null, text: string): void {
  const key = keyFor(hostId, chatId);
  const drafts = useDrafts.getState();
  if ((drafts.get(key) ?? '') === text) return;
  const next = new Map(drafts);
  if (text) next.set(key, text);
  else next.delete(key);
  useDrafts.setState(next, true);
}

export function restoreComposerDraft(hostId: string, chatId: string | null, text: string, force = false): void {
  if (!text) return;
  const current = getComposerDraft(hostId, chatId);
  if (current === text) return;
  if (!current.trim()) setComposerDraft(hostId, chatId, text);
  else if (force && !current.startsWith(text + '\n\n')) {
    // A delayed recall must not erase text typed while waiting for the host.
    setComposerDraft(hostId, chatId, text + '\n\n' + current);
  }
}

export function removeComposerDraft(hostId: string, chatId: string) {
  clearSessionAttachments(hostId, chatId);
  setComposerDraft(hostId, chatId, '');
}

export function rebindComposerDraft(hostId: string, fromId: string, toId: string): void {
  if (fromId === toId) return;
  rebindAttachmentDraft(hostId, fromId, toId);
  const text = getComposerDraft(hostId, fromId);
  if (!text) return;
  restoreComposerDraft(hostId, toId, text, true);
  setComposerDraft(hostId, fromId, '');
}

export function useComposerDraft(hostId: string, chatId: string | null) {
  const key = keyFor(hostId, chatId);
  const text = useDrafts(drafts => drafts.get(key) ?? '');
  const setText = useCallback((value: string) => setComposerDraft(hostId, chatId, value), [hostId, chatId]);
  return [text, setText] as const;
}
