import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPendingStreamDeltas, liveTransport, useAppStore as app, type ChatItem } from '../store/useAppStore';
import { parseSessionEntries } from '../store/sessionEntries';

const chat = (overrides: Partial<ChatItem> = {}): ChatItem => ({
  id: 'a', wsId: 'w', group: 'Today', title: 'A', model: 'Pi', status: 'idle',
  unread: false, loaded: true, totalTurns: 1, queuedMsg: null,
  turns: [{ id: 'one', userText: 'first', reply: 'saved', stats: '', steps: [], changedFiles: [] }],
  ...overrides
});
const state = app.getState;
const current = () => state().hosts[0]!.chats[0]!;
function setup(overrides?: Partial<ChatItem>) {
  app.setState({
    activeHostId: 'h', connectedHostId: 'h', activeChatId: 'a', pendingUiRequests: [],
    hosts: [{ id: 'h', name: 'h', status: 'online', shortStatus: '', detail: '', workspaces: [], chats: [chat(overrides)] }],
    showToast: vi.fn()
  });
}
const emit = (seq: number, type: string, data: Record<string, unknown> = {}) =>
  state().handleLiveHostEvent({ type: 'session_event', sessionId: 'a', seq, streamId: 'stream', event: { type, ...data } });
const user = (seq: number, text: string) =>
  emit(seq, 'message_start', { message: { role: 'user', content: [{ type: 'text', text }] } });
const snapshot = {
  entries: [
    { type: 'message', message: { role: 'user', content: 'first' } },
    { type: 'message', message: { role: 'assistant', content: 'saved' } },
    { type: 'message', message: { role: 'user', content: 'second' } },
    { type: 'message', message: { role: 'assistant', content: 'remote' } }
  ],
  totalTurns: 2, startEntryIndex: 0, endEntryIndex: 4, running: false, streamId: 'stream', maxSeq: 4
};

describe('two clients on the same session', () => {
  beforeEach(() => {
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    setup();
  });
  afterEach(() => {
    flushPendingStreamDeltas();
    app.setState({ historyReader: null });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const toolCall = {
    role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'read', id: 'tool' }],
    usage: { input: 60, output: 20, cacheRead: 40, cost: { total: 0.00024 } }
  };
  const answer = {
    role: 'assistant', stopReason: 'stop', content: 'done',
    usage: { input: 50, output: 20, cacheRead: 40, cacheWrite: 10, cost: { total: 0.00024 } }
  };
  const total = {
    input: 110, output: 40, cacheRead: 80, cacheWrite: 10, totalTokens: 240, cost: 0.00048,
    latestInput: 100, requests: 2
  };

  it('counts tool and answer usage once during streaming, on settlement and after reload', () => {
    const messages = [{ role: 'user', content: 'second' }, toolCall, { role: 'toolResult', content: 'read' }, answer];
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'message_start', { message: { role: 'assistant' } });
    emit(4, 'message_end', { message: toolCall });
    emit(4, 'message_end', { message: toolCall });
    emit(5, 'turn_end', { message: toolCall });
    expect(current().turns.at(-1)?.usage?.totalTokens).toBe(120);
    emit(6, 'message_start', { message: { role: 'assistant' } });
    emit(7, 'message_delta', { delta: 'done' });
    emit(8, 'message_end', { message: answer });
    emit(9, 'agent_end', { awaitingSettlement: true, messages });
    emit(10, 'agent_settled', { messages });
    const live = current().turns.at(-1)!;
    expect(live.usage).toMatchObject(total);
    expect(live.reply).toBe('done');
    const history = parseSessionEntries(messages.map(message => ({ type: 'message', message })));
    expect(history.turns[0]?.usage).toEqual(live.usage);
  });

  it('counts all calls after the final user message when only agent_end reports usage', () => {
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'agent_end', { messages: [
      { role: 'user', content: 'first' }, answer, { role: 'user', content: 'second' }, toolCall, answer
    ] });
    expect(current().turns.at(-1)?.usage).toMatchObject(total);
  });

  it('keeps recorded charges for a hidden retry without showing its draft or error', () => {
    const entries = [
      { type: 'message', message: { role: 'user', content: 'hello' } },
      { type: 'message', id: 'failed', message: { ...toolCall, content: 'partial', stopReason: 'error', errorMessage: '503' } },
      { type: 'context_edit', targetId: 'failed', replacement: null },
      { type: 'message', message: answer }
    ];
    const turn = parseSessionEntries(entries).turns[0]!;
    expect(turn.reply).toBe('done');
    expect(turn.usage).toMatchObject(total);
  });

  it('keeps queued turns separate and displays a completed message even without streaming deltas', () => {
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'message_start', { message: { role: 'assistant' } });
    emit(4, 'message_end', { message: answer });
    user(5, 'third');
    emit(6, 'message_start', { message: { role: 'assistant' } });
    emit(7, 'message_end', { message: { ...answer, content: 'last' } });
    emit(8, 'agent_end', { messages: [
      { role: 'user', content: 'second' }, answer, { role: 'user', content: 'third' }, answer
    ] });
    expect(current().turns.slice(-2).map(t => [t.userText, t.reply, t.usage?.totalTokens])).toEqual([
      ['second', 'done', 120], ['third', 'last', 120]
    ]);
    for (const turn of current().turns.slice(-2)) expect(turn.stats).toContain('120 Token');
  });

  it('removes only the failed streaming attempt, keeping work before the retry', () => {
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'message_start', { message: { role: 'assistant' } });
    emit(4, 'message_delta', { delta: 'before tool ' });
    emit(5, 'tool_execution_start', { toolName: 'read', toolCallId: 'read-1' });
    emit(6, 'tool_execution_end', { toolName: 'read', toolCallId: 'read-1', result: 'ok' });
    emit(7, 'message_start', { message: { role: 'assistant' } });
    emit(8, 'message_delta', { delta: 'interrupted' });
    emit(9, 'agent_end', { willRetry: true });
    emit(10, 'agent_start');
    emit(11, 'message_start', { message: { role: 'assistant' } });
    emit(12, 'message_delta', { delta: 'recovered' });
    emit(13, 'agent_settled');
    expect(current().turns.at(-1)).toMatchObject({ reply: 'before tool recovered', steps: [{ toolCallId: 'read-1' }] });
  });

  it('does not restore an omitted retry failure from disk, but still shows a final failure', async () => {
    setup({ loaded: false, turns: [] });
    const entries = [
      snapshot.entries[0],
      { type: 'message', id: 'failed', message: { role: 'assistant', content: 'partial', stopReason: 'error', errorMessage: '503' } },
      { type: 'context_edit', targetId: 'failed', replacement: null },
      snapshot.entries[1], snapshot.entries[2],
      { type: 'message', id: 'final', message: { role: 'assistant', stopReason: 'error', errorMessage: 'failed again' } }
    ];
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ ...snapshot, entries, endEntryIndex: entries.length });
    state().selectChat('a');
    await Promise.resolve();
    expect(current().turns[0]?.reply).toBe('saved');
    expect(current().turns[1]?.reply).toContain('failed again');
  });

  it('shows a terminal error once, after the final retry fails', () => {
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'agent_end', {
      awaitingSettlement: true, willRetry: false,
      messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'exhausted' }]
    });
    expect(current().status).toBe('running');
    expect(current().turns.at(-1)?.reply).toBe('');
    emit(4, 'auto_retry_end', { success: false, finalError: 'exhausted', awaitingSettlement: true });
    emit(5, 'agent_settled');
    expect(current().status).toBe('idle');
    expect(current().turns.at(-1)?.reply.match(/exhausted/g)).toHaveLength(1);
  });

  it('keeps the queue and the same turn across a transient error, retry and compaction', () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue(snapshot);
    setup({ queuedMsg: 'later' });
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'agent_end', {
      willRetry: true,
      messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'try again' }]
    });
    expect(current()).toMatchObject({ status: 'running', queuedMsg: 'later' });
    emit(4, 'auto_retry_start', { attempt: 1 });
    emit(5, 'agent_start');
    emit(6, 'message_delta', { delta: 'recovered' });
    emit(7, 'agent_end', {
      awaitingSettlement: true, willRetry: false,
      messages: [{ role: 'assistant', usage: { input: 10, output: 20 } }]
    });
    expect(current()).toMatchObject({ status: 'running', queuedMsg: 'later' });
    expect(current().turns.at(-1)?.reply).toBe('recovered');
    emit(8, 'auto_compaction_end');
    emit(9, 'agent_settled');
    expect(current()).toMatchObject({ status: 'idle', queuedMsg: null, compactionCount: 1 });
    expect(current().turns.at(-1)?.usage).toMatchObject({ input: 10, output: 20 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('streams a remote prompt into a new turn, including when the prompt text is repeated', () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue(snapshot);
    const saved = current().turns[0];
    emit(1, 'agent_start');
    expect(current().status).toBe('running');
    user(2, 'first');
    user(2, 'first');
    emit(3, 'tool_execution_start', { toolName: 'read', toolCallId: 'r' });
    emit(4, 'message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'remote' } });
    emit(5, 'agent_end');
    expect(current().turns[0]).toBe(saved);
    expect(current().turns).toHaveLength(2);
    expect(current().turns[1]).toMatchObject({ userText: 'first', reply: 'remote', steps: [{ toolName: 'read' }] });
    expect(current()).toMatchObject({ status: 'idle', totalTurns: 2, lastEventSeq: 5 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes once for a worker without user events, frame batching %s', async (batch) => {
    if (batch) vi.stubGlobal('requestAnimationFrame', () => 1);
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue(snapshot);
    const saved = current().turns;
    emit(1, 'agent_start');
    emit(2, 'message_delta', { delta: 'remote' });
    emit(3, 'tool_execution_start', { toolName: 'write' });
    expect(current().turns).toBe(saved);
    emit(4, 'agent_end');
    emit(4, 'agent_end');
    await Promise.resolve();
    expect(current().turns.map(t => t.reply)).toEqual(['saved', 'remote']);
    expect(current()).toMatchObject({ status: 'idle', loaded: true, totalTurns: 2 });
    expect(rpc).toHaveBeenCalledOnce();
  });

  it('loads a changed inactive session on demand and keeps the unread marker until selected', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue(snapshot);
    app.setState({ activeChatId: null });
    emit(1, 'agent_start');
    emit(2, 'message_delta', { delta: 'remote' });
    emit(4, 'agent_end');
    expect(current()).toMatchObject({ loaded: false, unread: true, status: 'idle', turns: [] });
    expect(rpc).not.toHaveBeenCalled();
    state().selectChat('a');
    await Promise.resolve();
    expect(current().turns.map(t => t.reply)).toEqual(['saved', 'remote']);
    expect(current().unread).toBe(false);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it.each([true, false])('keeps a reader on their page across a burst of remote turns, with disk offsets %s', async (persisted) => {
    if (persisted) setup({ turns: [{ ...current().turns[0]!, entryStart: 0, entryEnd: 2 }] });
    const saved = current().turns;
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({
      ...snapshot, entries: snapshot.entries.slice(2), startEntryIndex: 2,
      turnRanges: [{ start: 2, end: 4 }], hasNewer: true, totalTurns: 131
    });
    app.setState({ historyReader: { hostId: 'h', chatId: 'a' } });
    for (let n = 0; n < 130; n++) {
      emit(n * 4 + 1, 'agent_start');
      if (n % 2 === 0) user(n * 4 + 2, 'second');
      emit(n * 4 + 3, 'message_delta', { delta: 'remote' });
      emit(n * 4 + 4, 'agent_end');
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(current().turns).toBe(saved);
    expect(current()).toMatchObject({ hasNewerTurns: true, status: 'idle', lastEventSeq: 520 });
    await state().loadNewerTurns('a');
    const expected = persisted ? { afterEntryIndex: 2 } : { firstTurn: 2 };
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining(expected) }));
    expect(current().turns.map(t => t.reply)).toEqual(['saved', 'remote']);
    expect(current()).toMatchObject({ hasNewerTurns: true, newestEntryIndex: 4, totalTurns: 131 });
    expect(current().nextHistoryTurn).toBeUndefined();
  });

  it('leaves the reading window in place until the user jumps back to latest', async () => {
    setup({ hasNewerTurns: true, newestEntryIndex: 2 });
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue(snapshot);
    const saved = current().turns;
    emit(1, 'agent_start');
    user(2, 'second');
    emit(3, 'message_delta', { delta: 'remote' });
    emit(4, 'agent_end');
    expect(current().turns).toBe(saved);
    expect(current()).toMatchObject({ hasNewerTurns: true, newestEntryIndex: 2, status: 'idle' });
    expect(rpc).not.toHaveBeenCalled();
    await state().jumpToLatestTurns('a');
    expect(current().turns.map(t => t.reply)).toEqual(['saved', 'remote']);
  });

  it('rejects an unrelated tail returned by a legacy Host without a forward turn cursor', async () => {
    setup({ hasNewerTurns: true, nextHistoryTurn: 2 });
    const saved = current().turns;
    vi.spyOn(liveTransport, 'rpc').mockResolvedValue({
      ...snapshot, totalTurns: 150, turnRanges: [{ start: 0, end: 2 }, { start: 2, end: 4 }]
    });
    await state().loadNewerTurns('a');
    expect(current().turns).toBe(saved);
    expect(current()).toMatchObject({ hasNewerTurns: true, nextHistoryTurn: 2, loadingNewerTurns: false });
    expect(state().showToast).toHaveBeenCalledWith(expect.stringContaining('回到最新对话'));
  });

  it('does not pause a different host with a matching session ID', () => {
    app.setState({ historyReader: { hostId: 'elsewhere', chatId: 'a' } });
    emit(1, 'agent_start');
    user(2, 'another');
    emit(3, 'message_delta', { delta: 'incoming' });
    emit(4, 'agent_end');
    expect(current().turns.at(-1)).toMatchObject({ userText: 'another', reply: 'incoming' });
    expect(current().hasNewerTurns).toBeFalsy();
  });

  it('does not duplicate the local prompt echo and gives an in-run follow-up its own turn', () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ ok: true });
    expect(state().sendMessageOrCommand('local')).toBe(true);
    emit(1, 'agent_start');
    user(2, 'local');
    emit(3, 'message_delta', { delta: 'reply' });
    user(4, 'next');
    emit(5, 'message_delta', { delta: 'other reply' });
    emit(6, 'agent_end');
    expect(current().turns.map(t => [t.userText, t.reply])).toEqual([
      ['first', 'saved'], ['local', 'reply'], ['next', 'other reply']
    ]);
    expect(current().totalTurns).toBe(3);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it('avoids scanning the library per delta and revalidates indices after reorder and deletion', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    let probes = 0;
    const other = chat({ id: 'other', status: 'running' });
    const row = { ...chat(), get id() { probes++; return 'unrelated'; } };
    const active = chat({ status: 'running' });
    const host = state().hosts[0]!;
    app.setState({ hosts: [{ ...host, chats: [row, other, active] }] });
    for (let n = 1; n <= 100; n++) emit(n, 'message_delta', { delta: 'x' });
    expect(probes).toBeLessThan(3);
    state().handleLiveHostEvent({ type: 'session_event', sessionId: 'other', seq: 1,
      event: { type: 'message_delta', delta: 'y' } });
    app.setState({ hosts: [{ ...host, chats: [active, row, other] }] });
    flushPendingStreamDeltas();
    const updated = state().hosts[0]!.chats;
    expect(updated[0]?.turns[0]?.reply).toBe('saved' + 'x'.repeat(100));
    expect(updated[1]).toBe(row);
    expect(updated[2]?.turns[0]?.reply).toBe('savedy');
    emit(101, 'message_delta', { delta: 'removed' });
    app.setState({ hosts: [{ ...host, chats: [other] }] });
    flushPendingStreamDeltas();
    expect(current()).toBe(other);
  });

  async function resume() {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v)
    });
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const loading = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    const rpc = vi.spyOn(liveTransport, 'rpc').mockImplementation(req => {
      switch (req.method) {
        case 'host.info': return Promise.resolve({ hostId: 'h', hostName: 'h', hostSignPub: 'pub', platform: 'linux' });
        case 'workspaces.list': return Promise.resolve({ workspaces: [{ id: 'w', name: 'repo', path: '/repo' }] });
        case 'providers.list': return Promise.resolve({ providers: [] });
        case 'devices.list': return Promise.resolve({ devices: [] });
        case 'sessions.list': return Promise.resolve({ sessions: [{ id: 'a', title: 'chat', workspaceId: 'w' }] });
        case 'sessions.get': return loading;
        default: return Promise.resolve({ ok: true });
      }
    });
    await state().hydrateFromLiveHost('h', { relayUrl: 'http://relay.local' });
    expect(rpc.mock.calls.some(([req]) => req.method === 'sessions.get')).toBe(true);
    return { rpc, resolve, reject };
  }

  it('preserves a new local turn if a pre-prompt reconnect snapshot arrives later', async () => {
    const { resolve } = await resume();
    expect(state().sendMessageOrCommand('new during reconnect')).toBe(true);
    emit(5, 'agent_start');
    emit(6, 'message_delta', { delta: 'just streamed' });
    resolve({ mode: 'snapshot', ...snapshot });
    await new Promise(r => setTimeout(r, 0));
    expect(current().turns.map(t => t.userText)).toEqual(['first', 'second', 'new during reconnect']);
    expect(current().turns.at(-1)?.reply).toBe('just streamed');
    expect(current()).toMatchObject({ lastEventSeq: 6, status: 'running', totalTurns: 3 });
  });

  it('flushes replayed frame deltas before advancing the reconnect cursor', async () => {
    setup({ status: 'running', lastEventSeq: 4, lastEventStreamId: 'stream' });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    const { resolve, rpc } = await resume();
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      method: 'sessions.get', params: expect.objectContaining({ lastSeq: 4, streamId: 'stream' })
    }));
    resolve({ mode: 'delta', streamId: 'stream', events: [
      { seq: 5, event: { type: 'message_delta', delta: ' after' } },
      { seq: 6, event: { type: 'message_delta', delta: ' reconnect' } }
    ], maxSeq: 6, running: true });
    await new Promise(r => setTimeout(r, 0));
    flushPendingStreamDeltas();
    expect(current().turns[0]?.reply).toBe('saved after reconnect');
    expect(current()).toMatchObject({ status: 'running', lastEventSeq: 6 });
  });

  it('keeps a failed resumed snapshot visible and retryable', async () => {
    const { reject, rpc } = await resume();
    reject(new Error('interrupted link'));
    await new Promise(r => setTimeout(r, 0));
    expect(current()).toMatchObject({ loaded: false, historyError: 'interrupted link' });
    expect(current().turns[0]?.reply).toBe('saved');
    rpc.mockResolvedValueOnce(snapshot);
    state().selectChat('a');
    await new Promise(r => setTimeout(r, 0));
    expect(current()).toMatchObject({ loaded: true, totalTurns: 2, historyError: undefined });
  });
});
