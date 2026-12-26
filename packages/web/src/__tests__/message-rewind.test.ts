import { composerKey } from '../store/composerScope';
import { getComposerDraft, setComposerDraft } from '../store/composerDrafts';
import { attachmentPrompt } from '@pi-go/protocol';
import { getAttachmentDraft, setAttachmentDraft } from '../store/attachmentDrafts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;

beforeAll(async () => {
  if (typeof globalThis.localStorage === 'undefined') {
    const bag = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => bag.get(k) ?? null,
        setItem: (k: string, v: string) => bag.set(k, String(v)),
        removeItem: (k: string) => bag.delete(k)
      }
    });
  }
  const mod = await import('../store/useAppStore');
  liveTransport = mod.liveTransport;
  useAppStore = mod.useAppStore;
});

describe('Web Store: rewindTurn (recall & edit / regenerate) and forkFromTurn', () => {
  let toasts: string[] = [];

  beforeEach(() => {
    toasts = [];
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 1 个工作区',
          workspaces: [{ id: 'ws-1', name: 'repo', path: '/tmp/repo', branch: 'main', files: [] }],
          chats: [
            {
              id: 'sess-1',
              wsId: 'ws-1',
              group: '今天',
              title: 'Demo Chat',
              status: 'running',
              unread: false,
              model: 'Pi RPC',
              loaded: true,
              turns: [
                {
                  id: 't-u1',
                  userEntryId: 'u1',
                  userText: 'first message',
                  steps: [],
                  reply: 'first reply',
                  stats: '',
                  changedFiles: []
                },
                {
                  id: 't-live-2',
                  userText: 'second message with typo',
                  steps: [],
                  reply: 'partial reply…',
                  stats: '',
                  changedFiles: []
                }
              ],
              queuedMsg: null
            }
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      fileUploadsSupported: true,
      attachmentRecall: true,
      activeChatId: 'sess-1',
      pendingDraftRestore: null,
      showToast: (m: string) => toasts.push(m)
    });
  });

  afterEach(() => {
    for (const chatId of ['sess-1', 'sess-next']) {
      setAttachmentDraft(composerKey({ hostId: 'h1', chatId, workspaceId: 'ws-1' }), []);
    }
    vi.restoreAllMocks();
  });

  const image = { name: 'photo', path: '/private/photo', size: 20, imageType: 'image/png', uploadId: 'ref-new' } as const;
  const withFiles = attachmentPrompt('test photo', [image]);
  function setMessage() {
    const host = useAppStore.getState().hosts[0]!;
    const source = host.chats[0]!;
    useAppStore.setState({ hosts: [{ ...host, chats: [{ ...source, turns: [
      source.turns[0]!, { ...source.turns[1]!, userText: withFiles }
    ] }] }] });
  }

  it('requires server-side attachment checks before rewinding for regeneration', async () => {
    setMessage();
    useAppStore.setState({ attachmentRecall: false });
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValue(new Error('expired'));
    const regenerate = () => useAppStore.getState().rewindTurn('t-live-2', { resendText: withFiles });
    expect((await regenerate()).ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    useAppStore.setState({ attachmentRecall: true });
    expect((await regenerate()).ok).toBe(false);
    expect(rpc.mock.calls[0]![0]).toMatchObject({ method: 'sessions.rewind', params: { requireAttachments: true } });
    expect(useAppStore.getState().hosts[0]!.chats[0]!.turns).toHaveLength(2);
  });

  it('regenerates using only Host-issued file handles and the original plain text', async () => {
    setMessage();
    const rpc = vi.spyOn(liveTransport, 'rpc')
      .mockResolvedValueOnce({ ok: true, rewound: true, text: withFiles, attachments: [image], remainingTurns: 1 })
      .mockResolvedValue({ ok: true });
    await useAppStore.getState().rewindTurn('t-live-2', { resendText: withFiles });
    expect(rpc.mock.calls[1]![0]).toEqual({
      method: 'sessions.prompt', params: { sessionId: 'sess-1', text: 'test photo', attachmentIds: [image.uploadId] }
    });
  });

  it('puts retained files only in the new draft when forking a conversation', async () => {
    setMessage();
    vi.spyOn(liveTransport, 'rpc')
      .mockResolvedValueOnce({ ok: true, sessionId: 'sess-next', text: withFiles, attachments: [image] })
      .mockResolvedValue({ sessions: [], entries: [] });
    expect(await useAppStore.getState().forkFromTurn('t-live-2')).toBe(true);
    const draft = (chatId: string) => getAttachmentDraft(composerKey({ hostId: 'h1', chatId, workspaceId: 'ws-1' }));
    expect(draft('sess-next')[0]?.file).toEqual(image);
    expect(draft('sess-1')).toEqual([]);
    expect(useAppStore.getState().pendingDraftRestore?.text).toBe('test photo');
  });

  it('recalls a live latest turn by userIndexFromEnd + expectedText, removes it, and restores composer draft with focus', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      return {
        ok: true,
        rewound: true,
        inMemoryOnly: false,
        text: 'second message with typo',
        remainingEntries: 3,
        remainingTurns: 1
      } as never;
    });

    const res = await useAppStore.getState().rewindTurn('t-live-2');
    expect(res).toEqual({ ok: true, text: 'second message with typo' });
    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.rewind',
      params: {
        sessionId: 'sess-1',
        userIndexFromEnd: 0,
        expectedText: 'second message with typo'
      }
    });

    const chat = useAppStore.getState().hosts[0]!.chats[0]!;
    expect(chat.status).toBe('idle');
    expect(chat.turns.map((t) => t.id)).toEqual(['t-u1']);
    expect(useAppStore.getState().pendingDraftRestore).toMatchObject({
      text: 'second message with typo',
      force: true,
      focus: true
    });
  });

  it('rewinds by exact userEntryId and immediately resends when resendText is provided (regenerate)', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      if (req.method === 'sessions.rewind') {
        return {
          ok: true,
          rewound: true,
          text: 'first message',
          remainingEntries: 1,
          remainingTurns: 0
        } as never;
      }
      return { ok: true } as never;
    });

    const res = await useAppStore.getState().rewindTurn('t-u1', { resendText: 'first message' });
    expect(res.ok).toBe(true);
    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.rewind',
      params: { sessionId: 'sess-1', entryId: 'u1', expectedText: 'first message' }
    });
    expect(rpcCalls[1]).toMatchObject({
      method: 'sessions.prompt',
      params: { sessionId: 'sess-1', text: 'first message' }
    });
    expect(useAppStore.getState().pendingDraftRestore).toBeNull();
    const chat = useAppStore.getState().hosts[0]!.chats[0]!;
    expect(chat.turns).toHaveLength(1);
    expect(chat.turns[0]!.userText).toBe('first message');
  });

  it('forks from a specific turn using its exact userEntryId and restores text to composer', async () => {
    const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    vi.spyOn(liveTransport, 'rpc').mockImplementation(async (req) => {
      rpcCalls.push(req as { method: string; params?: Record<string, unknown> });
      if (req.method === 'sessions.fork') {
        return {
          ok: true,
          cancelled: false,
          sessionId: 'sess-fork-u1',
          oldSessionId: 'sess-1',
          text: 'first message'
        } as never;
      }
      if (req.method === 'sessions.list') {
        return { sessions: [] } as never;
      }
      if (req.method === 'sessions.get') {
        return { mode: 'snapshot', entries: [] } as never;
      }
      return { ok: true } as never;
    });

    const ok = await useAppStore.getState().forkFromTurn('t-u1');
    expect(ok).toBe(true);
    expect(rpcCalls[0]).toMatchObject({
      method: 'sessions.fork',
      params: { sessionId: 'sess-1', entryId: 'u1' }
    });
    expect(useAppStore.getState().activeChatId).toBe('sess-fork-u1');
    expect(useAppStore.getState().pendingDraftRestore).toMatchObject({
      text: 'first message',
      force: true,
      focus: true
    });
  });

  it('does not regenerate into another session and returns the text when the source is reopened', async () => {
    const state = useAppStore.getState();
    const host = state.hosts[0]!;
    const [source] = host.chats;
    useAppStore.setState({ hosts: [{ ...host, chats: [
      { ...source!, totalTurns: 2 }, { ...source!, id: 'other', turns: [], status: 'idle' }
    ] }] });
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({
      ok: true, rewound: true, text: 'second message with typo', remainingTurns: 1
    });
    const pending = state.rewindTurn('t-live-2', { resendText: 'second message with typo' });
    state.selectChat('other');
    await pending;
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0]![0]).toMatchObject({ params: { expectedUserTurns: 2 } });
    expect(useAppStore.getState().activeChatId).toBe('other');
    expect(useAppStore.getState().pendingDraftRestore).toBeNull();
    state.selectChat('sess-1');
    expect(getComposerDraft('h1', 'sess-1')).toBe('second message with typo');
    setComposerDraft('h1', 'sess-1', '');
  });

  it.each(['switch', 'failed page', 'other client'])('does not send on a stale post-rewind refresh: %s', async scenario => {
    const state = useAppStore.getState();
    const host = state.hosts[0]!;
    const chat = host.chats[0]!;
    // Recalling the first visible turn leaves only older turns on disk.
    useAppStore.setState({ hosts: [{ ...host, chats: [
      { ...chat, totalTurns: 2, turns: chat.turns.slice(1), hasOlderTurns: true },
      { ...chat, id: 'other', turns: [], status: 'idle' }
    ] }] });
    let finish!: (result: unknown) => void;
    let fail!: (error: Error) => void;
    const reload = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    const rpc = vi.spyOn(liveTransport, 'rpc')
      .mockResolvedValueOnce({ ok: true, rewound: true, text: 'second message with typo', remainingTurns: 1 })
      .mockReturnValueOnce(reload);
    const pending = state.rewindTurn('t-live-2', { resendText: 'second message with typo' });
    await Promise.resolve();
    expect(rpc.mock.calls[1]?.[0].method).toBe('sessions.get');
    expect(state.sendMessageOrCommand('too early')).toBe(false);
    if (scenario === 'switch') state.selectChat('other');
    if (scenario === 'failed page') fail(new Error('connection lost'));
    else finish({ entries: [], totalTurns: scenario === 'other client' ? 2 : 1 });
    expect((await pending).ok).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(getComposerDraft('h1', 'sess-1')).toBe('second message with typo');
    expect(getComposerDraft('h1', 'other')).toBe('');
    setComposerDraft('h1', 'sess-1', '');
  });

  it('does not repeat a pending rewind or cut local history on a failed acknowledgement', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ ok: false });
    const state = useAppStore.getState();
    const pending = state.rewindTurn('t-u1');
    const again = state.rewindTurn('t-u1');
    expect(state.sendMessageOrCommand('do not send')).toBe(false);
    expect(await again).toEqual({ ok: false });
    expect(await pending).toEqual({ ok: false });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().hosts[0]!.chats[0]!.turns).toHaveLength(2);
  });

  it('does not switch back or send a second RPC when changing devices during fork', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ ok: true, sessionId: 'fork' });
    const state = useAppStore.getState();
    const pending = state.forkFromTurn('t-u1');
    useAppStore.setState({ connectedHostId: 'other', activeHostId: 'other', activeChatId: null });
    await pending;
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().activeChatId).toBeNull();
    expect(useAppStore.getState().pendingDraftRestore).toBeNull();
  });

  it('does not silently fork the latest message when a historical turn has no stable id', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc');
    const host = useAppStore.getState().hosts[0]!;
    useAppStore.setState({ hosts: [{ ...host, chats: [{ ...host.chats[0]!, hasNewerTurns: true }] }] });
    expect(await useAppStore.getState().forkFromTurn('t-live-2')).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('reloads a second client after a rewind without restoring the first client’s draft', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ entries: [], totalTurns: 0, running: false });
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event', sessionId: 'sess-1', seq: 0, event: { type: 'session_rewound', remainingTurns: 0 }
    });
    await new Promise(r => setTimeout(r, 0));
    expect(rpc).toHaveBeenCalledOnce();
    expect(useAppStore.getState().hosts[0]!.chats[0]).toMatchObject({ loaded: true, turns: [], status: 'idle' });
    expect(useAppStore.getState().pendingDraftRestore).toBeNull();
  });
});
