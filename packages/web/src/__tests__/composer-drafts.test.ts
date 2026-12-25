import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getComposerDraft, rebindComposerDraft, restoreComposerDraft, setComposerDraft } from '../store/composerDrafts';
import { liveTransport, useAppStore as app, type ChatItem } from '../store/useAppStore';

const item = (id: string): ChatItem => ({
  id, wsId: 'w', title: id, group: 'Today', model: 'Pi', status: 'running', unread: false,
  loaded: true, queuedMsg: null,
  turns: [{ id: 't', userText: 'hello', reply: '', stats: '', steps: [], changedFiles: [] }]
});
const current = () => app.getState().hosts[0]!.chats[0]!;

describe('composer drafts and asynchronous controls', () => {
  beforeEach(() => {
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    app.setState({
      activeHostId: 'h', activeChatId: 'a', connectedHostId: 'h', steerMode: 'queue',
      hosts: [{ id: 'h', name: 'test', shortStatus: '', status: 'online', detail: '',
        workspaces: [{ id: 'w', path: '/repo', name: 'repo', files: [], branch: 'main' }],
        chats: [item('a'), item('b')] }],
      showToast: vi.fn()
    });
  });
  afterEach(() => {
    for (const host of ['h', 'other']) {
      for (const id of ['pending-local', 'a', 'b', null]) setComposerDraft(host, id, '');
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
