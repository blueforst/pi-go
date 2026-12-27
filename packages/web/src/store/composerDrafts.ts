import { useCallback, useLayoutEffect } from 'react';
import { create } from 'zustand';
import { getAttachmentDraft, rebindAttachmentDraft, setAttachmentDraft } from './attachmentDrafts';
import { composerKey, type ComposerScope } from './composerScope';

// Keep drafts in this tab's memory only. A separate store avoids invalidating
// the sidebar, history and inspector whenever the user types a character.
const useDrafts = create<ReadonlyMap<string, string>>(() => new Map());
const keyFor = (hostId: string, chatId: string | null) => composerKey({ hostId, chatId, workspaceId: '' });

export function getComposerDraft(hostId: string, chatId: string | null): string {
  return getDraftText(keyFor(hostId, chatId));
}

export function getDraftText(key: string): string {
  return useDrafts.getState().get(key) ?? '';
}

export function setComposerDraft(hostId: string, chatId: string | null, text: string): void {
  setDraftText(keyFor(hostId, chatId), text);
}

export function setDraftText(key: string, text: string): void {
  const drafts = useDrafts.getState();
  if ((drafts.get(key) ?? '') === text) return;
  const next = new Map(drafts);
  if (text) next.set(key, text);
  else next.delete(key);
  useDrafts.setState(next, true);
}

export function restoreComposerDraft(hostId: string, chatId: string | null, text: string, force = false): void {
  restoreDraftText(keyFor(hostId, chatId), text, force);
}

export function restoreDraftText(key: string, text: string, force = false): void {
  if (!text) return;
  const current = getDraftText(key);
  if (current === text) return;
  if (!current.trim()) setDraftText(key, text);
  else if (force && !current.startsWith(text + '\n\n')) {
    // A delayed recall must not erase text typed while waiting for the host.
    setDraftText(key, text + '\n\n' + current);
  }
}

function removeDraft(key: string) {
  const files = getAttachmentDraft(key);
  setAttachmentDraft(key, []);
  setDraftText(key, '');
  return files;
}

export function removeComposerDraft(hostId: string, chatId: string) {
  return removeDraft(keyFor(hostId, chatId));
}

export function removeWorkspaceDraft(hostId: string, workspaceId: string) {
  if (!workspaceId) return;
  removeDraft(composerKey({ hostId, chatId: null, workspaceId }));
}

function moveDraft(from: string, to: string) {
  if (from === to) return;
  rebindAttachmentDraft(from, to);
  const text = getDraftText(from);
  if (!text) return;
  restoreDraftText(to, text, true);
  setDraftText(from, '');
}

export function rebindComposerDraft(hostId: string, fromId: string, toId: string): void {
  moveDraft(keyFor(hostId, fromId), keyFor(hostId, toId));
}

// Before the first workspace is chosen both text and Files stay local.
// Bind once on the same Host without replacing a destination draft.
export function bindUnassignedDraft(scope: ComposerScope) {
  if (!scope.hostId || scope.chatId || !scope.workspaceId) return;
  moveDraft(keyFor(scope.hostId, null), composerKey(scope));
}

export function useComposerDraft({ hostId, chatId, workspaceId }: ComposerScope) {
  const key = composerKey({ hostId, chatId, workspaceId });
  const text = useDrafts(drafts => drafts.get(key) ?? '');
  useLayoutEffect(() => bindUnassignedDraft({ hostId, chatId, workspaceId }), [hostId, chatId, workspaceId]);
  const setText = useCallback((value: string) => setDraftText(key, value), [key]);
  return [text, setText] as const;
}
