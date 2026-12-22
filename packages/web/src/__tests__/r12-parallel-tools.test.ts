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

describe('R12: parallel tool calls match results by toolCallId in live events and history reload', () => {
  beforeEach(() => {
    vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: '',
          workspaces: [{ id: 'ws-1', name: 'repo', path: '/tmp/repo', branch: 'main', files: [] }],
          chats: [
            {
              id: 'sess-1',
              wsId: 'ws-1',
              group: '今天',
              title: 'Parallel Tools',
              status: 'running',
              unread: false,
              model: 'Pi RPC',
              loaded: true,
              turns: [{ id: 't1', userText: 'read two files', steps: [], reply: '', stats: '', changedFiles: [] }],
              queuedMsg: null
            }
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: 'sess-1',
      showToast: () => {}
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const emit = (seq: number, event: Record<string, unknown>) =>
    useAppStore.getState().handleLiveHostEvent({
      type: 'session_event',
      sessionId: 'sess-1',
      seq,
      event
    });

  it('matches same-name parallel tools X and Y when X ends before Y (with X succeeding, Y failing) and ignores duplicate end events', () => {
    emit(1, { type: 'tool_execution_start', toolName: 'read', toolCallId: 'X', args: { path: 'a.ts' } });
    emit(2, { type: 'tool_execution_start', toolName: 'read', toolCallId: 'Y', args: { path: 'b.ts' } });

    let steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps).toHaveLength(2);
    expect(steps[0]!.running).toBe(true);
    expect(steps[1]!.running).toBe(true);

    // X completes first while Y is still running
    emit(3, { type: 'tool_execution_end', toolName: 'read', toolCallId: 'X', result: 'output-X', isError: false });
    steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps[0]!.running).toBe(false);
    expect(steps[0]!.isError).toBe(false);
    expect(steps[0]!.detail).toContain('output-X');
    expect(steps[0]!.durationMs).toBeGreaterThanOrEqual(1);
    expect(steps[1]!.running).toBe(true);
    expect(steps[1]!.detail || '').not.toContain('output-X');

    // Duplicate end event for X must NOT append output-X a second time
    emit(4, { type: 'tool_execution_end', toolName: 'read', toolCallId: 'X', result: 'output-X', isError: false });
    steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps[0]!.detail!.split('output-X').length - 1).toBe(1);

    // Y fails second
    emit(5, { type: 'tool_execution_end', toolName: 'read', toolCallId: 'Y', result: 'ENOENT b.ts', isError: true });
    steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps[1]!.running).toBe(false);
    expect(steps[1]!.isError).toBe(true);
    expect(steps[1]!.detail).toContain('ENOENT b.ts');
    expect(steps[0]!.isError).toBe(false);
  });

  it('matches same-name parallel tools when Y ends before X', () => {
    emit(1, { type: 'tool_execution_start', toolName: 'read', toolCallId: 'X', args: { path: 'a.ts' } });
    emit(2, { type: 'tool_execution_start', toolName: 'read', toolCallId: 'Y', args: { path: 'b.ts' } });

    emit(3, { type: 'tool_execution_end', toolName: 'read', toolCallId: 'Y', result: 'output-Y', isError: false });
    let steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps[0]!.running).toBe(true);
    expect(steps[0]!.detail || '').not.toContain('output-Y');
    expect(steps[1]!.running).toBe(false);
    expect(steps[1]!.detail).toContain('output-Y');

    emit(4, { type: 'tool_execution_end', toolName: 'read', toolCallId: 'X', result: 'output-X', isError: true });
    steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps[0]!.running).toBe(false);
    expect(steps[0]!.isError).toBe(true);
    expect(steps[0]!.detail).toContain('output-X');
    expect(steps[1]!.isError).toBe(false);
  });

  it('matches toolResult to exact toolCallId when reloading history via sessions.get', async () => {
    useAppStore.setState({
      hosts: [
        {
          id: 'h1',
          name: 'Host 1',
          status: 'online',
          shortStatus: '在线',
          detail: '',
          workspaces: [{ id: 'ws-1', name: 'repo', path: '/tmp/repo', branch: 'main', files: [] }],
          chats: [
            {
              id: 'sess-hist',
              wsId: 'ws-1',
              group: '今天',
              title: 'History Parallel',
              status: 'idle',
              unread: false,
              model: 'Pi RPC',
              loaded: false,
              turns: [],
              queuedMsg: null
            }
          ]
        }
      ],
      activeChatId: null
    });

    vi.spyOn(liveTransport, 'rpc').mockResolvedValueOnce({
      mode: 'snapshot',
      entries: [
        { type: 'message', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'read both' } },
        {
          type: 'message',
          timestamp: '2026-01-01T00:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'call-X', name: 'read', arguments: { path: 'a.ts' } },
              { type: 'toolCall', id: 'call-Y', name: 'read', arguments: { path: 'b.ts' } }
            ]
          }
        },
        // Out-of-order results: call-X arrives first (should attach to step 0, NOT step 1!)
        {
          type: 'message',
          timestamp: '2026-01-01T00:00:02Z',
          message: { role: 'toolResult', toolCallId: 'call-X', toolName: 'read', isError: false, content: 'content-A' }
        },
        {
          type: 'message',
          timestamp: '2026-01-01T00:00:03Z',
          message: { role: 'toolResult', toolCallId: 'call-Y', toolName: 'read', isError: true, content: 'err-B' }
        }
      ]
    } as never);

    useAppStore.getState().selectChat('sess-hist');
    await new Promise((r) => setTimeout(r, 20));

    const steps = useAppStore.getState().hosts[0]!.chats[0]!.turns[0]!.steps;
    expect(steps).toHaveLength(2);
    expect(steps[0]!.detail).toContain('content-A');
    expect(steps[0]!.detail).not.toContain('err-B');
    expect(steps[0]!.isError).toBe(false);
    expect(steps[1]!.detail).toContain('err-B');
    expect(steps[1]!.detail).not.toContain('content-A');
    expect(steps[1]!.isError).toBe(true);
  });
});
