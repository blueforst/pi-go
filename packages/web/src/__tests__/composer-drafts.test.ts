import { composerKey } from '../store/composerScope';
import { isSlashCommand } from '../lib/commands';
import { uploadAttachments } from '../lib/attachmentTransfer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAttachmentDraft, newAttachment, setAttachmentDraft, type PreparedAttachments
} from '../store/attachmentDrafts';
import {
  bindUnassignedDraft, getComposerDraft, getDraftText, rebindComposerDraft, removeWorkspaceDraft,
  restoreComposerDraft, setComposerDraft, setDraftText
} from '../store/composerDrafts';
import { liveTransport, useAppStore as app, type ChatItem } from '../store/useAppStore';

const item = (id: string): ChatItem => ({
  id, wsId: 'w', title: id, group: 'Today', model: 'Pi', status: 'running', unread: false,
  loaded: true, queuedMsg: null,
  turns: [{ id: 't', userText: 'hello', reply: '', stats: '', steps: [], changedFiles: [] }]
});
const current = () => app.getState().hosts[0]!.chats[0]!;

it('allows absolute paths in prompts but reserves the first word for slash commands', () => {
  const commands = [{ name: '/custom/run', source: 'extension' as const, description: 'custom' }];
  for (const input of ['/tmp/a.txt 读一下', '/ctx-test/my folder', '//server/share', 'C:\\a.txt', '普通文本']) {
    expect(isSlashCommand(input, commands)).toBe(false);
  }
  for (const input of ['/', '/name /tmp/a', '/ctx-status', '/new\n/tmp/a', '/custom/run abc', '/skill:x']) {
    expect(isSlashCommand(input, commands)).toBe(true);
  }
});

describe('composer drafts and asynchronous controls', () => {
  beforeEach(() => {
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    app.setState({
      activeHostId: 'h', activeChatId: 'a', connectedHostId: 'h', steerMode: 'queue', fileUploadsSupported: true,
      hosts: [{ id: 'h', name: 'test', shortStatus: '', status: 'online', detail: '',
        workspaces: [{ id: 'w', path: '/repo', name: 'repo', files: [], branch: 'main' }],
        chats: [item('a'), item('b')] }],
      showToast: vi.fn()
    });
  });
  afterEach(() => {
    for (const host of ['h', 'other']) {
      setAttachmentDraft(composerKey({ hostId: host, chatId: null, workspaceId: '' }), []);
      removeWorkspaceDraft(host, 'w');
      removeWorkspaceDraft(host, 'other');
      for (const id of ['pending-local', 'a', 'b', null]) {
        setComposerDraft(host, id, '');
        setAttachmentDraft(composerKey({ hostId: host, chatId: id, workspaceId: 'w' }), []);
      }
    }
    vi.restoreAllMocks();
  });

  it('isolates hosts, saved sessions and blank conversations, including a pending-to-real id transition', () => {
    setComposerDraft('h', 'pending-local', 'editing');
    setComposerDraft('h', null, 'blank');
    setComposerDraft('other', 'a', 'other host');
    rebindComposerDraft('h', 'pending-local', 'a');
    expect(getComposerDraft('h', 'pending-local')).toBe('');
    expect(getComposerDraft('h', 'a')).toBe('editing');
    expect(getComposerDraft('h', 'b')).toBe('');
    expect(getComposerDraft('other', 'a')).toBe('other host');
    expect(getComposerDraft('h', null)).toBe('blank');
  });

  function prepare(chatId: string | null): PreparedAttachments {
    return {
      hostId: 'h', workspaceId: 'w', chatId, original: '',
      files: [newAttachment(new File(['hello'], 'hello.txt'))],
      receipts: [{ uploadId: 'file-handle', name: 'hello.txt', path: '/private/hello.txt', size: 5 }]
    };
  }

  it('binds text entered before choosing a workspace only once and only on the original host', () => {
    const first = prepare(null);
    const other = { ...first, workspaceId: 'other' };
    setComposerDraft('h', null, 'unassigned');
    setDraftText(composerKey(first), 'existing');
    bindUnassignedDraft({ ...first, hostId: 'other' });
    bindUnassignedDraft(prepare('a'));
    expect(getComposerDraft('h', null)).toBe('unassigned');
    bindUnassignedDraft(first);
    bindUnassignedDraft(other);
    expect(getComposerDraft('h', null)).toBe('');
    expect(getDraftText(composerKey(first))).toBe('unassigned\n\nexisting');
    expect(getDraftText(composerKey(other))).toBe('');
    expect(getDraftText(composerKey(prepare('a')))).toBe('');
  });

  it('binds an attachment-only draft to the first workspace once, never to a session or different host', () => {
    const first = prepare(null);
    const pending = composerKey({ ...first, workspaceId: '' });
    const local = newAttachment(new File(['saved'], 'first.txt'));
    setAttachmentDraft(pending, [local]);
    setAttachmentDraft(composerKey(first), first.files);
    for (const scope of [prepare('a'), { ...first, hostId: 'other' }, { ...first, workspaceId: '' }]) {
      bindUnassignedDraft(scope);
      expect(getAttachmentDraft(pending)).toEqual([local]);
    }
    bindUnassignedDraft(first);
    const second = { ...first, workspaceId: 'other' };
    bindUnassignedDraft(second);
    expect(getAttachmentDraft(pending)).toEqual([]);
    expect(getAttachmentDraft(composerKey(first))).toEqual([local, ...first.files]);
    expect(getAttachmentDraft(composerKey(second))).toEqual([]);
  });

  it('releases a removed workspace draft without discarding saved sessions or other workspaces', async () => {
    const first = prepare(null);
    const other = { ...first, workspaceId: 'other' };
    for (const scope of [first, other, prepare('a')]) {
      setDraftText(composerKey(scope), 'keep me');
      setAttachmentDraft(composerKey(scope), scope.files);
    }
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ removed: true });
    expect(await app.getState().removeWorkspace('w')).toBe(true);
    expect(getDraftText(composerKey(first))).toBe('');
    expect(getAttachmentDraft(composerKey(first))).toEqual([]);
    expect(getDraftText(composerKey(other))).toBe('keep me');
    expect(getAttachmentDraft(composerKey(other))).toEqual(other.files);
    expect(getComposerDraft('h', 'a')).toBe('keep me');
    expect(getAttachmentDraft(composerKey(prepare('a')))).toHaveLength(1);
  });

  it.each(['h', 'other'])('discards only a failed draft’s uploads on its own Host (connected to %s)', async connected => {
    const batch = prepare('pending-local');
    const target = vi.spyOn(liveTransport, 'targetHostId', 'get').mockReturnValue('h');
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValueOnce({ uploadId: 'file-handle', offset: 5 })
      .mockResolvedValueOnce(batch.receipts[0]).mockResolvedValue({ ok: true });
    await uploadAttachments({
      transport: liveTransport, hostId: 'h', target: { workspaceId: 'w' }, files: batch.files,
      signal: new AbortController().signal, onProgress() {}
    });
    const other = prepare(null);
    setAttachmentDraft(composerKey(other), other.files);
    setAttachmentDraft(composerKey(batch), batch.files);
    target.mockReturnValue(connected);
    rpc.mockClear();
    expect(await app.getState().deleteChat('pending-local')).toBe(true);
    expect(getAttachmentDraft(composerKey(batch))).toHaveLength(0);
    expect(getAttachmentDraft(composerKey(other))).toEqual(other.files);
    expect(rpc.mock.calls.map(([req]) => req)).toEqual(connected === 'h'
      ? [{ method: 'attachments.cancel', params: { uploadId: 'file-handle' } }] : []);
  });

  it('preserves files during pending-to-real transitions, even without text, and releases them on deletion', async () => {
    const batch = prepare('pending-local');
    const next = prepare('a');
    setAttachmentDraft(composerKey(batch), batch.files);
    setAttachmentDraft(composerKey(next), next.files);
    rebindComposerDraft('h', 'pending-local', 'a');
    expect(getAttachmentDraft(composerKey(batch))).toEqual([]);
    expect(getAttachmentDraft(composerKey(next))).toEqual([...batch.files, ...next.files]);
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ ok: true, deleted: true });
    expect(await app.getState().deleteChat('a')).toBe(true);
    expect(getAttachmentDraft(composerKey(next))).toEqual([]);
  });

  it('never submits files from another workspace, session, Host, or to an older Host', () => {
    const batch = prepare('a');
    const rpc = vi.spyOn(liveTransport, 'rpc');
    const send = app.getState().sendMessageOrCommand;
    expect(send('', { ...batch, hostId: 'other' })).toBe(false);
    expect(send('', { ...batch, workspaceId: 'other' })).toBe(false);
    expect(send('', { ...batch, chatId: 'b' })).toBe(false);
    app.setState({ fileUploadsSupported: false });
    expect(send('', batch)).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('queues only receipt IDs and restores files to their original draft on rejection', async () => {
    const batch = prepare('a');
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValue(new Error('rejected'));
    expect(app.getState().sendMessageOrCommand('', batch)).toBe(true);
    const later = prepare('a').files;
    setAttachmentDraft(composerKey(batch), later);
    app.getState().selectChat('b');
    await new Promise(r => setTimeout(r, 0));
    expect(rpc).toHaveBeenCalledWith({
      method: 'sessions.prompt', params: { sessionId: 'a', text: '', streamingBehavior: 'followUp', attachmentIds: ['file-handle'] }
    });
    expect(getAttachmentDraft(composerKey(batch))).toEqual([...batch.files, ...later]);
    expect(getAttachmentDraft(composerKey(prepare('b')))).toEqual([]);
    expect(getComposerDraft('h', 'a')).toBe('');
  });

  it('preserves text typed during recall and drops drafts on confirmed deletion', async () => {
    setComposerDraft('h', 'a', 'already typing');
    restoreComposerDraft('h', 'a', 'recalled', true);
    restoreComposerDraft('h', 'a', 'recalled', true);
    expect(getComposerDraft('h', 'a')).toBe('recalled\n\nalready typing');
    vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true, deleted: true });
    expect(await app.getState().deleteChat('a')).toBe(false);
    expect(getComposerDraft('h', 'a')).toContain('recalled');
    expect(await app.getState().deleteChat('a')).toBe(true);
    expect(getComposerDraft('h', 'a')).toBe('');
  });

  it('keeps a running turn on abort failure, deduplicates repeated requests and respects a host switch', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('host busy')).mockResolvedValue({ aborted: true });
    const a = app.getState().abortActiveChat();
    const b = app.getState().abortActiveChat();
    expect(current().status).toBe('running');
    await Promise.all([a, b]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(current().status).toBe('running');
    expect(app.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('host busy'));
    app.setState({ connectedHostId: 'other' });
    await app.getState().abortActiveChat();
    expect(rpc).toHaveBeenCalledTimes(1);
    app.setState({ connectedHostId: 'h' });
    await app.getState().abortActiveChat();
    expect(current().status).toBe('idle');
  });

  it('keeps a later turn running when an earlier abort completes late', async () => {
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ aborted: true });
    const pending = app.getState().abortActiveChat();
    const next = { ...current(), turns: [{ ...current().turns[0]!, id: 'new' }] };
    app.setState({ hosts: [{ ...app.getState().hosts[0]!, chats: [next] }] });
    await pending;
    expect(current().status).toBe('running');
  });

  it('returns every unsent message to a failed creation after switching to a different chat', async () => {
    app.setState({ activeChatId: null, blankWsId: 'w' });
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('create failed'));
    expect(app.getState().sendMessageOrCommand('first')).toBe(true);
    const temp = app.getState().activeChatId!;
    expect(app.getState().sendMessageOrCommand('second')).toBe(true);
    expect(app.getState().sendMessageOrCommand('third')).toBe(true);
    setComposerDraft('h', temp, 'typing');
    app.getState().selectChat('b');
    await new Promise(r => setTimeout(r, 0));
    expect(getComposerDraft('h', temp)).toBe('first\n\nsecond\n\nthird\n\ntyping');
    expect(getComposerDraft('h', 'b')).toBe('');
    expect(rpc).toHaveBeenCalledOnce();
    setComposerDraft('h', temp, '');
  });

  it('rolls back a rejected optimistic turn and keeps typed text when the Host never accepted it', async () => {
    const host = app.getState().hosts[0]!;
    app.setState({ hosts: [{ ...host, chats: [{ ...current(), status: 'idle', totalTurns: 1 }] }] });
    vi.spyOn(liveTransport, 'rpc').mockRejectedValue(new Error('rejected'));
    expect(app.getState().sendMessageOrCommand('correct me')).toBe(true);
    expect(current().totalTurns).toBe(2);
    setComposerDraft('h', 'a', 'additional');
    await new Promise(r => setTimeout(r, 0));
    expect(current().turns).toHaveLength(1);
    expect(current().totalTurns).toBe(1);
    expect(current().status).toBe('idle');
    expect(getComposerDraft('h', 'a')).toBe('correct me\n\nadditional');
  });

  it('returns failed queued input only to the source and does not overwrite a later draft', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValue(new Error('lost'));
    expect(app.getState().sendMessageOrCommand('queued')).toBe(true);
    expect(current().queuedMsg).toBe('queued');
    setComposerDraft('h', 'a', 'new draft');
    app.getState().selectChat('b');
    await new Promise(r => setTimeout(r, 0));
    expect(current().queuedMsg).toBeNull();
    expect(getComposerDraft('h', 'a')).toBe('queued\n\nnew draft');
    expect(getComposerDraft('h', 'b')).toBe('');
    expect(rpc).toHaveBeenCalledOnce();
  });
});
