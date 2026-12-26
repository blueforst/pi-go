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

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('R02: pending session isolation, unique binding, and no pending-* RPCs', () => {
  const rpcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let rpcSpy: { mockRestore(): void } | null = null;
  let connectedSpy: { mockRestore(): void } | null = null;

  beforeEach(() => {
    rpcCalls.length = 0;
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Test Host',
          status: 'online',
          shortStatus: '在线',
          detail: 'linux · 1 个工作区',
          workspaces: [{ id: 'ws-1', name: 'repo', path: '/workspace', branch: 'main', files: [] }],
          chats: []
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: null,
      blankWsId: 'ws-1',
      providers: [
        {
          id: 'p1',
          name: 'Prov 1',
          custom: false,
          api: 'openai-completions',
          baseUrl: 'https://example.com',
          authType: 'apikey',
          authLabel: 'API Key',
          headers: [],
          models: [{ id: 'm1', name: 'Model 1', pinned: true, thinkingLevels: ['low', 'high'] }]
        }
      ],
      activeModelKey: 'p1/m1',
      activeThinking: 'high',
      steerMode: 'queue',
      showToast: () => {}
    });
  });

  afterEach(() => {
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    rpcSpy = null;
    connectedSpy = null;
  });

  it('returns to idle for commands handled without a run, including a lost acknowledgement', async () => {
    const rpc = vi.spyOn(liveTransport, 'rpc').mockImplementation(async req => {
      if (req.method === 'sessions.create') return { sessionId: 'cmd', result: { disposition: 'handled' } };
      if (req.method === 'sessions.get') return { entries: [], running: false, totalTurns: 0 };
      return { recovered: true, disposition: 'handled' };
    });
    rpcSpy = rpc;
    const state = useAppStore.getState;
    const chat = () => state().hosts[0]!.chats[0]!;
    expect(state().sendMessageOrCommand('/custom-command')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(chat()).toMatchObject({ id: 'cmd', status: 'idle', totalTurns: 0, turns: [] });
    expect(state().sendMessageOrCommand('also consumed by extension')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(chat()).toMatchObject({ status: 'idle', totalTurns: 0, turns: [] });
    const sent = rpc.mock.calls.find(([request]) => request.method === 'sessions.prompt');
    expect(sent?.[0]).toEqual({ method: 'sessions.prompt', params: { sessionId: 'cmd', text: 'also consumed by extension' } });
  });

  it('does not overwrite pending-* chats when another session C emits text or rename events', () => {
    const mk = (id: string) => ({
      id,
      wsId: 'ws-1',
      group: '今天',
      title: `title-${id}`,
      status: 'running' as const,
      unread: false,
      model: 'Pi',
      loaded: true,
      turns: [{ id: `t-${id}`, userText: 'hi', steps: [], reply: '', stats: '', changedFiles: [] }],
      queuedMsg: null
    });
    const ids = ['pending-a', 'pending-b', 'C'];
    useAppStore.setState((s) => ({
      activeChatId: 'pending-a',
      hosts: s.hosts.map((h) => ({ ...h, chats: ids.map(mk) }))
    }));

    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'C',
      seq: 1,
      event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }
    });
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'C',
      seq: 2,
      event: { type: 'session_renamed', title: 'Renamed C' }
    });

    const chats = useAppStore.getState().hosts[0]!.chats;
    expect(chats.map((c) => c.id)).toEqual(ids);
    expect(chats[0]!.turns[0]!.reply).toBe('');
    expect(chats[1]!.turns[0]!.reply).toBe('');
    expect(chats[2]!.turns[0]!.reply).toBe('ok');
    expect(chats[0]!.title).toBe('title-pending-a');
    expect(chats[1]!.title).toBe('title-pending-b');
    expect(chats[2]!.title).toBe('Renamed C');
    expect(useAppStore.getState().activeChatId).toBe('pending-a');
  });

  it('interleaved creates A and B bind uniquely out-of-order with early events and never emit pending-* RPCs', async () => {
    const createA = deferred<{ sessionId: string }>();
    const createB = deferred<{ sessionId: string }>();
    let createCallIdx = 0;

    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req: { method: string; params?: Record<string, unknown> }) => {
      rpcCalls.push(req);
      if (req.method === 'sessions.create') {
        createCallIdx += 1;
        return (createCallIdx === 1 ? createA.promise : createB.promise) as Promise<never>;
      }
      return Promise.resolve({ ok: true }) as Promise<never>;
    });

    // Existing session C
    useAppStore.setState((s) => ({
      hosts: s.hosts.map((h) => ({
        ...h,
        chats: [
          {
            id: 'C',
            wsId: 'ws-1',
            group: '今天',
            title: 'Old C',
            status: 'running',
            unread: false,
            model: 'Pi',
            loaded: true,
            turns: [{ id: 'tc', userText: 'prompt C', steps: [], reply: '', stats: '', changedFiles: [] }],
            queuedMsg: null
          }
        ]
      }))
    }));

    // Create A
    useAppStore.getState().sendMessageOrCommand('first prompt A');
    const pendingAId = useAppStore.getState().activeChatId!;
    expect(pendingAId.startsWith('pending-')).toBe(true);

    // Try follow-up prompt, /compact, /fork, selectModel while pending-A is in flight -> must NEVER send pending-*
    useAppStore.getState().sendMessageOrCommand('follow up for A');
    useAppStore.getState().sendMessageOrCommand('/compact');
    useAppStore.getState().sendMessageOrCommand('/fork');
    useAppStore.getState().selectModel('p1/m1', 'low');

    // Start creating B while A is still pending
    useAppStore.getState().selectChat(null);
    useAppStore.getState().sendMessageOrCommand('first prompt B');
    const pendingBId = useAppStore.getState().activeChatId!;
    expect(pendingBId.startsWith('pending-')).toBe(true);
    expect(pendingBId).not.toBe(pendingAId);

    // Events for C arrive first
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'C',
      seq: 1,
      event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'reply-C' } }
    });
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'C',
      seq: 2,
      event: { type: 'session_renamed', title: 'Title C' }
    });

    // Early events for sess-B arrive BEFORE createB resolves
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'sess-B',
      seq: 1,
      event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'early-B' } }
    });
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'sess-B',
      seq: 2,
      event: { type: 'session_renamed', title: 'Title B' }
    });

    // Resolve B BEFORE A (activeChatId is currently pendingBId)
    createB.resolve({ sessionId: 'sess-B' });
    await Promise.resolve();
    await Promise.resolve();

    expect(useAppStore.getState().activeChatId).toBe('sess-B');

    // Now resolve A
    createA.resolve({ sessionId: 'sess-A' });
    await Promise.resolve();
    await Promise.resolve();

    // Verify all 3 chats have unique IDs, correct titles, and correct texts
    const chats = useAppStore.getState().hosts[0]!.chats;
    const byId = new Map(chats.map((c) => [c.id, c]));
    expect(byId.size).toBe(3);
    expect(byId.get('C')?.title).toBe('Title C');
    expect(byId.get('C')?.turns[0]?.reply).toBe('reply-C');
    expect(byId.get('sess-B')?.title).toBe('Title B');
    expect(byId.get('sess-B')?.turns[0]?.reply).toBe('early-B');
    expect(byId.get('sess-A')?.turns[0]?.userText).toBe('first prompt A');
    expect(byId.get('sess-A')?.turns[0]?.reply).toBe('');
    expect(useAppStore.getState().activeChatId).toBe('sess-B');

    // Assert NO RPC ever sent a pending-* sessionId over the wire
    const badCalls = rpcCalls.filter((c) => {
      const sid = c.params?.sessionId;
      return typeof sid === 'string' && sid.startsWith('pending-');
    });
    expect(badCalls).toEqual([]);

    // Assert queued follow-up for A WAS flushed to real sess-A
    const followUpCall = rpcCalls.find(
      (c) => c.method === 'sessions.prompt' && c.params?.sessionId === 'sess-A' && c.params?.text === 'follow up for A'
    );
    expect(followUpCall).toBeTruthy();
  });

  async function overflow(sessionId: string) {
    const sync = deferred<Record<string, unknown>>();
    const creates = deferred<{ sessionId: string }>();
    const state = useAppStore.getState;
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation(req => {
      rpcCalls.push(req);
      return (req.method === 'sessions.create' ? creates.promise :
        req.method === 'sessions.get' ? sync.promise : Promise.resolve({})) as Promise<never>;
    });
    expect(state().sendMessageOrCommand('new prompt')).toBe(true);
    const delta = (seq: number, text: string) => ({
      type: 'session_event' as const, sessionId, streamId: 'old-stream', seq,
      event: { type: 'message_delta', delta: text }
    });
    for (let seq = 1; seq <= 201; seq++) state().handleLiveHostEvent(delta(seq, 'a'));
    creates.resolve({ sessionId });
    await creates.promise;
    expect(rpcCalls.filter(r => r.method === 'sessions.get')).toHaveLength(1);
    return { sync, delta, state };
  }

  it.each(['resolve', 'reject'] as const)('ignores late overflow responses after changing hosts (%s)', async outcome => {
    const id = 'switch-overflow-' + outcome;
    const { state, sync, delta } = await overflow(id);
    state().handleLiveHostEvent(delta(202, 'queued on first host'));
    const host = state().hosts[0]!;
    const old = host.chats[0]!;
    const second = {
      ...old, lastEventSeq: undefined, lastEventStreamId: undefined,
      turns: [{ ...old.turns[0]!, reply: 'second host' }]
    };
    useAppStore.setState({
      hosts: [host, { ...host, id: 'h2', chats: [second] }], activeHostId: 'h2', connectedHostId: 'h2'
    });
    if (outcome === 'resolve') {
      sync.resolve({ mode: 'delta', events: [delta(201, 'only on first host')] });
    } else sync.reject(new Error('interrupted'));
    await new Promise(resolve => setTimeout(resolve, 0));
    const turn = () => state().hosts[1]!.chats[0]!.turns[0]!;
    expect(turn().reply).toBe('second host');
    state().handleLiveHostEvent({ ...delta(1, ' ok'), streamId: 'second-stream' });
    expect(turn().reply).toBe('second host ok');
  });

  it('does not resurrect a rewound session from a late overflow snapshot', async () => {
    const id = 'rewind-overflow';
    const { state, sync } = await overflow(id);
    useAppStore.setState({ activeChatId: null });
    state().handleLiveHostEvent({
      type: 'session_event', sessionId: id, seq: 0, event: { type: 'session_rewound', remainingTurns: 0 }
    });
    sync.resolve({
      mode: 'snapshot', maxSeq: 201, totalTurns: 1, running: true,
      entries: [{ type: 'message', message: { role: 'user', content: 'removed' } }]
    });
    await sync.promise;
    expect(state().hosts[0]!.chats[0]).toMatchObject({ status: 'idle', loaded: false, turns: [], totalTurns: 0 });
  });

  it('commits replayed frame deltas before calculating gaps in the queued stream', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 99);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    try {
      const id = 'frames-overflow';
      const { state, sync, delta } = await overflow(id);
      state().handleLiveHostEvent(delta(202, 'c'));
      state().handleLiveHostEvent({ type: 'session_event', sessionId: id, seq: 203, event: { type: 'agent_end' } });
      sync.resolve({ mode: 'delta', events: [delta(201, 'b')], running: true });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(rpcCalls.filter(req => req.method === 'sessions.get')).toHaveLength(1);
      const chat = state().hosts[0]!.chats[0]!;
      expect(chat.status).toBe('idle');
      expect(chat.turns[0]!.reply).toBe('a'.repeat(200) + 'bc');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([199, 200, 203])(
    'recovers full content and idle terminal state when %i early text deltas + agent_end arrive before sessions.create returns',
    async (deltaCount) => {
      const createDef = deferred<{ sessionId: string }>();
      const sessionId = `sess-burst-${deltaCount}`;
      const allEvents: Array<{ seq: number; event: Record<string, unknown> }> = [];
      let expectedReply = '';

      for (let i = 1; i <= deltaCount; i++) {
        const chunk = `[${i}]`;
        expectedReply += chunk;
        allEvents.push({
          seq: i,
          event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: chunk } }
        });
      }
      allEvents.push({ seq: deltaCount + 1, event: { type: 'agent_end' } });

      let getCalls = 0;
      rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req: { method: string; params?: Record<string, unknown> }) => {
        rpcCalls.push(req);
        if (req.method === 'sessions.create') {
          return createDef.promise as Promise<never>;
        }
        if (req.method === 'sessions.get') {
          getCalls += 1;
          const lastSeq = typeof req.params?.lastSeq === 'number' ? req.params.lastSeq : 0;
          return Promise.resolve({
            mode: 'delta',
            events: allEvents.filter((e) => e.seq > lastSeq),
            maxSeq: deltaCount + 1,
            running: false
          }) as Promise<never>;
        }
        return Promise.resolve({ ok: true }) as Promise<never>;
      });

      useAppStore.getState().sendMessageOrCommand(`prompt ${deltaCount}`);
      const pendingId = useAppStore.getState().activeChatId!;
      expect(pendingId.startsWith('pending-')).toBe(true);

      // Emit all early events BEFORE sessions.create resolves
      for (const item of allEvents) {
        useAppStore.getState().handleLiveHostEvent({
          type: 'session_event',
          sessionId,
          seq: item.seq,
          event: item.event
        });
      }

      createDef.resolve({ sessionId });
      await new Promise((r) => setTimeout(r, 20));

      const chat = useAppStore.getState().hosts[0]!.chats.find((c) => c.id === sessionId);
      expect(chat).toBeDefined();
      expect(chat?.status).toBe('idle');
      expect(chat?.turns[0]?.reply).toBe(expectedReply);

      // 199 deltas + 1 agent_end = 200 events -> fits within bound, no resync needed;
      // 200 or 203 deltas + 1 agent_end -> overflowed bound -> triggers sessions.get resync!
      if (deltaCount === 199) {
        expect(getCalls).toBe(0);
      } else {
        expect(getCalls).toBe(1);
      }
    }
  );

  it('deduplicates repeated sequenced events both during early buffering and live streaming', async () => {
    const createDef = deferred<{ sessionId: string }>();
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req: { method: string }) => {
      if (req.method === 'sessions.create') return createDef.promise as Promise<never>;
      return Promise.resolve({ ok: true }) as Promise<never>;
    });

    useAppStore.getState().sendMessageOrCommand('dedupe check');

    // Duplicate seq 1 and seq 2 while still buffered
    const emit = (seq: number, delta: string) =>
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 'sess-dedupe',
        seq,
        event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } }
      });

    emit(1, 'Hello');
    emit(1, 'Hello');
    emit(2, ' ');
    emit(2, ' ');

    createDef.resolve({ sessionId: 'sess-dedupe' });
    await Promise.resolve();
    await Promise.resolve();

    // Re-send already applied seq 2 and duplicate live seq 3
    emit(2, ' ');
    emit(3, 'World');
    emit(3, 'World');
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'sess-dedupe',
      seq: 4,
      event: { type: 'agent_end' }
    });

    const chat = useAppStore.getState().hosts[0]!.chats.find((c) => c.id === 'sess-dedupe');
    expect(chat?.turns[0]?.reply).toBe('Hello World');
    expect(chat?.status).toBe('idle');
    expect(chat?.lastEventSeq).toBe(4);
  });

  it('C1: applies turn 3 text, tool steps, and agent_end after worker respawn (new streamId resets seq=1) while rejecting late events from superseded streamId', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ disposition: 'started' } as never);

    // Seed session A with 2 completed turns from stream w-1 (lastEventSeq = 6)
    useAppStore.setState((s) => ({
      activeChatId: 'sess-A',
      hosts: s.hosts.map((h) => ({
        ...h,
        chats: [
          {
            id: 'sess-A',
            wsId: 'ws-1',
            group: '今天',
            title: 'Session A',
            status: 'idle',
            unread: false,
            model: 'Pi',
            loaded: true,
            lastEventSeq: 6,
            lastEventStreamId: 'w-boot-1',
            turns: [
              { id: 't1', userText: 'q1', steps: [], reply: 'answer-1', stats: '', changedFiles: [] },
              { id: 't2', userText: 'q2', steps: [], reply: 'answer-2', stats: '', changedFiles: [] }
            ],
            queuedMsg: null
          }
        ]
      }))
    }));

    // Send turn 3 on already-loaded session A
    useAppStore.getState().sendMessageOrCommand('q3 after eviction');

    // Simulate respawned worker emitting new streamId starting at seq=1
    const emit = (streamId: string, seq: number, event: Record<string, unknown>) =>
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 'sess-A',
        streamId,
        seq,
        event
      });

    emit('w-boot-5', 1, { type: 'agent_start' });
    emit('w-boot-5', 2, { type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'read', args: { path: 'a.txt' } });
    emit('w-boot-5', 3, { type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'read', result: 'ok' });
    emit('w-boot-5', 4, { type: 'message_delta', delta: 'reply-turn-3' });
    // Duplicate of same (streamId, seq) must be ignored
    emit('w-boot-5', 4, { type: 'message_delta', delta: 'reply-turn-3' });
    // Late event arriving from old superseded stream w-boot-1 (even with higher seq 99!) must be ignored
    emit('w-boot-1', 99, { type: 'message_delta', delta: 'STALE_GHOST' });
    emit('w-boot-5', 5, { type: 'agent_end' });

    const chat = useAppStore.getState().hosts[0]!.chats.find((c) => c.id === 'sess-A')!;
    expect(chat.status).toBe('idle');
    expect(chat.turns).toHaveLength(3);
    expect(chat.turns[0]?.reply).toBe('answer-1');
    expect(chat.turns[1]?.reply).toBe('answer-2');
    expect(chat.turns[2]?.reply).toBe('reply-turn-3');
    expect(chat.turns[2]?.steps).toHaveLength(1);
    expect(chat.turns[2]?.steps[0]?.running).toBe(false);
    expect(chat.lastEventStreamId).toBe('w-boot-5');
    expect(chat.lastEventSeq).toBe(5);
  });

  it.each([199, 203])(
    'C2: recovers full reply and idle state when %i extra deltas + agent_end arrive during delayed sessions.get resync (secondary overflow)',
    async (extraDeltas) => {
      const createDef = deferred<{ sessionId: string }>();
      const firstGetDef = deferred<Record<string, unknown>>();
      const sessionId = `sess-c2-${extraDeltas}`;

      // Build full event stream: 201 early deltas + extraDeltas during resync + 1 agent_end
      const totalDeltas = 201 + extraDeltas;
      const allEvents: Array<{ seq: number; event: Record<string, unknown> }> = [];
      let expectedReply = '';
      for (let i = 1; i <= totalDeltas; i++) {
        const ch = 'x';
        expectedReply += ch;
        allEvents.push({
          seq: i,
          event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ch } }
        });
      }
      allEvents.push({ seq: totalDeltas + 1, event: { type: 'agent_end' } });

      let getCallCount = 0;
      rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req: { method: string; params?: Record<string, unknown> }) => {
        if (req.method === 'sessions.create') {
          return createDef.promise as Promise<never>;
        }
        if (req.method === 'sessions.get') {
          getCallCount += 1;
          if (getCallCount === 1) {
            return firstGetDef.promise as Promise<never>;
          }
          const lastSeq = typeof req.params?.lastSeq === 'number' ? req.params.lastSeq : 0;
          return Promise.resolve({
            mode: 'delta',
            events: allEvents.filter((e) => e.seq > lastSeq),
            maxSeq: totalDeltas + 1,
            running: false
          }) as Promise<never>;
        }
        return Promise.resolve({ ok: true }) as Promise<never>;
      });

      useAppStore.getState().sendMessageOrCommand(`c2 prompt ${extraDeltas}`);

      // Emit first 201 deltas before sessions.create resolves -> triggers overflow resync (sessions.get #1)
      for (let i = 0; i < 201; i++) {
        const item = allEvents[i]!;
        useAppStore.getState().handleLiveHostEvent({
          type: 'session_event',
          sessionId,
          seq: item.seq,
          event: item.event
        });
      }

      createDef.resolve({ sessionId });
      await new Promise((r) => setTimeout(r, 10));
      expect(getCallCount).toBe(1);

      // While sessions.get #1 is still in flight, deliver extraDeltas + agent_end (202..totalDeltas+1)
      for (let i = 201; i < allEvents.length; i++) {
        const item = allEvents[i]!;
        useAppStore.getState().handleLiveHostEvent({
          type: 'session_event',
          sessionId,
          seq: item.seq,
          event: item.event
        });
      }

      // Now deliver delayed sessions.get #1 capped at seq=201!
      firstGetDef.resolve({
        mode: 'delta',
        events: [allEvents[200]!],
        maxSeq: 201,
        running: true
      });
      await new Promise((r) => setTimeout(r, 30));

      const chat = useAppStore.getState().hosts[0]!.chats.find((c) => c.id === sessionId)!;
      expect(chat.status).toBe('idle');
      expect(chat.turns[0]?.reply.length).toBe(totalDeltas);
      expect(chat.turns[0]?.reply).toBe(expectedReply);
      // Secondary overflow (203 > 200) triggers follow-up sessions.get #2; 199 fits cleanly without extra call
      if (extraDeltas === 203) {
        expect(getCallCount).toBe(2);
      } else {
        expect(getCallCount).toBe(1);
      }
    }
  );
});
