import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveTransport, useAppStore as app, type ChatItem, type ChatTurn, type HostItem } from '../store/useAppStore';
import { MAX_INACTIVE_CHARS, MAX_INACTIVE_CHATS, MAX_LOADED_CHARS, trimInactiveHistories, mergeHistoryPage } from '../store/sessionHistory';

const turn = (id: string, n = 0): ChatTurn => ({
  id, userText: id, reply: 'answer', stats: '', steps: [], changedFiles: [], entryStart: n, entryEnd: n + 2
});
const item = (id: string, extra: Partial<ChatItem> = {}): ChatItem => ({
  id, wsId: 'w', group: 'Today', title: id, status: 'idle', unread: false, model: 'Pi',
  turns: [], loaded: false, queuedMsg: null, ...extra
});
const host = (chats: ChatItem[], id = 'h'): HostItem => ({
  id, name: id, status: 'online', shortStatus: '', detail: '', workspaces: [], chats
});
const snapshot = (text: string) => ({
  entries: [{ id: text, type: 'message', message: { role: 'user', content: text } }],
  totalTurns: 1, startEntryIndex: 12, endEntryIndex: 14, hasMore: true,
  streamId: 'w1', maxSeq: 4, running: false
});
function delayed() {
  let resolve!: (result: ReturnType<typeof snapshot>) => void;
  const promise = new Promise<ReturnType<typeof snapshot>>(r => { resolve = r; });
  return { promise, resolve };
}
const first = () => app.getState().hosts[0]!.chats[0]!;

describe('Session history cache and request ordering', () => {
  beforeEach(() => {
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    app.setState({
      activeHostId: 'h', connectedHostId: 'h', activeChatId: null, pendingUiRequests: [],
      hosts: [host([item('a'), item('b')])], showToast: vi.fn()
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('limits idle tails by recency, and does not discard running, local, queued or offline work', () => {
    const loaded = (id: string, patch: Partial<ChatItem> = {}) => item(id, { loaded: true, turns: [turn(id)], ...patch });
    const many = Array.from({ length: 20 }, (_, i) => loaded(String(i), { historyAccess: i + 10 }));
    const protectedChats = [
      loaded('running', { status: 'running' }), loaded('pending-local'), loaded('queued', { queuedMsg: 'waiting' }),
      loaded('failed', { createFailed: true }), loaded('dialog')
    ];
    const all = [...many, ...protectedChats];
    app.setState({ hosts: [host(all)], connectedHostId: null });
    app.getState().selectChat('0');
    expect(app.getState().hosts[0]!.chats.filter(c => !c.loaded)).toEqual([]);
    const result = trimInactiveHistories(all, '0', [{ sessionId: 'dialog' }]);
    expect(result.filter(c => c.loaded)).toEqual([many[0], ...many.slice(-MAX_INACTIVE_CHATS), ...protectedChats]);
  });

  it('counts large tool details and thinking and resets both pagination cursors on eviction', () => {
    const huge = item('a', {
      loaded: true, hasOlderTurns: true, hasNewerTurns: true, oldestEntryIndex: 12, newestEntryIndex: 18,
      turns: [{ ...turn('1'), thinking: 't'.repeat(MAX_INACTIVE_CHARS / 2),
        steps: [{ kind: 'edit', text: 'edit', diff: 'd'.repeat(MAX_INACTIVE_CHARS / 2) }] }]
    });
    const evicted = trimInactiveHistories([huge], null, [])[0]!;
    expect(evicted).toMatchObject({ loaded: false, turns: [], hasOlderTurns: undefined, hasNewerTurns: undefined,
      oldestEntryIndex: undefined, newestEntryIndex: undefined });
    expect(trimInactiveHistories([huge], 'a', [])[0]).toBe(huge);
  });

  it('preserves a visible anchor when trimming history by text size in either direction', () => {
    const huge = { ...turn('middle', 4), reply: 'x'.repeat(MAX_LOADED_CHARS) };
    const older = turn('older', 2);
    const newer = turn('newer', 6);
    expect(mergeHistoryPage(item('a', { turns: [huge, newer] }), [older], true, 2, 4, snapshot('a')))
      .toMatchObject({ turns: [older, huge], hasNewerTurns: true, newestEntryIndex: 6 });
    expect(mergeHistoryPage(item('a', { turns: [older, huge] }), [newer], false, 6, 8, snapshot('a')))
      .toMatchObject({ turns: [huge, newer], hasOlderTurns: true, oldestEntryIndex: 4 });
  });

  it('shares a pending load and does not write old history into another host with a matching chat id', async () => {
    const load = delayed();
    const rpc = vi.spyOn(liveTransport, 'rpc').mockReturnValue(load.promise);
    app.getState().selectChat('a');
    app.getState().selectChat('b');
    app.getState().selectChat('a');
    expect(rpc).toHaveBeenCalledTimes(2);
    app.setState({ activeHostId: 'h2', connectedHostId: 'h2', hosts: [host([item('a')], 'h2')] });
    load.resolve(snapshot('wrong'));
    await load.promise;
    expect(first()).toMatchObject({ turns: [], loaded: false });
  });

  it('keeps a live user turn and its stream sequence if an earlier open finishes after send', async () => {
    const load = delayed();
    vi.spyOn(liveTransport, 'rpc').mockReturnValue(load.promise);
    app.getState().selectChat('a');
    const live = { ...first(), turns: [turn('just sent')], status: 'running' as const, lastEventSeq: 7 };
    app.setState({ hosts: [host([live])] });
    load.resolve(snapshot('previous'));
    await load.promise;
    expect(first().turns.map(t => t.userText)).toEqual(['previous', 'just sent']);
    expect(first()).toMatchObject({ status: 'running', loaded: true, lastEventSeq: 7, totalTurns: 2 });
  });

  it('never lets a slow older page replace a more recent jump to latest, even with the same cursor', async () => {
    const load = delayed();
    vi.spyOn(liveTransport, 'rpc').mockReturnValueOnce(load.promise).mockResolvedValueOnce(snapshot('latest'));
    app.setState({ hosts: [host([item('a', { loaded: true, turns: [turn('old')], oldestEntryIndex: 12, hasOlderTurns: true })])] });
    const previous = app.getState().loadOlderTurns('a');
    await app.getState().jumpToLatestTurns('a');
    load.resolve(snapshot('too late'));
    await previous;
    expect(first().turns.map(t => t.userText)).toEqual(['latest']);
    expect(first().loadingOlderTurns).toBe(false);
  });

  it('allows retry of a failed open and does not issue any paging requests against the wrong host', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('network lost')).mockResolvedValue(snapshot('ok'));
    app.getState().selectChat('a');
    await new Promise(r => setTimeout(r, 0));
    expect(first().historyError).toBe('network lost');
    app.getState().selectChat('a');
    await new Promise(r => setTimeout(r, 0));
    expect(first()).toMatchObject({ loaded: true, historyError: undefined });
    app.setState({ connectedHostId: 'other' });
    await app.getState().loadOlderTurns('a');
    await app.getState().jumpToLatestTurns('a');
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('reclaims an unbroken live conversation only at a confirmed on-disk cursor', async () => {
    const turns = Array.from({ length: 121 }, (_, i) => turn('local-' + i));
    const chat = item('a', { loaded: true, turns, totalTurns: 121, status: 'running' });
    app.setState({ activeChatId: 'a', hosts: [host([chat])] });
    const turnRanges = Array.from({ length: 60 }, (_, i) => ({
      start: 123 + 2 * i, end: 125 + 2 * i, userEntryId: 'u' + (61 + i)
    }));
    const rpc = vi.spyOn(liveTransport, 'rpc')
      .mockResolvedValueOnce({ totalTurns: 120, startEntryIndex: 123, turnRanges, hasMore: true })
      .mockResolvedValue({ totalTurns: 121, startEntryIndex: 123, turnRanges, hasMore: true });
    const settle = async (seq: number) => {
      app.getState().handleLiveHostEvent({ type: 'session_event', sessionId: 'a', seq, event: { type: 'agent_end' } });
      await new Promise(r => setTimeout(r, 0));
    };
    await settle(1);
    expect(first().turns).toHaveLength(121);
    await settle(2);
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      method: 'sessions.get', params: expect.objectContaining({ rangesOnly: true, tailTurns: 60 })
    }));
    expect(first().turns).toHaveLength(60);
    expect(first().turns.at(-1)).toMatchObject({ id: 'local-120', userEntryId: 'u120', reply: 'answer' });
    expect(first()).toMatchObject({ oldestEntryIndex: 123, hasOlderTurns: true, totalTurns: 121 });
    await settle(3);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('does not release anything if a new prompt arrives during a persistence check', async () => {
    const turns = Array.from({ length: 130 }, (_, i) => turn('t' + i));
    app.setState({ activeChatId: 'a', hosts: [host([item('a', { loaded: true, turns, totalTurns: 130 })])] });
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({
      totalTurns: 130, hasMore: true, startEntryIndex: 259, turnRanges: [{ start: 259, end: 261 }]
    });
    app.getState().handleLiveHostEvent({ type: 'session_event', sessionId: 'a', seq: 5, event: { type: 'agent_end' } });
    app.getState().sendMessageOrCommand('new prompt');
    await new Promise(r => setTimeout(r, 0));
    expect(first().turns).toHaveLength(131);
    expect(first().turns.at(-1)?.userText).toBe('new prompt');
  });
});
