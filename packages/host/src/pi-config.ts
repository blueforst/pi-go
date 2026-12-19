import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PiModelEntry, PiProviderEntry, ProviderHeaderEntry } from '@pi-go/protocol';

interface PiAuthFile {
  [providerId: string]: {
    type?: 'api_key' | 'oauth';
    key?: string;
    access?: string;
  };
}

interface PiModelsFile {
  providers?: Record<
    string,
    {
      name?: string;
      api?: string;
      baseUrl?: string;
      apiKey?: string;
      headers?: Record<string, string>;
      models?: Array<{
        id: string;
        name?: string;
        contextWindow?: number;
        reasoning?: boolean;
        input?: string[];
      }>;
    }
  >;
}

interface PiSettingsFile {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  enabledModels?: string[];
  [key: string]: unknown;
}

interface BuiltinProviderDef {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  envVar: string;
  models: PiModelEntry[];
}

export const BUILTIN_PI_PROVIDERS: BuiltinProviderDef[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    envVar: 'ANTHROPIC_API_KEY',
    models: [
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', shortName: 'Sonnet 4', contextWindow: 200_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], vision: true },
      { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', shortName: 'Opus 4', contextWindow: 200_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'max'], vision: true },
      { id: 'claude-3-5-haiku-20241022', name: 'Claude Haiku 3.5', shortName: 'Haiku 3.5', contextWindow: 200_000, reasoning: false, thinkingLevels: ['off'], vision: true }
    ]
  },
  {
    id: 'openai',
    name: 'OpenAI',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    envVar: 'OPENAI_API_KEY',
    models: [
      { id: 'gpt-5', name: 'GPT-5', shortName: 'GPT-5', contextWindow: 400_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'], vision: true },
      { id: 'o4-mini', name: 'o4-mini', shortName: 'o4-mini', contextWindow: 200_000, reasoning: true, thinkingLevels: ['low', 'medium', 'high'], vision: true },
      { id: 'gpt-4.1', name: 'GPT-4.1', shortName: 'GPT-4.1', contextWindow: 1_000_000, reasoning: false, thinkingLevels: ['off'], vision: true }
    ]
  },
  {
    id: 'google',
    name: 'Google Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com',
    envVar: 'GEMINI_API_KEY',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', shortName: 'Gemini Pro', contextWindow: 1_000_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', shortName: 'Gemini Flash', contextWindow: 1_000_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true }
    ]
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    envVar: 'DEEPSEEK_API_KEY',
    models: [
      { id: 'deepseek-reasoner', name: 'DeepSeek R1', shortName: 'DeepSeek R1', contextWindow: 128_000, reasoning: true, thinkingLevels: ['low', 'medium', 'high'], vision: false },
      { id: 'deepseek-chat', name: 'DeepSeek V3', shortName: 'DeepSeek V3', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false }
    ]
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    envVar: 'OPENROUTER_API_KEY',
    models: [
      { id: 'qwen/qwen3-coder', name: 'Qwen3 Coder', shortName: 'Qwen3 Coder', contextWindow: 256_000, reasoning: true, thinkingLevels: ['off', 'medium', 'high'], vision: false },
      { id: 'moonshotai/kimi-k2', name: 'Kimi K2', shortName: 'Kimi K2', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false },
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4 (OR)', shortName: 'Sonnet OR', contextWindow: 200_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true }
    ]
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    envVar: 'XAI_API_KEY',
    models: [
      { id: 'grok-4', name: 'Grok 4', shortName: 'Grok 4', contextWindow: 256_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true },
      { id: 'grok-code-fast-1', name: 'Grok Code Fast', shortName: 'Grok Code', contextWindow: 256_000, reasoning: false, thinkingLevels: ['off'], vision: false }
    ]
  },
  {
    id: 'mistral',
    name: 'Mistral',
    api: 'openai-completions',
    baseUrl: 'https://api.mistral.ai/v1',
    envVar: 'MISTRAL_API_KEY',
    models: [
      { id: 'devstral-medium', name: 'Devstral Medium', shortName: 'Devstral', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false },
      { id: 'codestral-latest', name: 'Codestral', shortName: 'Codestral', contextWindow: 256_000, reasoning: false, thinkingLevels: ['off'], vision: false }
    ]
  }
];

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, filePath);
}

function maskKey(key: string): string {
  if (key.length <= 10) return '••••••';
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function recordToHeaders(obj?: Record<string, string>): ProviderHeaderEntry[] {
  if (!obj) return [];
  return Object.entries(obj).map(([key, value]) => ({ key, value }));
}

function headersToRecord(entries: ProviderHeaderEntry[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const h of entries) {
    const k = h.key.trim();
    if (k) out[k] = h.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export class PiConfigManager {
  readonly agentDir: string;
  readonly authPath: string;
  readonly modelsPath: string;
  readonly settingsPath: string;

  constructor(agentDir?: string) {
    this.agentDir =
      agentDir ||
      process.env.PI_AGENT_DIR ||
      path.join(os.homedir(), '.pi', 'agent');
    this.authPath = path.join(this.agentDir, 'auth.json');
    this.modelsPath = path.join(this.agentDir, 'models.json');
    this.settingsPath = path.join(this.agentDir, 'settings.json');
  }

  listProviders(): {
    providers: PiProviderEntry[];
    enabledModels: string[];
    defaultModel?: string;
  } {
    const auth = readJsonSafe<PiAuthFile>(this.authPath, {});
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const settings = readJsonSafe<PiSettingsFile>(this.settingsPath, {});
    const enabledSet = new Set(settings.enabledModels ?? []);
    const customProvMap = modelsFile.providers ?? {};
    const providers: PiProviderEntry[] = [];

    for (const def of BUILTIN_PI_PROVIDERS) {
      const override = customProvMap[def.id];
      const authEntry = auth[def.id];
      let authType: PiProviderEntry['authType'] = 'none';
      let authLabel = '未配置';

      if (authEntry?.type === 'oauth' || authEntry?.access) {
        authType = 'oauth';
        authLabel = 'OAuth 已登录';
      } else if (authEntry?.key) {
        authType = 'apikey';
        authLabel = `API Key · ${maskKey(authEntry.key)}`;
      } else if (override?.apiKey) {
        authType = 'apikey';
        authLabel = `API Key · ${maskKey(override.apiKey)}`;
      } else if (process.env[def.envVar]) {
        authType = 'env';
        authLabel = `环境变量 · ${def.envVar}`;
      }

      const mergedModels: PiModelEntry[] = def.models.map((m) => ({
        ...m,
        pinned: enabledSet.has(`${def.id}/${m.id}`)
      }));

      for (const cm of override?.models ?? []) {
        if (!mergedModels.some((x) => x.id === cm.id)) {
          mergedModels.push({
            id: cm.id,
            name: cm.name || cm.id,
            shortName: (cm.name || cm.id).slice(0, 16),
            contextWindow: cm.contextWindow ?? 128_000,
            reasoning: Boolean(cm.reasoning),
            thinkingLevels: cm.reasoning ? ['off', 'low', 'medium', 'high'] : ['off'],
            vision: Boolean(cm.input?.includes('image')),
            pinned: enabledSet.has(`${def.id}/${cm.id}`),
            custom: true
          });
        }
      }

      providers.push({
        id: def.id,
        name: def.name,
        custom: false,
        api: override?.api || def.api,
        baseUrl: override?.baseUrl || def.baseUrl,
        authType,
        authLabel,
        headers: recordToHeaders(override?.headers),
        models: mergedModels
      });
    }

    const builtinIds = new Set(BUILTIN_PI_PROVIDERS.map((p) => p.id));
    for (const [id, entry] of Object.entries(customProvMap)) {
      if (builtinIds.has(id)) continue;
      const authEntry = auth[id];
      const key = authEntry?.key || entry.apiKey;
      const headers = recordToHeaders(entry.headers);
      const authType: PiProviderEntry['authType'] = key ? 'apikey' : 'custom';
      const authLabel = key
        ? `API Key · ${maskKey(key)}`
        : headers.length > 0
          ? `自定义请求头 (${headers.length})`
          : '免密 · models.json';

      providers.push({
        id,
        name: entry.name || id,
        custom: true,
        api: entry.api || 'openai-completions',
        baseUrl: entry.baseUrl || '',
        authType,
        authLabel,
        headers,
        models: (entry.models ?? []).map((cm) => ({
          id: cm.id,
          name: cm.name || cm.id,
          shortName: (cm.name || cm.id).slice(0, 16),
          contextWindow: cm.contextWindow ?? 128_000,
          reasoning: Boolean(cm.reasoning),
          thinkingLevels: cm.reasoning ? ['off', 'low', 'medium', 'high'] : ['off'],
          vision: Boolean(cm.input?.includes('image')),
          pinned: enabledSet.has(`${id}/${cm.id}`),
          custom: true
        }))
      });
    }

    return {
      providers,
      enabledModels: [...enabledSet],
      defaultModel:
        settings.defaultProvider && settings.defaultModel
          ? `${settings.defaultProvider}/${settings.defaultModel}`
          : settings.defaultModel
    };
  }

  upsertProvider(params: {
    id: string;
    name: string;
    custom: boolean;
    api: string;
    baseUrl: string;
    apiKey?: string;
    headers: ProviderHeaderEntry[];
  }): void {
    if (params.apiKey && params.apiKey.trim()) {
      const auth = readJsonSafe<PiAuthFile>(this.authPath, {});
      auth[params.id] = { type: 'api_key', key: params.apiKey.trim() };
      writeJsonSafe(this.authPath, auth, 0o600);
    }

    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    modelsFile.providers = modelsFile.providers ?? {};
    const prev = modelsFile.providers[params.id] ?? {};
    const headerRec = headersToRecord(params.headers);

    modelsFile.providers[params.id] = {
      ...prev,
      name: params.name,
      api: params.api,
      baseUrl: params.baseUrl,
      ...(headerRec ? { headers: headerRec } : { headers: undefined })
    };
    if (!headerRec) {
      delete modelsFile.providers[params.id]!.headers;
    }
    writeJsonSafe(this.modelsPath, modelsFile, 0o600);
  }

  deleteCustomProvider(providerId: string): void {
    const isBuiltin = BUILTIN_PI_PROVIDERS.some((p) => p.id === providerId);
    if (isBuiltin) {
      throw new Error(`Cannot delete built-in Pi provider: ${providerId}`);
    }
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    if (modelsFile.providers && providerId in modelsFile.providers) {
      delete modelsFile.providers[providerId];
      writeJsonSafe(this.modelsPath, modelsFile, 0o600);
    }
  }

  addCustomModel(providerId: string, model: PiModelEntry): void {
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    modelsFile.providers = modelsFile.providers ?? {};
    const prev = modelsFile.providers[providerId] ?? {};
    const list = prev.models ?? [];
    if (list.some((m) => m.id === model.id)) {
      throw new Error(`Model already exists: ${model.id}`);
    }
    list.push({
      id: model.id,
      name: model.name || model.id,
      contextWindow: model.contextWindow ?? 128_000,
      reasoning: Boolean(model.reasoning),
      input: model.vision ? ['text', 'image'] : ['text']
    });
    modelsFile.providers[providerId] = { ...prev, models: list };
    writeJsonSafe(this.modelsPath, modelsFile, 0o600);
  }

  deleteCustomModel(providerId: string, modelId: string): void {
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const prov = modelsFile.providers?.[providerId];
    if (!prov?.models) return;
    prov.models = prov.models.filter((m) => m.id !== modelId);
    writeJsonSafe(this.modelsPath, modelsFile, 0o600);
  }

  setEnabledModels(enabledModels: string[], defaultModel?: string): void {
    const settings = readJsonSafe<PiSettingsFile>(this.settingsPath, {});
    settings.enabledModels = enabledModels;
    if (defaultModel && defaultModel.includes('/')) {
      const idx = defaultModel.indexOf('/');
      settings.defaultProvider = defaultModel.slice(0, idx);
      settings.defaultModel = defaultModel.slice(idx + 1);
    }
    writeJsonSafe(this.settingsPath, settings, 0o644);
  }
}
