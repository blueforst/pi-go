import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
  envVar?: string;
  builtinHeaders?: ProviderHeaderEntry[];
  models: PiModelEntry[];
}

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'openai-codex': 'OpenAI Codex',
  google: 'Google Gemini',
  'google-vertex': 'Google Vertex AI',
  'amazon-bedrock': 'Amazon Bedrock',
  'azure-openai-responses': 'Azure OpenAI',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  'github-copilot': 'GitHub Copilot',
  xai: 'xAI (Grok)',
  groq: 'Groq',
  cerebras: 'Cerebras',
  fireworks: 'Fireworks AI',
  mistral: 'Mistral',
  huggingface: 'Hugging Face',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  'cloudflare-ai-gateway': 'Cloudflare AI Gateway',
  'cloudflare-workers-ai': 'Cloudflare Workers AI',
  'kimi-coding': 'Kimi Coding',
  moonshotai: 'Moonshot AI',
  'moonshotai-cn': 'Moonshot AI (中国)',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax (中国)',
  opencode: 'OpenCode',
  'opencode-go': 'OpenCode Go',
  xiaomi: 'Xiaomi MiMo',
  'xiaomi-token-plan-cn': 'Xiaomi Token Plan (中国)',
  'xiaomi-token-plan-sgp': 'Xiaomi Token Plan (新加坡)',
  'xiaomi-token-plan-ams': 'Xiaomi Token Plan (欧洲)',
  zai: 'Z.AI (智谱)'
};

function formatProviderName(id: string): string {
  if (PROVIDER_DISPLAY_NAMES[id]) return PROVIDER_DISPLAY_NAMES[id]!;
  return id
    .split('-')
    .map((s) => (s ? s[0]!.toUpperCase() + s.slice(1) : s))
    .join(' ');
}

function makeShortName(name: string, id: string): string {
  const clean = (name || id).replace(/^Claude\s+/i, '').trim();
  return clean.length > 18 ? `${clean.slice(0, 17)}…` : clean;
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
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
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
    baseUrl: 'https://api.deepseek.com',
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
      { id: 'moonshotai/kimi-k2', name: 'Kimi K2', shortName: 'Kimi K2', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false }
    ]
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    envVar: 'XAI_API_KEY',
    models: [
      { id: 'grok-4', name: 'Grok 4', shortName: 'Grok 4', contextWindow: 256_000, reasoning: true, thinkingLevels: ['off', 'low', 'medium', 'high'], vision: true }
    ]
  },
  {
    id: 'mistral',
    name: 'Mistral',
    api: 'mistral-conversations',
    baseUrl: 'https://api.mistral.ai',
    envVar: 'MISTRAL_API_KEY',
    models: [
      { id: 'devstral-medium', name: 'Devstral Medium', shortName: 'Devstral', contextWindow: 128_000, reasoning: false, thinkingLevels: ['off'], vision: false }
    ]
  }
];

interface LoadedPiAiModule {
  getProviders: () => string[];
  getModels: (provider: string) => Array<{
    id: string;
    name?: string;
    api?: string;
    baseUrl?: string;
    headers?: Record<string, string>;
    reasoning?: boolean;
    input?: string[];
    contextWindow?: number;
  }>;
  getEnvApiKey?: (provider: string) => string | undefined;
}

let cachedCatalog: { defs: BuiltinProviderDef[]; getEnvApiKey?: (p: string) => string | undefined } | null = null;

function resolvePiAiEntryPath(): string | null {
  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    const raw = execFileSync(whichCmd, ['pi'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    if (!raw) return null;
    const real = fs.realpathSync(raw);
    const pkgRoot = path.resolve(path.dirname(real), '..');
    const candidates = [
      path.join(pkgRoot, 'node_modules/@mariozechner/pi-ai/dist/index.js'),
      path.join(pkgRoot, 'node_modules/@earendil-works/pi-ai/dist/index.js'),
      path.join(pkgRoot, '../pi-ai/dist/index.js')
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } catch {
    // pi CLI not installed on this host; fallback catalog will be used
  }
  return null;
}

export async function preloadPiBuiltinCatalog(): Promise<void> {
  if (cachedCatalog) return;
  const entry = resolvePiAiEntryPath();
  if (!entry) return;
  try {
    const mod = (await import(pathToFileURL(entry).href)) as Partial<LoadedPiAiModule>;
    if (typeof mod.getProviders !== 'function' || typeof mod.getModels !== 'function') return;
    const providerIds = mod.getProviders();
    const defs: BuiltinProviderDef[] = [];
    for (const id of providerIds) {
      const rawModels = mod.getModels(id) || [];
      const first = rawModels[0];
      const builtinHeaderMap: Record<string, string> = {};
      for (const m of rawModels) {
        if (m.headers) {
          for (const [k, v] of Object.entries(m.headers)) {
            if (!(k in builtinHeaderMap)) builtinHeaderMap[k] = v;
          }
        }
      }
      const builtinHeaders = recordToHeaders(builtinHeaderMap);
      defs.push({
        id,
        name: formatProviderName(id),
        api: first?.api || 'openai-completions',
        baseUrl: first?.baseUrl || '',
        ...(builtinHeaders.length > 0 ? { builtinHeaders } : {}),
        models: rawModels.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          shortName: makeShortName(m.name || m.id, m.id),
          contextWindow: m.contextWindow ?? 128_000,
          reasoning: Boolean(m.reasoning),
          thinkingLevels: m.reasoning ? ['off', 'low', 'medium', 'high'] : ['off'],
          vision: Boolean(m.input?.includes('image'))
        }))
      });
    }
    if (defs.length > 0) {
      cachedCatalog = { defs, getEnvApiKey: mod.getEnvApiKey };
    }
  } catch {
    // keep static fallback
  }
}

function getActiveBuiltinProviders(): BuiltinProviderDef[] {
  return cachedCatalog?.defs ?? BUILTIN_PI_PROVIDERS;
}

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
      process.env.PI_CODING_AGENT_DIR ||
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
    const builtins = getActiveBuiltinProviders();

    for (const def of builtins) {
      const override = customProvMap[def.id];
      const authEntry = auth[def.id];
      let authType: PiProviderEntry['authType'] = 'none';
      let authLabel = '未配置';

      const detectedEnvKey =
        cachedCatalog?.getEnvApiKey?.(def.id) || (def.envVar ? process.env[def.envVar] : undefined);

      if (authEntry?.type === 'oauth' || authEntry?.access) {
        authType = 'oauth';
        authLabel = 'OAuth 已登录';
      } else if (authEntry?.key) {
        authType = 'apikey';
        authLabel = `API Key · ${maskKey(authEntry.key)}`;
      } else if (override?.apiKey) {
        authType = 'apikey';
        authLabel = `API Key · ${maskKey(override.apiKey)}`;
      } else if (detectedEnvKey) {
        authType = 'env';
        authLabel = def.envVar ? `环境变量 · ${def.envVar}` : '环境变量已配置';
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
            shortName: makeShortName(cm.name || cm.id, cm.id),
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
        ...(def.builtinHeaders?.length ? { builtinHeaders: def.builtinHeaders } : {}),
        models: mergedModels
      });
    }

    const builtinIds = new Set(builtins.map((p) => p.id));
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

    const builtins = getActiveBuiltinProviders();
    const builtinDef = builtins.find((p) => p.id === params.id);
    const headerRec = headersToRecord(params.headers);
    const baseUrlChanged = Boolean(builtinDef && params.baseUrl.trim() && params.baseUrl.trim() !== builtinDef.baseUrl);
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const existingOverride = modelsFile.providers?.[params.id];
    const hadCustomHeaders = Boolean(existingOverride?.headers && Object.keys(existingOverride.headers).length > 0);
    const shouldWriteModelsJson = params.custom || Boolean(headerRec) || baseUrlChanged || hadCustomHeaders;

    if (shouldWriteModelsJson) {
      modelsFile.providers = modelsFile.providers ?? {};
      const prev = existingOverride ?? {};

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
  }

  deleteCustomProvider(providerId: string): void {
    const isBuiltin = getActiveBuiltinProviders().some((p) => p.id === providerId);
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
