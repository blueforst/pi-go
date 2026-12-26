import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SESSION_TAIL_TURNS,
  flushPendingStreamDeltas,
  liveTransport,
  useAppStore
} from '../store/useAppStore';

describe('R15: Long-session frontend streaming coalescing & paginated history loading', () => {
  let rpcSpy: { mockRestore: () => void } | null = null;
  let connectedSpy: { mockRestore: () => void } | null = null;

  beforeEach(() => {
    flushPendingStreamDeltas();
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      connectedHostId: 'h1',
      activeHostId: 'h1',
      activeChatId: 's1',
      hosts: [
        {
          id: 'h1',
          name: 'Test Host',
          detail: 'linux',
          status: 'online',
          shortStatus: '在线',
          workspaces: [{ id: 'w1', name: 'ws', path: '/ws', branch: 'main', files: [] }],
          chats: [
            {
              id: 's1',
              wsId: 'w1',
              group: '今天',
              title: 'Long Chat',
              status: 'running',
              unread: false,
              model: 'openai/gpt-5',
              loaded: true,
              turns: [{ id: 't-1', userText: 'hello', steps: [], reply: '', stats: '', changedFiles: [] }],
              queuedMsg: null
            }
          ]
        }
      ]
    });
  });

  afterEach(() => {
    flushPendingStreamDeltas();
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const delta = (seq: number, text: string) => useAppStore.getState().handleLiveHostEvent({
    type: 'session_event', sessionId: 's1', seq, streamId: 'stream',
    event: { type: 'message_delta', delta: text }
  });
  const turns = () => useAppStore.getState().hosts[0]!.chats[0]!.turns;

  it('keeps a buffered reply on the aborted turn when another prompt is sent before the next frame', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ aborted: true });
    delta(1, 'partial');
    await useAppStore.getState().abortActiveChat();
    expect(useAppStore.getState().sendMessageOrCommand('new question')).toBe(true);
    flushPendingStreamDeltas();
    expect(turns().map(turn => [turn.userText, turn.reply])).toEqual([
      ['hello', 'partial'], ['new question', '']
    ]);
  });

  it('keeps the backup timer working even if the WebView cannot cancel a paused frame', () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
    vi.stubGlobal('cancelAnimationFrame', undefined);
    delta(1, 'A');
    vi.advanceTimersByTime(40);
    expect(turns()[0]?.reply).toBe('A');
    delta(2, 'B');
    vi.advanceTimersByTime(40);
    expect(turns()[0]?.reply).toBe('AB');
    delta(3, 'C');
    frames[0]!(90);
    expect(turns()[0]?.reply).toBe('AB');
    frames[2]!(100);
    expect(turns()[0]?.reply).toBe('ABC');
  });

  it('does not apply a buffered reply to a different history window or a later turn', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const replace = (id: string, retainFirst: boolean) => useAppStore.setState(s => ({
      hosts: s.hosts.map(h => ({ ...h, chats: h.chats.map(c => ({
        ...c, turns: [...(retainFirst ? c.turns : []), { ...c.turns[0]!, id, reply: '' }]
      })) }))
    }));
    delta(1, 'one');
    replace('second', true);
    delta(2, 'two');
    flushPendingStreamDeltas();
    expect(turns().map(turn => turn.reply)).toEqual(['one', 'two']);
    delta(3, 'late');
    replace('historical', false);
    flushPendingStreamDeltas();
    expect(turns()[0]?.reply).toBe('');
    expect(useAppStore.getState().hosts[0]?.chats[0]?.lastEventSeq).toBe(3);
  });

  it('coalesces rapid text_delta/thinking_delta into a single store commit per animation frame and flushes before non-delta events', () => {
    const rafQueue: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(16));
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    let storeUpdates = 0;
    const unsub = useAppStore.subscribe(() => {
      storeUpdates += 1;
    });

    try {
      // Push 50 thinking deltas + 50 text deltas + 1 duplicate seq within a single frame
      for (let i = 1; i <= 50; i++) {
        useAppStore.getState().handleLiveHostEvent({
          type: 'session_event',
          sessionId: 's1',
          seq: i,
          streamId: 'st-1',
          event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 't' } }
        });
      }
      for (let i = 51; i <= 100; i++) {
        useAppStore.getState().handleLiveHostEvent({
          type: 'session_event',
          sessionId: 's1',
          seq: i,
          streamId: 'st-1',
          event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'a' } }
        });
      }
      // Duplicate seq within the same frame should be ignored
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 's1',
        seq: 100,
        streamId: 'st-1',
        event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'DUP' } }
      });

      // Zero store commits before rAF fires
      expect(storeUpdates).toBe(0);
      expect(rafQueue).toHaveLength(1);

      // Fire rAF -> exactly ONE Zustand store commit for all 100 deltas
      rafQueue.shift()!();
      expect(storeUpdates).toBe(1);
      const chat1 = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat1.turns[0]!.thinking).toBe('t'.repeat(50));
      expect(chat1.turns[0]!.reply).toBe('a'.repeat(50));
      expect(chat1.lastEventSeq).toBe(100);

      // Now send a delta followed immediately by agent_end -> delta must flush BEFORE agent_end
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 's1',
        seq: 101,
        streamId: 'st-1',
        event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '!' } }
      });
      useAppStore.getState().handleLiveHostEvent({
        type: 'session_event',
        sessionId: 's1',
        seq: 102,
        streamId: 'st-1',
        event: { type: 'agent_end', messages: [] }
      });

      const chat2 = useAppStore.getState().hosts[0]!.chats[0]!;
      expect(chat2.turns[0]!.reply).toBe(`${'a'.repeat(50)}!`);
      expect(chat2.status).toBe('idle');
      expect(chat2.lastEventSeq).toBe(102);
    } finally {
      unsub();
    }
  });

  it('selectChat loads tail page with compaction and loadOlderTurns prepends earlier pages cleanly without key collisions', async () => {
    useAppStore.setState((s) => ({
      activeChatId: null,
      hosts: s.hosts.map((h) => ({
        ...h,
        chats: [
          {
            id: 's-long',
            wsId: 'w1',
            group: '今天',
            title: 'Very Long Chat',
            status: 'idle',
            unread: false,
            model: 'openai/gpt-5',
            loaded: false,
            turns: [],
            queuedMsg: null
          }
        ]
      }))
    }));

    const seenParams: Array<Record<string, unknown>> = [];
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockImplementation((req: { method: string; params?: Record<string, unknown> }) => {
      if (req.method === 'sessions.get') {
        seenParams.push(req.params ?? {});
        if (req.params?.beforeEntryIndex === undefined) {
          return Promise.resolve({
            mode: 'snapshot',
            startEntryIndex: 100,
            totalEntries: 200,
            hasMore: true,
            totalTurns: 80,
            totalCompactions: 3,
            entries: [
              { type: 'message', id: 'u-41', message: { role: 'user', content: 'Turn 41' } },
              { type: 'message', id: 'a-41', message: { role: 'assistant', content: 'Reply 41' } },
              { type: 'message', id: 'u-42', message: { role: 'user', content: 'Turn 42' } },
              { type: 'message', id: 'a-42', message: { role: 'assistant', content: 'Reply 42' } }
            ],
            running: false
          }) as Promise<never>;
        }
        return Promise.resolve({
          mode: 'snapshot',
          startEntryIndex: 0,
          totalEntries: 200,
          hasMore: false,
          totalTurns: 80,
          totalCompactions: 3,
          entries: [
            { type: 'message', id: 'u-1', message: { role: 'user', content: 'Turn 1' } },
            { type: 'message', id: 'a-1', message: { role: 'assistant', content: 'Reply 1' } },
            { type: 'message', id: 'u-2', message: { role: 'user', content: 'Turn 2' } },
            { type: 'message', id: 'a-2', message: { role: 'assistant', content: 'Reply 2' } }
          ],
          running: false
        }) as Promise<never>;
      }
      return Promise.resolve({ ok: true }) as Promise<never>;
    });

    useAppStore.getState().selectChat('s-long');
    await new Promise((r) => setTimeout(r, 15));

    expect(seenParams[0]).toMatchObject({
      sessionId: 's-long',
      tailTurns: DEFAULT_SESSION_TAIL_TURNS,
      compactToolResults: true
    });

    let chat = useAppStore.getState().hosts[0]!.chats[0]!;
    expect(chat.loaded).toBe(true);
    expect(chat.hasOlderTurns).toBe(true);
    expect(chat.oldestEntryIndex).toBe(100);
    expect(chat.totalTurns).toBe(80);
    expect(chat.compactionCount).toBe(3);
    expect(chat.turns.map((t) => t.userText)).toEqual(['Turn 41', 'Turn 42']);

    await useAppStore.getState().loadOlderTurns('s-long');
    expect(seenParams[1]).toMatchObject({
      sessionId: 's-long',
      tailTurns: DEFAULT_SESSION_TAIL_TURNS,
      beforeEntryIndex: 100,
      compactToolResults: true
    });

    chat = useAppStore.getState().hosts[0]!.chats[0]!;
    expect(chat.hasOlderTurns).toBe(false);
    expect(chat.oldestEntryIndex).toBe(0);
    expect(chat.loadingOlderTurns).toBe(false);
    expect(chat.turns.map((t) => t.userText)).toEqual(['Turn 1', 'Turn 2', 'Turn 41', 'Turn 42']);
    expect(new Set(chat.turns.map((t) => t.id)).size).toBe(4);
  });
});
