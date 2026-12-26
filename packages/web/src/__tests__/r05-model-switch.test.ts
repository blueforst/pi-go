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

describe('R05 (Web): selectModel awaits host verification, handles partial success, and create failure restores draft', () => {
  let rpcSpy: { mockRestore(): void } | null = null;
  let connectedSpy: { mockRestore(): void } | null = null;
  let toasts: string[] = [];

  beforeEach(() => {
    toasts = [];
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    useAppStore.setState({
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          custom: false,
          authType: 'apikey',
          authLabel: 'API Key',
          api: 'anthropic-messages',
          baseUrl: '',
          headers: [],
          models: [
            {
              id: 'claude-sonnet-4',
              name: 'Claude Sonnet 4',
              shortName: 'Sonnet 4',
              contextWindow: 200000,
              reasoning: true,
              thinkingLevels: ['off', 'medium', 'high'],
              vision: true,
              pinned: true
            }
          ]
        },
        {
          id: 'openai',
          name: 'OpenAI',
          custom: false,
          authType: 'apikey',
          authLabel: 'API Key',
          api: 'openai-responses',
          baseUrl: '',
          headers: [],
          models: [
            {
              id: 'gpt-5',
              name: 'GPT-5',
              shortName: 'GPT-5',
              contextWindow: 256000,
              reasoning: true,
              thinkingLevels: ['off', 'medium', 'max'],
              vision: true,
              pinned: true
            }
          ]
        }
      ],
      activeModelKey: 'anthropic/claude-sonnet-4',
      activeThinking: 'medium',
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
              title: 'Existing Chat',
              status: 'idle',
              unread: false,
              model: 'Sonnet 4 · 中',
              loaded: true,
              turns: [{ id: 't1', userText: 'hi', steps: [], reply: 'ok', stats: '', changedFiles: [] }],
              queuedMsg: null
            }
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: 'sess-1',
      showToast: (msg: string) => {
        toasts.push(msg);
      }
    });
  });

  afterEach(() => {
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    rpcSpy = null;
    connectedSpy = null;
  });

  it('keeps previous model label and activeModelKey when sessions.setModel fails on host', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('MODEL_SET_FAILED: bad key'));

    const ok = await useAppStore.getState().selectModel('openai/gpt-5', 'max');
    expect(ok).toBe(false);
    expect(useAppStore.getState().activeModelKey).toBe('anthropic/claude-sonnet-4');
    expect(useAppStore.getState().activeThinking).toBe('medium');
    expect(useAppStore.getState().hosts[0]!.chats[0]!.model).toBe('Sonnet 4 · 中');
    expect(toasts.some((t) => /切换模型失败|bad key/.test(t))).toBe(true);
  });

  it('does not claim to switch a disconnected session or an in-flight new session', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc');
    useAppStore.setState({ connectedHostId: null });
    expect(await useAppStore.getState().selectModel('openai/gpt-5', 'max')).toBe(false);
    useAppStore.setState({ connectedHostId: useAppStore.getState().activeHostId, activeChatId: 'pending-123' });
    expect(await useAppStore.getState().selectModel('openai/gpt-5', 'max')).toBe(false);
    expect(useAppStore.getState().activeModelKey).toBe('anthropic/claude-sonnet-4');
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it('does not send overlapping model changes to the same Pi worker', async () => {
    let done!: (result: unknown) => void;
    const rpc = vi.spyOn(liveTransport, 'rpc').mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    rpcSpy = rpc;
    const first = useAppStore.getState().selectModel('openai/gpt-5', 'max');
    const second = useAppStore.getState().selectModel('anthropic/claude-sonnet-4', 'medium');
    done({ ok: true, model: 'openai/gpt-5', thinkingLevel: 'max' });
    expect(await second).toBe(false);
    expect(await first).toBe(true);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it('rejects an unconfirmed model switch', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({ ok: false, modelApplied: false });
    expect(await useAppStore.getState().selectModel('openai/gpt-5', 'high')).toBe(false);
    expect(useAppStore.getState().activeModelKey).toBe('anthropic/claude-sonnet-4');
  });

  it('updates UI to host-confirmed effective model and thinking level on partial success', async () => {
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValueOnce({
      ok: true,
      partial: true,
      modelApplied: true,
      thinkingApplied: false,
      model: 'openai/gpt-5',
      thinkingLevel: 'medium',
      warning: '模型已切换，但推理等级 max 设置失败，当前保持为 medium'
    } as never);

    const ok = await useAppStore.getState().selectModel('openai/gpt-5', 'max');
    expect(ok).toBe(false);
    expect(useAppStore.getState().activeModelKey).toBe('openai/gpt-5');
    expect(useAppStore.getState().activeThinking).toBe('medium');
    expect(useAppStore.getState().hosts[0]!.chats[0]!.model).toBe('GPT-5 · 中');
    expect(toasts.some((t) => /推理等级/.test(t))).toBe(true);
  });

  it('restores failed prompt draft when sessions.create fails due to model setup error', async () => {
    useAppStore.setState({ activeChatId: null, blankWsId: 'ws-1' });
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockRejectedValueOnce(new Error('MODEL_SET_FAILED: provider down'));

    useAppStore.getState().sendMessageOrCommand('important user prompt to preserve');
    await new Promise((r) => setTimeout(r, 10));

    expect(useAppStore.getState().pendingDraftRestore?.text).toBe('important user prompt to preserve');
    expect(toasts.some((t) => /provider down|失败/.test(t))).toBe(true);
  });

  it('clamps activeThinking to the target model supported levels when switching across models with disjoint levels', async () => {
    useAppStore.setState({
      activeChatId: null,
      providers: [
        {
          id: 'opencode-go',
          name: 'OpenCode Go',
          custom: false,
          authType: 'apikey',
          authLabel: 'API Key',
          api: 'openai-completions',
          baseUrl: '',
          headers: [],
          models: [
            {
              id: 'hy4',
              name: 'HY4',
              shortName: 'HY4',
              reasoning: true,
              thinkingLevels: ['off', 'high'],
              pinned: true
            },
            {
              id: 'subq-savant-1.4-free',
              name: 'Savant 1.4 Free',
              shortName: 'Savant 1.4 Free',
              reasoning: true,
              thinkingLevels: ['low', 'high', 'max'],
              pinned: true
            },
            {
              id: 'kimi-k3',
              name: 'Kimi K3',
              shortName: 'Kimi K3',
              reasoning: true,
              thinkingLevels: ['max'],
              pinned: true
            },
            {
              id: 'gpt-4.1',
              name: 'GPT-4.1',
              shortName: 'GPT-4.1',
              reasoning: false,
              thinkingLevels: ['off'],
              pinned: true
            }
          ]
        }
      ],
      activeModelKey: 'opencode-go/hy4',
      activeThinking: 'off'
    });

    // off -> ['low', 'high', 'max'] clamps upward to 'low' (not invalid 'off' and not jumping to 'max')
    await useAppStore.getState().selectModel('opencode-go/subq-savant-1.4-free', 'off');
    expect(useAppStore.getState().activeThinking).toBe('low');

    // low -> ['max'] clamps to 'max'
    await useAppStore.getState().selectModel('opencode-go/kimi-k3', 'low');
    expect(useAppStore.getState().activeThinking).toBe('max');

    // max -> ['off', 'high'] clamps downward to 'high'
    await useAppStore.getState().selectModel('opencode-go/hy4', 'max');
    expect(useAppStore.getState().activeThinking).toBe('high');

    // high -> non-reasoning ['off'] clamps to 'off'
    await useAppStore.getState().selectModel('opencode-go/gpt-4.1', 'high');
    expect(useAppStore.getState().activeThinking).toBe('off');
  });

  it('syncs activeModelKey and clamped activeThinking when switching between sessions', () => {
    useAppStore.setState({
      defaultModelKey: 'anthropic/claude-sonnet-4',
      activeModelKey: 'anthropic/claude-sonnet-4',
      activeThinking: 'high',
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
              id: 'sess-a',
              wsId: 'ws-1',
              group: '今天',
              title: 'Chat A',
              status: 'idle',
              unread: false,
              model: 'GPT-5 · 最大',
              modelKey: 'openai/gpt-5',
              thinkingLevel: 'max',
              loaded: true,
              turns: [],
              queuedMsg: null
            },
            {
              id: 'sess-b',
              wsId: 'ws-1',
              group: '今天',
              title: 'Chat B',
              status: 'idle',
              unread: false,
              model: 'Sonnet 4 · 高',
              modelKey: 'anthropic/claude-sonnet-4',
              thinkingLevel: 'max', // unsupported on sonnet -> should clamp to 'high'
              loaded: true,
              turns: [],
              queuedMsg: null
            }
          ]
        }
      ],
      activeHostId: 'h1',
      connectedHostId: 'h1',
      activeChatId: null
    });

    useAppStore.getState().selectChat('sess-a');
    expect(useAppStore.getState().activeModelKey).toBe('openai/gpt-5');
    expect(useAppStore.getState().activeThinking).toBe('max');

    useAppStore.getState().selectChat('sess-b');
    expect(useAppStore.getState().activeModelKey).toBe('anthropic/claude-sonnet-4');
    expect(useAppStore.getState().activeThinking).toBe('high');
  });
});
