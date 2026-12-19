import { create } from 'zustand';
import type {
  HostRpcMessage,
  PiModelEntry,
  PiProviderEntry,
  ProviderHeaderEntry,
  SlashCommandInfo,
  TrustedDeviceSummary
} from '@pi-go/protocol';
import { LAYOUT_LIMITS, type LeftPref } from '../lib/layout';
import { detectPlatformBridge } from '../lib/platform';
import { PiGoTransport } from '../lib/transport';

export interface ChatStep {
  kind: 'read' | 'edit' | 'run' | 'think';
  text: string;
  diff?: string;
  detail?: string;
  running?: boolean;
}

export interface ChangedFileItem {
  name: string;
  dir: string;
  path: string;
  add: string;
  del: string;
  created?: boolean;
}

export interface ChatItem {
  id: string;
  wsId: string;
  group: string;
  title: string;
  status: 'idle' | 'running';
  unread: boolean;
  model: string;
  userText: string;
  thinking?: string;
  thinkingDuration?: string;
  steps: ChatStep[];
  reply: string;
  stats: string;
  changedFiles: ChangedFileItem[];
  queuedMsg: string | null;
}

export interface WorkspaceItem {
  id: string;
  name: string;
  path: string;
  branch: string;
  files: Array<{ name: string; path: string; diff: string; preview: string }>;
}

export interface HostItem {
  id: string;
  name: string;
  status: 'online' | 'offline';
  shortStatus: string;
  detail: string;
  workspaces: WorkspaceItem[];
  chats: ChatItem[];
}

export type SettingsPage =
  | 'hub'
  | 'models'
  | 'provider-detail'
  | 'appearance'
  | 'hosts'
  | 'relay'
  | 'devices'
  | 'plugins'
  | 'about';

export const THINKING_LABELS: Record<string, string> = {
  off: '关',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
};

export const BUILTIN_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: '/new', description: '新建空白对话', source: 'builtin' },
  { name: '/model', description: '切换模型与思考深度（已勾选模型）', source: 'builtin' },
  { name: '/compact', description: '压缩当前对话上下文', source: 'builtin' },
  { name: '/tree', description: '在右侧打开对话分支树', source: 'builtin' },
  { name: '/fork', description: '从当前节点分叉出新对话', source: 'builtin' },
  { name: '/name', description: '重命名当前对话', source: 'builtin', usage: '/name <新标题>' },
  { name: '/abort', description: '中止当前正在运行的生成', source: 'builtin' },
  { name: '/ctx-status', description: '查看 Magic Context 记忆与上下文占用', source: 'extension' },
  { name: '/skill:review', description: '按团队规范执行代码审查', source: 'skill' },
  { name: '/fix-tests', description: '运行并修复当前工作区失败测试', source: 'prompt' }
];

const INITIAL_PROVIDERS: PiProviderEntry[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    custom: false,
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    authType: 'oauth',
    authLabel: 'OAuth 已登录',
    headers: [],
    models: [
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', shortName: 'Sonnet 4', contextWindow: 200_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], vision: true, pinned: true },
      { id: 'claude-opus-4', name: 'Claude Opus 4', shortName: 'Opus 4', contextWindow: 200_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'max'], vision: true, pinned: true },
      { id: 'claude-haiku-3.5', name: 'Claude Haiku 3.5', shortName: 'Haiku 3.5', contextWindow: 200_000, reasoning: false, thinkingLevels: ['off'], vision: true, pinned: false }
    ]
  },
  {
    id: 'openai',
    name: 'OpenAI',
    custom: false,
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    authType: 'apikey',
    authLabel: 'API Key · sk-proj-…8a2f',
    headers: [],
    models: [
      { id: 'gpt-5', name: 'GPT-5', shortName: 'GPT-5', contextWindow: 400_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], vision: true, pinned: true },
      { id: 'o4-mini', name: 'o4-mini', shortName: 'o4-mini', contextWindow: 200_000, reasoning: true, thinkingLevels: ['low', 'medium', 'high'], vision: true, pinned: false },
      { id: 'gpt-4.1', name: 'GPT-4.1', shortName: 'GPT-4.1', contextWindow: 1_000_000, reasoning: false, thinkingLevels: ['off'], vision: true, pinned: false }
    ]
  },
  {
    id: 'google',
    name: 'Google Gemini',
    custom: false,
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com',
    authType: 'env',
    authLabel: '环境变量 · GEMINI_API_KEY',
    headers: [],
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', shortName: 'Gemini Pro', contextWindow: 1_000_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true, pinned: false },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', shortName: 'Gemini Flash', contextWindow: 1_000_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true, pinned: false }
    ]
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    custom: false,
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    authType: 'apikey',
    authLabel: 'API Key · sk-ds-…31c9',
    headers: [],
    models: [
      { id: 'deepseek-reasoner', name: 'DeepSeek R1', shortName: 'DeepSeek R1', contextWindow: 128_000, reasoning: true, thinkingLevels: ['low', 'medium', 'high'], vision: false, pinned: true },
      { id: 'deepseek-chat', name: 'DeepSeek V3', shortName: 'DeepSeek V3', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false, pinned: false }
    ]
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    custom: false,
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    authType: 'none',
    authLabel: '未配置',
    headers: [
      { key: 'HTTP-Referer', value: 'https://pi-go.local' },
      { key: 'X-Title', value: 'Pi-Go' }
    ],
    models: [
      { id: 'qwen/qwen3-coder', name: 'Qwen3 Coder', shortName: 'Qwen3 Coder', contextWindow: 256_000, reasoning: true, thinkingLevels: ['off', 'medium', 'high'], vision: false, pinned: false },
      { id: 'moonshotai/kimi-k2', name: 'Kimi K2', shortName: 'Kimi K2', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false, pinned: false }
    ]
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    custom: false,
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    authType: 'none',
    authLabel: '未配置',
    headers: [],
    models: [
      { id: 'grok-4', name: 'Grok 4', shortName: 'Grok 4', contextWindow: 256_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true, pinned: false }
    ]
  },
  {
    id: 'ollama-local',
    name: '本机 Ollama',
    custom: true,
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    authType: 'custom',
    authLabel: '本地免密 · models.json',
    headers: [],
    models: [
      { id: 'qwen2.5-coder:32b', name: 'Qwen 2.5 Coder 32B', shortName: 'Qwen 32B', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false, pinned: false, custom: true }
    ]
  }
];

const INITIAL_HOSTS: HostItem[] = [
  {
    id: 'macbook',
    name: 'MacBook-Pro',
    status: 'online',
    shortStatus: '局域网 · E2EE',
    detail: '局域网直连 · 6ms · E2EE',
    workspaces: [
      {
        id: 'ws-pigo',
        name: 'pi-go',
        path: '~/projects/pi-go',
        branch: 'main*',
        files: [
          {
            name: 'ring-buffer.ts',
            path: 'packages/host/src/ring-buffer.ts',
            diff: '+24 -6',
            preview: `export class EventRingBuffer {\n  replaySince(lastSeq: number) {\n    if (lastSeq < this.minSeq - 1) return { mode: 'snapshot' };\n    return { mode: 'delta', events: this.items.filter(e => e.seq > lastSeq) };\n  }\n}`
          },
          {
            name: 'channel.ts',
            path: 'packages/protocol/src/channel.ts',
            diff: '+18 -2',
            preview: `// X25519 + Ed25519 + HKDF-SHA256 -> AES-256-GCM\nexport class E2EEChannel { ... }`
          }
        ]
      }
    ],
    chats: [
      {
        id: 'c1',
        wsId: 'ws-pigo',
        group: '今天',
        title: '重构断线补帧逻辑',
        status: 'idle',
        unread: false,
        model: 'Sonnet 4 · 高',
        userText: '把 FrameTransport 的断线续传改成按 seq 增量补帧，超出 2000 条环形缓冲时自动降级拉快照。',
        thinking: '先核对 EventRingBuffer 的环形指针与最小序列号下界：当客户端重连携带 lastSeq >= minSeq - 1 时走增量切片，超窗则返回 snapshot 交由上层恢复。',
        thinkingDuration: '2.4 秒',
        steps: [
          { kind: 'read', text: 'packages/host/src/ring-buffer.ts', detail: '读取 72 行 · 确认 capacity = 2000 与 seq 游标' },
          { kind: 'edit', text: 'packages/host/src/ring-buffer.ts', diff: '+24 -6', detail: '新增 replaySince(lastSeq) 边界判定与快照降级' },
          { kind: 'run', text: 'pnpm --filter @pi-go/host test', detail: '✓ host.test.ts (4 passed) in 272ms' }
        ],
        reply: `已改为按 \`seq\` 增量补帧，并在环形缓冲溢出时自动降级到快照恢复，测试全部通过。

### 主要改动
- **增量切片回放**：重连握手携带 \`lastSeq\`，窗口内仅补发缺失帧。
- **超窗快照兜底**：一旦 \`lastSeq < minSeq - 1\`，直接返回 \`snapshot\` 信号。

\`\`\`ts
export function replaySince(buf: EventRingBuffer, lastSeq: number): ReplayResult {
  if (lastSeq < buf.minSeq - 1) {
    return { mode: 'snapshot', minSeq: buf.minSeq, maxSeq: buf.maxSeq };
  }
  return { mode: 'delta', events: buf.sliceAfter(lastSeq) };
}
\`\`\`

\`\`\`mermaid
flowchart LR
  A[重连携带 lastSeq] --> B{未超 2000 窗口?}
  B -->|是| C[delta 增量补帧]
  B -->|否| D[snapshot 拉快照]
  C --> E(对齐最新游标)
  D --> E
\`\`\`

> 验证结果：\`@pi-go/host\` 全部单测与 E2EE Relay 集成测试通过。`,
        stats: '8.4 秒 · 3 步 · 28.4K tokens · 74 tok/s',
        changedFiles: [
          { name: 'ring-buffer.ts', dir: 'packages/host/src', path: 'packages/host/src/ring-buffer.ts', add: '+24', del: '-6', created: false },
          { name: 'host.test.ts', dir: 'packages/host/src/__tests__', path: 'packages/host/src/__tests__/host.test.ts', add: '+38', del: '-0', created: true }
        ],
        queuedMsg: null
      },
      {
        id: 'c2',
        wsId: 'ws-pigo',
        group: '今天',
        title: '8 位滚动短码熔断测试',
        status: 'running',
        unread: false,
        model: 'Sonnet 4 · 高',
        userText: '给自托管 Relay 补上 8 位短码 60 秒过期和连续错 3 次熔断的单测。',
        thinking: '检查 Crockford Base32 字符表排除 0/O/1/I/L，并用假时钟推进 60s 校验自动失效。',
        thinkingDuration: '思考中',
        steps: [
          { kind: 'read', text: 'packages/relay/src/short-code.ts', detail: '核对 ShortCodeGuard 熔断计数与滑窗限流' },
          { kind: 'run', text: 'pnpm --filter @pi-go/relay test', running: true, detail: 'Running relay.test.ts...' }
        ],
        reply: '已确认 `short-code.ts` 排除了 `0 / O / 1 / I / L`，正在运行 60 秒过期与 3 次输错熔断测试',
        stats: '',
        changedFiles: [],
        queuedMsg: '顺便测一下 Relay 重启后宿主机自动重灌白名单。'
      }
    ]
  },
  {
    id: 'linux-srv',
    name: 'prod-ubuntu',
    status: 'online',
    shortStatus: '无头 Linux · E2EE',
    detail: '自托管 Relay E2EE · 24ms',
    workspaces: [
      { id: 'ws-srv', name: 'gpu-trainer', path: '/srv/code/gpu-trainer', branch: 'main', files: [] }
    ],
    chats: []
  }
];

function loadNum(key: string, fallback: number): number {
  try {
    const v = Number(localStorage.getItem(key));
    return Number.isFinite(v) && v > 0 ? v : fallback;
  } catch {
    return fallback;
  }
}

export const platformBridge = detectPlatformBridge();
export const liveTransport = new PiGoTransport();

export interface AppState {
  // Appearance
  themePref: 'light' | 'dark' | 'system';
  accentSource: 'preset' | 'custom';
  preset: string;
  customHue: number;
  motionLevel: 'standard' | 'lively' | 'reduced';
  chatFontSize: 'compact' | 'normal' | 'large';
  foldCompletedSteps: boolean;
  // Layout
  leftPref: LeftPref;
  leftOpenOverlay: boolean;
  rightOpen: boolean;
  rightExpanded: boolean;
  rightView: 'overview' | 'detail';
  detailTab: string;
  leftWidth: number;
  rightWidth: number;
  resizingSide: null | 'left' | 'right';
  willCollapse: boolean;
  // Settings navigation
  settingsOpen: boolean;
  settingsPage: SettingsPage;
  selectedProviderId: string | null;
  // Data
  hosts: HostItem[];
  activeHostId: string;
  activeChatId: string | null;
  blankWsId: string;
  sidebarFilter: 'all' | 'running' | 'unread';
  sidebarSearch: string;
  groupByWorkspace: boolean;
  steerMode: 'steer' | 'queue';
  // Models & Providers
  providers: PiProviderEntry[];
  activeModelKey: string;
  activeThinking: string;
  defaultModelKey: string;
  // Relay & Devices
  relayUrl: string;
  trustedDevices: TrustedDeviceSummary[];
  enabledPlugins: Record<string, boolean>;
  // Sheets & UI helpers
  activeSheet: null | 'features' | 'pair' | 'picker' | 'mermaid';
  mermaidModalSvg: string;
  toastText: string | null;
  // Actions
  showToast: (msg: string) => void;
  setThemePref: (pref: 'light' | 'dark' | 'system') => void;
  setPreset: (preset: string) => void;
  setCustomHue: (hue: number) => void;
  cycleFontSize: () => void;
  cycleMotion: () => void;
  toggleFoldSteps: () => void;
  setLeftPref: (p: LeftPref) => void;
  setLeftOpenOverlay: (open: boolean) => void;
  setRightOpen: (open: boolean) => void;
  setRightExpanded: (exp: boolean) => void;
  setRightView: (v: 'overview' | 'detail') => void;
  setDetailTab: (tab: string) => void;
  setLeftWidth: (w: number, persist?: boolean) => void;
  setRightWidth: (w: number, persist?: boolean) => void;
  setResizing: (side: null | 'left' | 'right', willCollapse?: boolean) => void;
  resetLayoutWidths: () => void;
  openSettings: (page?: SettingsPage) => void;
  closeSettings: () => void;
  setSettingsPage: (page: SettingsPage, providerId?: string | null) => void;
  selectHost: (hostId: string) => void;
  selectChat: (chatId: string | null) => void;
  setBlankWsId: (wsId: string) => void;
  setSidebarFilter: (f: 'all' | 'running' | 'unread') => void;
  setSidebarSearch: (q: string) => void;
  toggleGroupByWorkspace: () => void;
  toggleSteerMode: () => void;
  setActiveSheet: (s: null | 'features' | 'pair' | 'picker' | 'mermaid', svg?: string) => void;
  setRelayUrl: (url: string) => void;
  // Chat interactions
  sendMessageOrCommand: (text: string) => void;
  abortActiveChat: () => void;
  renameActiveChat: (title: string) => void;
  // Provider/Model actions
  selectModel: (modelKey: string, thinking?: string) => void;
  togglePinModel: (providerId: string, modelId: string) => void;
  setDefaultModel: (modelKey: string) => void;
  updateProviderConfig: (providerId: string, patch: { baseUrl?: string; apiKey?: string; headers?: ProviderHeaderEntry[] }) => void;
  addCustomProvider: (prov: { name: string; id: string; api: string; baseUrl: string; apiKey?: string; headers: ProviderHeaderEntry[] }) => string;
  deleteCustomProvider: (providerId: string) => void;
  addCustomModel: (providerId: string, model: PiModelEntry) => void;
  deleteCustomModel: (providerId: string, modelId: string) => void;
  revokeDevice: (deviceId: string) => void;
  togglePlugin: (key: string) => void;
  addWorkspaceToActiveHost: (name: string, dirPath: string) => void;
  connectedHostId: string | null;
  hydrateFromLiveHost: (hostId: string) => Promise<void>;
  handleLiveHostEvent: (msg: HostRpcMessage) => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  themePref: 'light',
  accentSource: 'preset',
  preset: 'mist',
  customHue: 267,
  motionLevel: 'standard',
  chatFontSize: 'normal',
  foldCompletedSteps: true,

  leftPref: 'auto',
  leftOpenOverlay: false,
  rightOpen: true,
  rightExpanded: false,
  rightView: 'overview',
  detailTab: 'trajectory',
  leftWidth: loadNum('pigo_left_w', LAYOUT_LIMITS.leftDefault),
  rightWidth: loadNum('pigo_right_w', 0),
  resizingSide: null,
  willCollapse: false,

  settingsOpen: false,
  settingsPage: 'hub',
  selectedProviderId: null,

  hosts: INITIAL_HOSTS,
  connectedHostId: null,
  activeHostId: 'macbook',
  activeChatId: 'c1',
  blankWsId: 'ws-pigo',
  sidebarFilter: 'all',
  sidebarSearch: '',
  groupByWorkspace: false,
  steerMode: 'steer',

  providers: INITIAL_PROVIDERS,
  activeModelKey: 'anthropic/claude-sonnet-4',
  activeThinking: 'high',
  defaultModelKey: 'anthropic/claude-sonnet-4',

  relayUrl: platformBridge.defaultRelayUrl(),
  trustedDevices: [
    { id: 'd1', name: 'iPhone 16 Pro', platform: 'Capacitor iOS', publicKey: 'ed25519:9F2A…4C18', addedAt: '2026-12-18', lastSeenAt: '刚刚' },
    { id: 'd2', name: `${platformBridge.deviceName}（当前）`, platform: platformBridge.kind, publicKey: 'ed25519:3B8E…7D02', addedAt: '2026-12-19', lastSeenAt: '在线' }
  ],
  enabledPlugins: {
    trajectory: true,
    changes: true,
    files: true,
    tree: true,
    usage: true,
    magicContext: false
  },

  activeSheet: null,
  mermaidModalSvg: '',
  toastText: null,

  showToast(msg) {
    set({ toastText: msg });
    window.setTimeout(() => {
      if (get().toastText === msg) set({ toastText: null });
    }, 2400);
  },

  setThemePref: (themePref) => set({ themePref }),
  setPreset: (preset) => set({ accentSource: 'preset', preset }),
  setCustomHue: (customHue) => set({ accentSource: 'custom', customHue }),
  cycleFontSize: () => {
    const order: Array<'compact' | 'normal' | 'large'> = ['compact', 'normal', 'large'];
    const cur = get().chatFontSize;
    set({ chatFontSize: order[(order.indexOf(cur) + 1) % order.length]! });
  },
  cycleMotion: () => {
    const order: Array<'standard' | 'lively' | 'reduced'> = ['standard', 'lively', 'reduced'];
    const cur = get().motionLevel;
    set({ motionLevel: order[(order.indexOf(cur) + 1) % order.length]! });
  },
  toggleFoldSteps: () => set((s) => ({ foldCompletedSteps: !s.foldCompletedSteps })),

  setLeftPref: (leftPref) => set({ leftPref }),
  setLeftOpenOverlay: (leftOpenOverlay) => set({ leftOpenOverlay }),
  setRightOpen: (rightOpen) => set({ rightOpen }),
  setRightExpanded: (rightExpanded) => set({ rightExpanded }),
  setRightView: (rightView) => set({ rightView, ...(rightView === 'overview' ? { rightExpanded: false } : {}) }),
  setDetailTab: (detailTab) => set({ detailTab }),
  setLeftWidth: (w, persist) => {
    set({ leftWidth: Math.round(w) });
    if (persist) {
      try { localStorage.setItem('pigo_left_w', String(Math.round(w))); } catch {}
    }
  },
  setRightWidth: (w, persist) => {
    set({ rightWidth: Math.round(w) });
    if (persist) {
      try {
        if (w <= 0) localStorage.removeItem('pigo_right_w');
        else localStorage.setItem('pigo_right_w', String(Math.round(w)));
      } catch {}
    }
  },
  setResizing: (resizingSide, willCollapse = false) => set({ resizingSide, willCollapse }),
  resetLayoutWidths: () => {
    try {
      localStorage.removeItem('pigo_left_w');
      localStorage.removeItem('pigo_right_w');
    } catch {}
    set({ leftWidth: LAYOUT_LIMITS.leftDefault, rightWidth: 0 });
    get().showToast('已恢复 DSH 默认侧栏宽度');
  },

  openSettings: (page = 'hub') => set({ settingsOpen: true, settingsPage: page, leftOpenOverlay: false, activeSheet: null }),
  closeSettings: () => set({ settingsOpen: false }),
  setSettingsPage: (settingsPage, providerId) =>
    set((s) => ({
      settingsPage,
      selectedProviderId: providerId !== undefined ? providerId : s.selectedProviderId
    })),

  selectHost: (activeHostId) => {
    const h = get().hosts.find((x) => x.id === activeHostId);
    if (!h) return;
    if (h.status === 'offline') {
      get().showToast(`${h.name} 当前离线`);
      return;
    }
    set({
      activeHostId,
      activeChatId: h.chats[0]?.id ?? null,
      blankWsId: h.workspaces[0]?.id ?? '',
      leftOpenOverlay: false
    });
  },
  selectChat: (activeChatId) =>
    set((s) => ({
      activeChatId,
      settingsOpen: false,
      leftOpenOverlay: false,
      hosts: s.hosts.map((h) =>
        h.id !== s.activeHostId
          ? h
          : { ...h, chats: h.chats.map((c) => (c.id === activeChatId ? { ...c, unread: false } : c)) }
      )
    })),
  setBlankWsId: (blankWsId) => set({ blankWsId }),
  setSidebarFilter: (sidebarFilter) => set({ sidebarFilter }),
  setSidebarSearch: (sidebarSearch) => set({ sidebarSearch }),
  toggleGroupByWorkspace: () => set((s) => ({ groupByWorkspace: !s.groupByWorkspace })),
  toggleSteerMode: () => set((s) => ({ steerMode: s.steerMode === 'steer' ? 'queue' : 'steer' })),
  setActiveSheet: (activeSheet, mermaidModalSvg = '') => set({ activeSheet, mermaidModalSvg }),
  setRelayUrl: (relayUrl) => {
    try { localStorage.setItem('pigo_relay_url', relayUrl); } catch {}
    set({ relayUrl });
    get().showToast('已保存默认自托管 Relay 地址');
  },

  sendMessageOrCommand: (raw) => {
    const text = raw.trim();
    if (!text) return;
    const s = get();
    // 3-way slash dispatch (§5.5)
    if (text.startsWith('/')) {
      const [cmd, ...rest] = text.split(/\s+/);
      const arg = rest.join(' ').trim();
      if (cmd === '/new') {
        set({ activeChatId: null, settingsOpen: false });
        return;
      }
      if (cmd === '/tree') {
        set({ rightOpen: true, rightView: 'detail', detailTab: 'tree' });
        return;
      }
      if (cmd === '/abort') {
        s.abortActiveChat();
        return;
      }
      if (cmd === '/name' && arg) {
        s.renameActiveChat(arg);
        return;
      }
      if (cmd === '/compact') {
        s.showToast('已发送上下文压缩请求（RPC compact）');
        return;
      }
      if (cmd === '/fork') {
        s.showToast('已从当前节点分叉出新对话（RPC fork）');
        return;
      }
      if (cmd === '/ctx-status') {
        s.showToast('Magic Context · 占用 34% · 2 个活跃分舱（disposition: handled）');
        return;
      }
    }

    const host = s.hosts.find((h) => h.id === s.activeHostId);
    if (!host) return;
    const curChat = host.chats.find((c) => c.id === s.activeChatId);

    if (!curChat) {
      const wsId = s.blankWsId || host.workspaces[0]?.id || 'ws-pigo';
      const modelObj = s.providers
        .flatMap((p) => p.models.map((m) => ({ key: `${p.id}/${m.id}`, short: m.shortName || m.name })))
        .find((m) => m.key === s.activeModelKey);
      const modelLabel = `${modelObj?.short || 'Sonnet 4'} · ${THINKING_LABELS[s.activeThinking] || s.activeThinking}`;

      if (liveTransport.isConnected && s.connectedHostId === host.id) {
        const tempId = `pending-${Date.now().toString(36)}`;
        const optimistic: ChatItem = {
          id: tempId,
          wsId,
          group: '今天',
          title: text.slice(0, 24),
          status: 'running',
          unread: false,
          model: modelLabel,
          userText: text,
          steps: [{ kind: 'run', text: '已经 E2EE 通道发送至宿主机 pi --mode rpc', running: true }],
          reply: '',
          stats: '生成中…',
          changedFiles: [],
          queuedMsg: null
        };
        set({
          activeChatId: tempId,
          hosts: s.hosts.map((h) => (h.id === host.id ? { ...h, chats: [optimistic, ...h.chats] } : h))
        });
        void liveTransport
          .rpc<{ sessionId: string; result?: Record<string, unknown> }>({
            method: 'sessions.create',
            params: { workspaceId: wsId, prompt: text, model: s.activeModelKey, thinkingLevel: s.activeThinking }
          })
          .then((res) => {
            set((cur) => ({
              activeChatId: cur.activeChatId === tempId ? res.sessionId : cur.activeChatId,
              hosts: cur.hosts.map((h) =>
                h.id !== host.id
                  ? h
                  : {
                      ...h,
                      chats: h.chats.map((c) =>
                        c.id === tempId
                          ? {
                              ...c,
                              id: res.sessionId,
                              steps: [{ kind: 'run', text: '宿主机 pi --mode rpc 已受理会话', detail: `sessionId: ${res.sessionId}` }]
                            }
                          : c
                      )
                    }
              )
            }));
          })
          .catch((err) => {
            get().showToast(`宿主机 RPC 失败：${err instanceof Error ? err.message : String(err)}`);
          });
        return;
      }

      const newId = `c-${Date.now().toString(36)}`;
      const created: ChatItem = {
        id: newId,
        wsId,
        group: '今天',
        title: text.slice(0, 24),
        status: 'idle',
        unread: false,
        model: modelLabel,
        userText: text,
        steps: [{ kind: 'read', text: '分析当前工作区上下文', detail: '已读取项目结构并完成分析' }],
        reply: `已收到指令：**${text}**。\n\n在「设置 → 远程主机」配对你的无头 Linux / Mac \`pi-go-host\` 后，所有消息都将经 E2EE 实时送达宿主机的 \`pi --mode rpc\` 执行。`,
        stats: '1.2 秒 · 1 步 · 2.1K tokens',
        changedFiles: [],
        queuedMsg: null
      };
      set({
        activeChatId: newId,
        hosts: s.hosts.map((h) => (h.id === host.id ? { ...h, chats: [created, ...h.chats] } : h))
      });
      return;
    }

    if (curChat.status === 'running') {
      if (s.steerMode === 'queue') {
        set({
          hosts: s.hosts.map((h) =>
            h.id !== host.id
              ? h
              : { ...h, chats: h.chats.map((c) => (c.id === curChat.id ? { ...c, queuedMsg: text } : c)) }
          )
        });
        s.showToast('已加入发送队列（本轮结束后发送）');
      } else {
        s.showToast('已插话（RPC steer），AI 下一步将看到');
      }
      if (liveTransport.isConnected && s.connectedHostId === host.id) {
        void liveTransport
          .rpc({
            method: 'sessions.prompt',
            params: { sessionId: curChat.id, text, streamingBehavior: s.steerMode === 'queue' ? 'followUp' : 'steer' }
          })
          .catch(() => {});
      }
      return;
    }

    if (liveTransport.isConnected && s.connectedHostId === host.id) {
      set({
        hosts: s.hosts.map((h) =>
          h.id !== host.id
            ? h
            : {
                ...h,
                chats: h.chats.map((c) =>
                  c.id === curChat.id ? { ...c, status: 'running', userText: text, reply: '', stats: '生成中…' } : c
                )
              }
        )
      });
      void liveTransport
        .rpc({ method: 'sessions.prompt', params: { sessionId: curChat.id, text } })
        .catch((err) => get().showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    set({
      hosts: s.hosts.map((h) =>
        h.id !== host.id
          ? h
          : {
              ...h,
              chats: h.chats.map((c) =>
                c.id === curChat.id
                  ? { ...c, userText: text, reply: `已处理：**${text}**。` }
                  : c
              )
            }
      )
    });
  },

  abortActiveChat: () => {
    const s = get();
    set({
      hosts: s.hosts.map((h) =>
        h.id !== s.activeHostId
          ? h
          : {
              ...h,
              chats: h.chats.map((c) => (c.id === s.activeChatId ? { ...c, status: 'idle' } : c))
            }
      )
    });
    s.showToast('已中止当前生成');
  },

  renameActiveChat: (title) => {
    const s = get();
    set({
      hosts: s.hosts.map((h) =>
        h.id !== s.activeHostId
          ? h
          : {
              ...h,
              chats: h.chats.map((c) => (c.id === s.activeChatId ? { ...c, title } : c))
            }
      )
    });
    s.showToast(`已重命名对话：${title}`);
  },

  selectModel: (modelKey, thinking) => {
    const s = get();
    const found = s.providers
      .flatMap((p) => p.models.map((m) => ({ key: `${p.id}/${m.id}`, m })))
      .find((x) => x.key === modelKey);
    if (!found) return;
    const levels = found.m.thinkingLevels ?? ['off'];
    const nextT = thinking && levels.includes(thinking) ? thinking : levels.includes(s.activeThinking) ? s.activeThinking : levels[levels.length - 1] ?? 'off';
    const hasT = levels.length > 1 || levels[0] !== 'off';
    const label = hasT ? `${found.m.shortName || found.m.name} · ${THINKING_LABELS[nextT] || nextT}` : (found.m.shortName || found.m.name);

    set({
      activeModelKey: modelKey,
      activeThinking: nextT,
      hosts: s.hosts.map((h) =>
        h.id !== s.activeHostId
          ? h
          : { ...h, chats: h.chats.map((c) => (c.id === s.activeChatId ? { ...c, model: label } : c)) }
      )
    });
    if (liveTransport.isConnected && s.activeChatId) {
      const [providerId, ...rest] = modelKey.split('/');
      void liveTransport.rpc({
        method: 'sessions.setModel',
        params: { sessionId: s.activeChatId, providerId: providerId!, modelId: rest.join('/'), thinkingLevel: nextT }
      }).catch(() => {});
    }
  },

  togglePinModel: (providerId, modelId) => {
    const s = get();
    const prov = s.providers.find((p) => p.id === providerId);
    if (!prov || prov.authType === 'none') {
      s.showToast('请先为该供应商配置密钥后再勾选模型');
      return;
    }
    const providers = s.providers.map((p) =>
      p.id !== providerId
        ? p
        : { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, pinned: !m.pinned } : m)) }
    );
    set({ providers });
    const enabledModels = providers.flatMap((p) =>
      p.authType === 'none' ? [] : p.models.filter((m) => m.pinned).map((m) => `${p.id}/${m.id}`)
    );
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'models.setEnabled', params: { enabledModels, defaultModel: s.defaultModelKey } }).catch(() => {});
    }
  },

  setDefaultModel: (defaultModelKey) => {
    set({ defaultModelKey });
    get().selectModel(defaultModelKey);
    get().showToast('已更新默认模型');
  },

  updateProviderConfig: (providerId, patch) => {
    const s = get();
    const providers = s.providers.map((p) => {
      if (p.id !== providerId) return p;
      const nextHeaders = patch.headers ?? p.headers;
      const hasKey = Boolean(patch.apiKey && patch.apiKey.trim());
      const nextAuthType = hasKey ? 'apikey' : p.authType;
      const nextAuthLabel = hasKey
        ? `API Key · ${patch.apiKey!.trim().slice(0, 6)}…${patch.apiKey!.trim().slice(-4)}`
        : p.custom && p.authType === 'custom'
          ? nextHeaders.length > 0
            ? `自定义请求头 (${nextHeaders.length})`
            : '免密 · models.json'
          : p.authLabel;
      return {
        ...p,
        baseUrl: patch.baseUrl?.trim() || p.baseUrl,
        headers: nextHeaders,
        authType: nextAuthType,
        authLabel: nextAuthLabel
      };
    });
    set({ providers });
    const updated = providers.find((p) => p.id === providerId);
    if (liveTransport.isConnected && updated) {
      void liveTransport.rpc({
        method: 'providers.upsert',
        params: {
          provider: {
            id: updated.id,
            name: updated.name,
            custom: updated.custom,
            api: updated.api,
            baseUrl: updated.baseUrl,
            apiKey: patch.apiKey?.trim() || undefined,
            headers: updated.headers
          }
        }
      }).catch(() => {});
    }
    s.showToast('已保存供应商配置');
  },

  addCustomProvider: (prov) => {
    const s = get();
    const rawId = prov.id.trim() || prov.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const id = s.providers.some((p) => p.id === rawId) ? `${rawId}-${Date.now().toString().slice(-3)}` : rawId;
    const hasKey = Boolean(prov.apiKey?.trim());
    const entry: PiProviderEntry = {
      id,
      name: prov.name.trim(),
      custom: true,
      api: prov.api,
      baseUrl: prov.baseUrl.trim(),
      authType: hasKey ? 'apikey' : 'custom',
      authLabel: hasKey
        ? `API Key · ${prov.apiKey!.trim().slice(0, 6)}…${prov.apiKey!.trim().slice(-4)}`
        : prov.headers.length > 0
          ? `自定义请求头 (${prov.headers.length})`
          : '免密 · models.json',
      headers: prov.headers,
      models: []
    };
    set({ providers: [...s.providers, entry] });
    if (liveTransport.isConnected) {
      void liveTransport.rpc({
        method: 'providers.upsert',
        params: {
          provider: {
            id: entry.id,
            name: entry.name,
            custom: true,
            api: entry.api,
            baseUrl: entry.baseUrl,
            apiKey: prov.apiKey?.trim() || undefined,
            headers: entry.headers
          }
        }
      }).catch(() => {});
    }
    s.showToast(`已添加自定义供应商「${entry.name}」`);
    return id;
  },

  deleteCustomProvider: (providerId) => {
    set((s) => ({
      providers: s.providers.filter((p) => p.id !== providerId),
      selectedProviderId: null,
      settingsPage: 'models'
    }));
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'providers.delete', params: { providerId } }).catch(() => {});
    }
    get().showToast('已删除自定义供应商');
  },

  addCustomModel: (providerId, model) => {
    const s = get();
    const prov = s.providers.find((p) => p.id === providerId);
    if (!prov) return;
    const configured = prov.authType !== 'none';
    const nextModel: PiModelEntry = { ...model, pinned: configured, custom: true };
    set({
      providers: s.providers.map((p) => (p.id === providerId ? { ...p, models: [...p.models, nextModel] } : p))
    });
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'models.addCustom', params: { providerId, model: nextModel } }).catch(() => {});
    }
    s.showToast(`已添加模型 ${model.name}`);
  },

  deleteCustomModel: (providerId, modelId) => {
    set((s) => ({
      providers: s.providers.map((p) =>
        p.id === providerId ? { ...p, models: p.models.filter((m) => m.id !== modelId) } : p
      )
    }));
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'models.deleteCustom', params: { providerId, modelId } }).catch(() => {});
    }
    get().showToast(`已移除自定义模型 ${modelId}`);
  },

  revokeDevice: (deviceId) => {
    set((s) => ({ trustedDevices: s.trustedDevices.filter((d) => d.id !== deviceId) }));
    if (liveTransport.isConnected) {
      void liveTransport.rpc({ method: 'devices.revoke', params: { deviceId } }).catch(() => {});
    }
    get().showToast('已吊销该设备，Relay 已实时断开连接');
  },

  togglePlugin: (key) =>
    set((s) => ({
      enabledPlugins: { ...s.enabledPlugins, [key]: !s.enabledPlugins[key] }
    })),

  addWorkspaceToActiveHost: (name, dirPath) => {
    const id = `ws-${Date.now().toString(36)}`;
    set((s) => ({
      blankWsId: id,
      activeChatId: null,
      activeSheet: null,
      hosts: s.hosts.map((h) =>
        h.id !== s.activeHostId
          ? h
          : { ...h, workspaces: [...h.workspaces, { id, name, path: dirPath, branch: 'main', files: [] }] }
      )
    }));
    if (liveTransport.isConnected && get().connectedHostId === get().activeHostId) {
      void liveTransport.rpc({ method: 'workspaces.add', params: { path: dirPath, name } }).catch(() => {});
    }
    get().showToast(`已添加工作区「${name}」`);
  },

  hydrateFromLiveHost: async (hostId) => {
    try {
      const [info, wsRes, provRes, devRes, sessRes] = await Promise.all([
        liveTransport.rpc<{ hostId: string; hostName: string; hostSignPub: string; platform: string; relayUrl?: string }>({ method: 'host.info' }),
        liveTransport.rpc<{ workspaces: Array<{ id: string; name: string; path: string }> }>({ method: 'workspaces.list' }),
        liveTransport.rpc<{ providers: PiProviderEntry[] }>({ method: 'providers.list' }),
        liveTransport.rpc<{ devices: TrustedDeviceSummary[] }>({ method: 'devices.list' }),
        liveTransport.rpc<{ sessions: Array<{ id: string; workspaceId: string; title: string; running?: boolean }> }>({ method: 'sessions.list', params: {} })
      ]);

      const workspaces: WorkspaceItem[] = (wsRes.workspaces || []).map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        branch: 'main',
        files: []
      }));

      const chats: ChatItem[] = (sessRes.sessions || []).map((sess) => ({
        id: sess.id,
        wsId: sess.workspaceId || workspaces[0]?.id || 'default',
        group: '今天',
        title: sess.title || sess.id,
        status: sess.running ? 'running' : 'idle',
        unread: false,
        model: 'Pi RPC',
        userText: sess.title || '',
        steps: [],
        reply: '',
        stats: '已从宿主机同步',
        changedFiles: [],
        queuedMsg: null
      }));

      const liveHost: HostItem = {
        id: info.hostId || hostId,
        name: info.hostName || hostId,
        status: 'online',
        shortStatus: 'E2EE 已直连',
        detail: `已通过自托管 Relay 端到端加密连接 · ${info.platform || 'linux'}`,
        workspaces: workspaces.length
          ? workspaces
          : [{ id: 'ws-default', name: 'home', path: '~', branch: 'main', files: [] }],
        chats
      };

      set((s) => {
        const others = s.hosts.filter((h) => h.id !== liveHost.id);
        return {
          connectedHostId: liveHost.id,
          activeHostId: liveHost.id,
          activeChatId: chats[0]?.id ?? null,
          blankWsId: liveHost.workspaces[0]?.id ?? '',
          hosts: [liveHost, ...others],
          providers: provRes.providers?.length ? provRes.providers : s.providers,
          trustedDevices: devRes.devices?.length ? devRes.devices : s.trustedDevices,
          settingsOpen: false
        };
      });

      try {
        localStorage.setItem(
          'pigo_paired_hosts_v1',
          JSON.stringify([{ hostId: liveHost.id, hostName: liveHost.name, hostSignPub: info.hostSignPub, relayUrl: get().relayUrl }])
        );
      } catch {
        // ignore storage quota errors
      }
      get().showToast(`已同步宿主机「${liveHost.name}」（${workspaces.length} 个工作区）`);
    } catch (err) {
      get().showToast(`拉取宿主机数据失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  handleLiveHostEvent: (msg) => {
    if (msg.type !== 'session_event') return;
    const ev = msg.event;
    const evType = String(ev.type || '');
    const sessionId = msg.sessionId;
    const connectedId = get().connectedHostId;
    if (!connectedId) return;

    set((s) => ({
      hosts: s.hosts.map((h) => {
        if (h.id !== connectedId) return h;
        return {
          ...h,
          chats: h.chats.map((c) => {
            if (c.id !== sessionId && !c.id.startsWith('pending-')) return c;
            if (evType === 'message_update') {
              const ame = ev.assistantMessageEvent as { type?: string; delta?: string } | undefined;
              if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
                return { ...c, id: sessionId, reply: `${c.reply}${ame.delta}` };
              }
            }
            if (evType === 'message_delta' && typeof ev.delta === 'string') {
              return { ...c, id: sessionId, reply: `${c.reply}${ev.delta}` };
            }
            if (evType === 'agent_end') {
              return {
                ...c,
                id: sessionId,
                status: 'idle',
                steps: c.steps.map((st) => ({ ...st, running: false })),
                stats: 'E2EE 实时响应完成'
              };
            }
            return c;
          })
        };
      })
    }));
  }
}));
