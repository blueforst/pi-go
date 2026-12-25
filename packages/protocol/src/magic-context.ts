export const MAGIC_CONTEXT_SCHEMA_URL =
  'https://raw.githubusercontent.com/cortexkit/magic-context/master/assets/magic-context.schema.json';

export const MAGIC_CONTEXT_PI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
] as const;

export type MagicContextPiThinkingLevel = (typeof MAGIC_CONTEXT_PI_THINKING_LEVELS)[number];

export const MAGIC_CONTEXT_EMBEDDING_PROVIDERS = ['local', 'openai-compatible', 'off', 'synapse'] as const;
export type MagicContextEmbeddingProvider = (typeof MAGIC_CONTEXT_EMBEDDING_PROVIDERS)[number];

export const MAGIC_CONTEXT_EMBEDDING_FALLBACK_PROVIDERS = ['local', 'openai-compatible', 'off'] as const;
export type MagicContextEmbeddingFallbackProvider = (typeof MAGIC_CONTEXT_EMBEDDING_FALLBACK_PROVIDERS)[number];

export const MAGIC_CONTEXT_LOCAL_RUNTIMES = ['auto', 'native', 'wasm'] as const;
export type MagicContextLocalRuntime = (typeof MAGIC_CONTEXT_LOCAL_RUNTIMES)[number];

export const MAGIC_CONTEXT_LOCAL_DTYPES = [
  'auto',
  'fp32',
  'fp16',
  'q8',
  'int8',
  'uint8',
  'q4',
  'bnb4',
  'q4f16',
  'q2',
  'q2f16',
  'q1',
  'q1f16'
] as const;
export type MagicContextLocalDtype = (typeof MAGIC_CONTEXT_LOCAL_DTYPES)[number];

export const MAGIC_CONTEXT_RERANK_PROVIDERS = ['synapse', 'remote', 'off'] as const;
export type MagicContextRerankProvider = (typeof MAGIC_CONTEXT_RERANK_PROVIDERS)[number];

export const MAGIC_CONTEXT_PROMPT_SURFACES = ['full', 'light'] as const;
export type MagicContextPromptSurface = (typeof MAGIC_CONTEXT_PROMPT_SURFACES)[number];

export const MAGIC_CONTEXT_DREAMER_TASK_IDS = [
  'map-memories',
  'verify',
  'verify-broad',
  'curate',
  'compress-cues',
  'classify-memories',
  'retrospective',
  'maintain-docs',
  'promote-primers',
  'refresh-primers',
  'evaluate-smart-notes',
  'review-user-memories'
] as const;

export type MagicContextDreamerTaskId = (typeof MAGIC_CONTEXT_DREAMER_TASK_IDS)[number];

export interface MagicContextDreamerTaskConfig {
  schedule: string;
  tokenBudget?: number;
  recencyDays?: number;
  maxTokens?: number;
  promotionThreshold?: number;
}

export const DEFAULT_DREAMER_TASK_SCHEDULES: Record<MagicContextDreamerTaskId, string> = {
  'map-memories': '0 2 * * *',
  verify: '0 3 * * *',
  'verify-broad': '0 4 * * 0',
  curate: '0 4 * * 0',
  'compress-cues': '0 4 * * *',
  'classify-memories': '0 6 * * *',
  retrospective: '0 5 * * *',
  'maintain-docs': '',
  'promote-primers': '0 3 * * *',
  'refresh-primers': '0 3 * * *',
  'evaluate-smart-notes': '0 3 * * *',
  'review-user-memories': '0 3 * * *'
};

export interface MagicContextSettings {
  // Core master & UX
  enabled: boolean;
  language: string;
  allowHomeProject: boolean;
  autoUpdate: boolean;
  failClosedBlocking: boolean;
  toastDurationMs: number;
  keepSubagents: boolean;

  // Historian (summary & compression agent)
  historian: {
    disable: boolean;
    model: string;
    thinkingLevel: MagicContextPiThinkingLevel | '';
    fallbackModels: string[];
    twoPass: boolean;
    maxTokens?: number;
    temperature?: number;
    timeoutMs: number;
  };

  // Compaction & cache policy
  compaction: {
    enabled: boolean;
    executeThresholdPct: number;
    historyBudgetPct: number; // 0.05..0.50
    protectedTokens?: number; // 4000..1000000
    keepReasoningTokens?: number; // 0..1000000
    outputReserve?: number; // >= 0
    cacheTtl: string;
    temporalAwareness: boolean;
    commitClusterTrigger: {
      enabled: boolean;
      minClusters: number;
    };
    cavemanTextCompression: {
      enabled: boolean;
      minChars: number;
    };
  };

  // Dreamer (scheduled memory consolidation)
  dreamer: {
    enabled: boolean;
    model: string;
    thinkingLevel: MagicContextPiThinkingLevel | '';
    fallbackModels: string[];
    maxTokens?: number;
    injectDocs: boolean;
    tasks: Record<MagicContextDreamerTaskId, MagicContextDreamerTaskConfig>;
  };

  // Cross-session memory, auto-search, git commit indexing & smart notes
  memory: {
    enabled: boolean;
    autoPromote: boolean;
    injectionBudgetTokens: number;
    autoSearch: {
      enabled: boolean;
      scoreThreshold: number;
      minPromptChars: number;
    };
    gitCommitIndexing: {
      enabled: boolean;
      sinceDays: number;
      maxCommits: number;
    };
  };

  smartNotes: {
    enabled: boolean;
    retinaHandoff: boolean;
  };

  // Embedding & reranking
  embedding: {
    provider: MagicContextEmbeddingProvider;
    fallbackProvider: MagicContextEmbeddingFallbackProvider | '';
    model: string;
    endpoint: string;
    apiKey: string;
    localRuntime: MagicContextLocalRuntime;
    localDtype: MagicContextLocalDtype | '';
    dimensions?: number;
    maxInputTokens?: number;
  };

  rerank: {
    provider: MagicContextRerankProvider;
    endpoint: string;
    model: string;
    apiKey: string;
    timeoutMs: number;
    topN: number;
  };

  // Prompt, Pi extension & storage tuning
  promptSurface: {
    defaultPreset: MagicContextPromptSurface;
  };

  systemPromptInjection: {
    enabled: boolean;
    skipSignatures: string[];
  };

  todowrite: {
    enabled: boolean;
    overlay: boolean;
  };

  storage: {
    enforcePrivatePermissions: boolean;
  };

  sqlite: {
    cacheSizeMb: number;
    mmapSizeMb: number;
  };
}

export function createDefaultDreamerTasks(): Record<MagicContextDreamerTaskId, MagicContextDreamerTaskConfig> {
  return {
    'map-memories': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['map-memories'] },
    verify: { schedule: DEFAULT_DREAMER_TASK_SCHEDULES.verify },
    'verify-broad': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['verify-broad'] },
    curate: { schedule: DEFAULT_DREAMER_TASK_SCHEDULES.curate },
    'compress-cues': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['compress-cues'] },
    'classify-memories': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['classify-memories'] },
    retrospective: { schedule: DEFAULT_DREAMER_TASK_SCHEDULES.retrospective, recencyDays: 30 },
    'maintain-docs': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['maintain-docs'], maxTokens: 12000 },
    'promote-primers': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['promote-primers'], promotionThreshold: 2 },
    'refresh-primers': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['refresh-primers'] },
    'evaluate-smart-notes': { schedule: DEFAULT_DREAMER_TASK_SCHEDULES['evaluate-smart-notes'] },
    'review-user-memories': {
      schedule: DEFAULT_DREAMER_TASK_SCHEDULES['review-user-memories'],
      promotionThreshold: 3
    }
  };
}

export function createDefaultMagicContextSettings(): MagicContextSettings {
  return {
    enabled: true,
    language: '',
    allowHomeProject: false,
    autoUpdate: true,
    failClosedBlocking: true,
    toastDurationMs: 5000,
    keepSubagents: false,
    historian: {
      disable: false,
      model: '',
      thinkingLevel: '',
      fallbackModels: [],
      twoPass: false,
      timeoutMs: 600000
    },
    compaction: {
      enabled: true,
      executeThresholdPct: 65,
      historyBudgetPct: 0.15,
      cacheTtl: '5m',
      temporalAwareness: true,
      commitClusterTrigger: {
        enabled: true,
        minClusters: 3
      },
      cavemanTextCompression: {
        enabled: false,
        minChars: 500
      }
    },
    dreamer: {
      enabled: false,
      model: '',
      thinkingLevel: '',
      fallbackModels: [],
      injectDocs: true,
      tasks: createDefaultDreamerTasks()
    },
    memory: {
      enabled: true,
      autoPromote: true,
      injectionBudgetTokens: 4000,
      autoSearch: {
        enabled: true,
        scoreThreshold: 0.6,
        minPromptChars: 20
      },
      gitCommitIndexing: {
        enabled: false,
        sinceDays: 365,
        maxCommits: 2000
      }
    },
    smartNotes: {
      enabled: true,
      retinaHandoff: false
    },
    embedding: {
      provider: 'local',
      fallbackProvider: '',
      model: '',
      endpoint: '',
      apiKey: '',
      localRuntime: 'auto',
      localDtype: ''
    },
    rerank: {
      provider: 'synapse',
      endpoint: '',
      model: '',
      apiKey: '',
      timeoutMs: 1500,
      topN: 20
    },
    promptSurface: {
      defaultPreset: 'full'
    },
    systemPromptInjection: {
      enabled: true,
      skipSignatures: ['<!-- magic-context: skip -->']
    },
    todowrite: {
      enabled: false,
      overlay: true
    },
    storage: {
      enforcePrivatePermissions: true
    },
    sqlite: {
      cacheSizeMb: 64,
      mmapSizeMb: 0
    }
  };
}

export function cloneMagicContextSettings(src: MagicContextSettings): MagicContextSettings {
  return JSON.parse(JSON.stringify(src)) as MagicContextSettings;
}

export function areMagicContextSettingsEqual(a: MagicContextSettings, b: MagicContextSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type MagicContextConfigUpdateParams = {
  // Legacy flat fields (preserved for backward compatibility)
  enabled?: boolean;
  historianModel?: string;
  dreamerEnabled?: boolean;
  dreamerModel?: string;
  executeThresholdPct?: number;
  // Full structured configuration
  settings?: MagicContextSettings;
  // Direct JSONC replacement (validated before write)
  rawJsonc?: string;
};
