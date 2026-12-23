import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_PI_RUNTIME_PROFILE,
  DEFAULT_REASONING_THINKING_LEVELS,
  getSupportedThinkingLevels,
  normalizePiRuntimeProfile,
  normalizeThinkingLevels,
  PI_BUILTIN_EXTENSION_NAMES,
  PI_BUILTIN_TOOL_NAMES,
  PI_DEFAULT_ENABLED_TOOLS,
  type PiBuiltinToolName,
  type PiModelEntry,
  type PiProviderEntry,
  type PiRuntimeProfile,
  type ProviderHeaderEntry,
  type ProviderTestResult,
  type ThinkingLevelMap
} from '@pi-go/protocol';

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
        maxTokens?: number;
        reasoning?: boolean;
        thinkingLevelMap?: ThinkingLevelMap;
        input?: string[];
      }>;
      modelOverrides?: Record<
        string,
        {
          name?: string;
          contextWindow?: number;
          maxTokens?: number;
          reasoning?: boolean;
          thinkingLevelMap?: ThinkingLevelMap;
          input?: string[];
        }
      >;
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
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', shortName: 'Gemini Pro', contextWindow: 1_000_000, reasoning: true, thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'], vision: true },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', shortName: 'Gemini Flash', contextWindow: 1_000_000, reasoning: true, thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'], vision: true }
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
      { id: 'grok-4', name: 'Grok 4', shortName: 'Grok 4', contextWindow: 256_000, reasoning: true, thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'], vision: true }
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
  getModels: (provider: string) => RawPiAiModel[];
  getEnvApiKey?: (provider: string) => string | undefined;
}

interface BuiltinModelMeta {
  api?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  defaultThinkingLevels?: string[];
}

export interface LoadedBuiltinCatalog {
  defs: BuiltinProviderDef[];
  getEnvApiKey?: (p: string) => string | undefined;
  modelMeta: Map<string, BuiltinModelMeta>;
}

let cachedCatalog: LoadedBuiltinCatalog | null = null;

export interface RawPiAiModel {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  type?: string;
}

function findPiAiDistFromBin(binPath: string): string | null {
  try {
    if (!fs.existsSync(binPath)) return null;
    const real = fs.realpathSync(binPath);

    // Walk upward from the resolved `pi` binary (supports dist/cli.js AND dist/bundle/cli.js)
    const roots: string[] = [];
    let cur = path.dirname(real);
    for (let depth = 0; depth < 6; depth++) {
      roots.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    for (const root of roots) {
      const candidates = [
        path.join(root, 'node_modules/@earendil-works/pi-ai/dist'),
        path.join(root, 'node_modules/@mariozechner/pi-ai/dist'),
        path.join(root, '../pi-ai/dist')
      ];
      for (const dir of candidates) {
        if (
          fs.existsSync(path.join(dir, 'models.generated.js')) ||
          fs.existsSync(path.join(dir, 'index.js'))
        ) {
          return dir;
        }
      }
    }
  } catch {
    // ignore unresolved path
  }
  return null;
}

function resolvePiAiDistDir(piExecutablePath?: string): string | null {
  const candidates: string[] = [];
  if (piExecutablePath?.trim()) candidates.push(piExecutablePath.trim());
  if (process.env.PI_BIN?.trim()) candidates.push(process.env.PI_BIN.trim());

  for (const bin of candidates) {
    const found = findPiAiDistFromBin(bin);
    if (found) return found;
  }

  try {
    const whichCmd = process.platform === 'win32' ? 'where' : 'which';
    const raw = execFileSync(whichCmd, ['pi'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    if (raw) {
      const found = findPiAiDistFromBin(raw);
      if (found) return found;
    }
  } catch {
    // pi CLI not installed on this host; fallback catalog will be used
  }
  return null;
}

export function buildBuiltinCatalog(
  providerEntries: Array<[string, RawPiAiModel[]]>,
  getEnvApiKey?: (provider: string) => string | undefined
): LoadedBuiltinCatalog {
  const defs: BuiltinProviderDef[] = [];
  const modelMeta = new Map<string, BuiltinModelMeta>();
  for (const [id, rawModels] of providerEntries) {
    const chatModels = rawModels.filter((m) => !m.type || m.type === 'chat');
    if (chatModels.length === 0) continue;
    const first = chatModels[0];
    const builtinHeaderMap: Record<string, string> = {};
    for (const m of chatModels) {
      const computedLevels = getSupportedThinkingLevels({
        reasoning: Boolean(m.reasoning),
        thinkingLevelMap: m.thinkingLevelMap
      });
      modelMeta.set(`${id}/${m.id}`, {
        api: m.api,
        baseUrl: m.baseUrl,
        headers: m.headers,
        reasoning: Boolean(m.reasoning),
        ...(m.thinkingLevelMap ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
        defaultThinkingLevels: computedLevels
      });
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
      models: chatModels.map((m) => {
        const computedLevels =
          modelMeta.get(`${id}/${m.id}`)?.defaultThinkingLevels ??
          getSupportedThinkingLevels({
            reasoning: Boolean(m.reasoning),
            thinkingLevelMap: m.thinkingLevelMap
          });
        return {
          id: m.id,
          name: m.name || m.id,
          shortName: makeShortName(m.name || m.id, m.id),
          contextWindow: m.contextWindow ?? 128_000,
          ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
          reasoning: Boolean(m.reasoning),
          thinkingLevels: computedLevels,
          defaultThinkingLevels: computedLevels,
          vision: Boolean(m.input?.includes('image'))
        };
      })
    });
  }
  return { defs, getEnvApiKey, modelMeta };
}

/** Test helper to inject or reset the preloaded built-in Pi model catalog. */
export function setBuiltinCatalogForTests(catalog: LoadedBuiltinCatalog | null): void {
  cachedCatalog = catalog;
}

export async function preloadPiBuiltinCatalog(opts?: {
  force?: boolean;
  piExecutablePath?: string;
}): Promise<void> {
  if (cachedCatalog && !opts?.force) return;
  const distDir = resolvePiAiDistDir(opts?.piExecutablePath);
  if (!distDir) return;

  // Cache-busting query string on forced reload (e.g. right after `host.updatePi`)
  const cacheBust = opts?.force ? `?t=${Date.now()}` : '';

  // 1. Pi 1.x (@earendil-works/pi-ai): models.generated.js (MODELS) + env-api-keys.js (getEnvApiKey)
  const generatedPath = path.join(distDir, 'models.generated.js');
  if (fs.existsSync(generatedPath)) {
    try {
      const genMod = (await import(`${pathToFileURL(generatedPath).href}${cacheBust}`)) as {
        MODELS?: Record<string, Record<string, RawPiAiModel>>;
      };
      let getEnvApiKey: ((p: string) => string | undefined) | undefined;
      const envKeysPath = path.join(distDir, 'env-api-keys.js');
      if (fs.existsSync(envKeysPath)) {
        try {
          const envMod = (await import(`${pathToFileURL(envKeysPath).href}${cacheBust}`)) as {
            getEnvApiKey?: (p: string) => string | undefined;
          };
          getEnvApiKey = envMod.getEnvApiKey;
        } catch {
          // optional
        }
      }
      if (genMod.MODELS && typeof genMod.MODELS === 'object') {
        const entries: Array<[string, RawPiAiModel[]]> = Object.entries(genMod.MODELS).map(([provId, modelMap]) => [
          provId,
          modelMap && typeof modelMap === 'object' ? Object.values(modelMap) : []
        ]);
        const built = buildBuiltinCatalog(entries, getEnvApiKey);
        if (built.defs.length > 0) {
          cachedCatalog = built;
          return;
        }
      }
    } catch {
      // fall through to legacy index.js loader
    }
  }

  // 2. Legacy Pi 0.x (@mariozechner/pi-ai): index.js (getProviders / getModels / getEnvApiKey)
  const indexPath = path.join(distDir, 'index.js');
  if (!fs.existsSync(indexPath)) return;
  try {
    const mod = (await import(`${pathToFileURL(indexPath).href}${cacheBust}`)) as Partial<LoadedPiAiModule>;
    if (typeof mod.getProviders !== 'function' || typeof mod.getModels !== 'function') return;
    const entries: Array<[string, RawPiAiModel[]]> = mod.getProviders().map((id) => [id, mod.getModels!(id) || []]);
    const built = buildBuiltinCatalog(entries, mod.getEnvApiKey);
    if (built.defs.length > 0) {
      cachedCatalog = built;
    }
  } catch {
    // keep static fallback
  }
}

function getActiveBuiltinProviders(): BuiltinProviderDef[] {
  return cachedCatalog?.defs ?? BUILTIN_PI_PROVIDERS;
}

function levelsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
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

interface PiGoModelMetaFile {
  [modelKey: string]: {
    video?: boolean;
    thinkingLevels?: string[];
  };
}

export class PiConfigManager {
  readonly agentDir: string;
  readonly authPath: string;
  readonly modelsPath: string;
  readonly settingsPath: string;
  readonly metaPath: string;

  constructor(agentDir?: string) {
    this.agentDir =
      agentDir ||
      process.env.PI_CODING_AGENT_DIR ||
      process.env.PI_AGENT_DIR ||
      path.join(os.homedir(), '.pi', 'agent');
    this.authPath = path.join(this.agentDir, 'auth.json');
    this.modelsPath = path.join(this.agentDir, 'models.json');
    this.settingsPath = path.join(this.agentDir, 'settings.json');
    this.metaPath = path.join(this.agentDir, 'pi-go-model-meta.json');
  }

  private resolveBuiltinDefaultLevels(
    providerId: string,
    builtinModel: PiModelEntry,
    override?: { reasoning?: boolean; thinkingLevelMap?: ThinkingLevelMap }
  ): string[] {
    const nextReasoning =
      override?.reasoning !== undefined ? Boolean(override.reasoning) : Boolean(builtinModel.reasoning);
    if (!nextReasoning) return ['off'];

    const builtinMeta = cachedCatalog?.modelMeta.get(`${providerId}/${builtinModel.id}`);
    if (override?.thinkingLevelMap) {
      return getSupportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: {
          ...(builtinMeta?.thinkingLevelMap ?? {}),
          ...override.thinkingLevelMap
        }
      });
    }
    if (builtinModel.reasoning) {
      const nativeLevels = builtinMeta?.defaultThinkingLevels ?? builtinModel.defaultThinkingLevels ?? builtinModel.thinkingLevels;
      if (nativeLevels && nativeLevels.length > 0) {
        return [...nativeLevels];
      }
    }
    return [...DEFAULT_REASONING_THINKING_LEVELS];
  }

  listProviders(): {
    providers: PiProviderEntry[];
    enabledModels: string[];
    defaultModel?: string;
    defaultThinkingLevel?: string;
  } {
    const auth = readJsonSafe<PiAuthFile>(this.authPath, {});
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const settings = readJsonSafe<PiSettingsFile>(this.settingsPath, {});
    const metaFile = readJsonSafe<PiGoModelMetaFile>(this.metaPath, {});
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

      const mergedModels: PiModelEntry[] = def.models.map((m) => {
        const mo = override?.modelOverrides?.[m.id];
        const meta = metaFile[`${def.id}/${m.id}`];
        const nextName = mo?.name || m.name;
        const nextReasoning = mo?.reasoning !== undefined ? Boolean(mo.reasoning) : Boolean(m.reasoning);
        const nextVision = mo?.input !== undefined ? Boolean(mo.input.includes('image')) : Boolean(m.vision);
        const nextVideo = meta?.video !== undefined ? Boolean(meta.video) : Boolean(m.video);
        const defaultLevels = this.resolveBuiltinDefaultLevels(def.id, m, mo);
        const customLevels =
          meta?.thinkingLevels && meta.thinkingLevels.length > 0
            ? normalizeThinkingLevels(meta.thinkingLevels)
            : [];
        const hasCustomLevels = customLevels.length > 0 && !levelsEqual(customLevels, defaultLevels);
        const nextLevels = customLevels.length > 0 ? customLevels : defaultLevels;
        return {
          ...m,
          name: nextName,
          shortName: makeShortName(nextName, m.id),
          contextWindow: mo?.contextWindow ?? m.contextWindow,
          ...(mo?.maxTokens !== undefined ? { maxTokens: mo.maxTokens } : m.maxTokens ? { maxTokens: m.maxTokens } : {}),
          reasoning: nextReasoning,
          thinkingLevels: nextLevels,
          defaultThinkingLevels: defaultLevels,
          ...(hasCustomLevels ? { thinkingLevelsCustom: true } : {}),
          vision: nextVision,
          ...(nextVideo ? { video: true } : {}),
          pinned: enabledSet.has(`${def.id}/${m.id}`)
        };
      });

      for (const cm of override?.models ?? []) {
        if (!mergedModels.some((x) => x.id === cm.id)) {
          const meta = metaFile[`${def.id}/${cm.id}`];
          const nextReasoning = Boolean(cm.reasoning);
          const defaultLevels = getSupportedThinkingLevels({
            reasoning: nextReasoning,
            thinkingLevelMap: cm.thinkingLevelMap
          });
          const customLevels =
            meta?.thinkingLevels && meta.thinkingLevels.length > 0
              ? normalizeThinkingLevels(meta.thinkingLevels)
              : [];
          const hasCustomLevels = customLevels.length > 0 && !levelsEqual(customLevels, defaultLevels);
          const nextLevels = customLevels.length > 0 ? customLevels : defaultLevels;
          mergedModels.push({
            id: cm.id,
            name: cm.name || cm.id,
            shortName: makeShortName(cm.name || cm.id, cm.id),
            contextWindow: cm.contextWindow ?? 128_000,
            ...(cm.maxTokens ? { maxTokens: cm.maxTokens } : {}),
            reasoning: nextReasoning,
            thinkingLevels: nextLevels,
            defaultThinkingLevels: defaultLevels,
            ...(hasCustomLevels ? { thinkingLevelsCustom: true } : {}),
            vision: Boolean(cm.input?.includes('image')),
            ...(meta?.video ? { video: true } : {}),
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
        models: (entry.models ?? []).map((cm) => {
          const meta = metaFile[`${id}/${cm.id}`];
          const nextReasoning = Boolean(cm.reasoning);
          const defaultLevels = getSupportedThinkingLevels({
            reasoning: nextReasoning,
            thinkingLevelMap: cm.thinkingLevelMap
          });
          const customLevels =
            meta?.thinkingLevels && meta.thinkingLevels.length > 0
              ? normalizeThinkingLevels(meta.thinkingLevels)
              : [];
          const hasCustomLevels = customLevels.length > 0 && !levelsEqual(customLevels, defaultLevels);
          const nextLevels = customLevels.length > 0 ? customLevels : defaultLevels;
          return {
            id: cm.id,
            name: cm.name || cm.id,
            shortName: (cm.name || cm.id).slice(0, 16),
            contextWindow: cm.contextWindow ?? 128_000,
            ...(cm.maxTokens ? { maxTokens: cm.maxTokens } : {}),
            reasoning: nextReasoning,
            thinkingLevels: nextLevels,
            defaultThinkingLevels: defaultLevels,
            ...(hasCustomLevels ? { thinkingLevelsCustom: true } : {}),
            vision: Boolean(cm.input?.includes('image')),
            ...(meta?.video ? { video: true } : {}),
            pinned: enabledSet.has(`${id}/${cm.id}`),
            custom: true
          };
        })
      });
    }

    const defaultThinkingLevel =
      typeof settings.defaultThinkingLevel === 'string' && settings.defaultThinkingLevel.trim()
        ? settings.defaultThinkingLevel.trim()
        : undefined;

    return {
      providers,
      enabledModels: [...enabledSet],
      defaultModel:
        settings.defaultProvider && settings.defaultModel
          ? `${settings.defaultProvider}/${settings.defaultModel}`
          : settings.defaultModel,
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {})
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
      ...(model.maxTokens && model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
      reasoning: Boolean(model.reasoning),
      input: model.vision ? ['text', 'image'] : ['text']
    });
    modelsFile.providers[providerId] = { ...prev, models: list };
    writeJsonSafe(this.modelsPath, modelsFile, 0o600);

    if (model.pinned) {
      const settings = readJsonSafe<PiSettingsFile>(this.settingsPath, {});
      const key = `${providerId}/${model.id}`;
      const existing = Array.isArray(settings.enabledModels) ? settings.enabledModels : [];
      if (!existing.includes(key)) {
        settings.enabledModels = [...existing, key];
        writeJsonSafe(this.settingsPath, settings, 0o644);
      }
    }
  }

  updateModel(
    providerId: string,
    modelId: string,
    patch: {
      name?: string;
      contextWindow?: number;
      maxTokens?: number;
      reasoning?: boolean;
      thinkingLevels?: string[];
      resetThinkingLevels?: boolean;
      vision?: boolean;
      video?: boolean;
    }
  ): void {
    const normalizedLevels =
      patch.thinkingLevels !== undefined ? normalizeThinkingLevels(patch.thinkingLevels) : undefined;
    const effectiveLevels =
      patch.resetThinkingLevels
        ? undefined
        : normalizedLevels !== undefined
          ? normalizedLevels.length > 0
            ? normalizedLevels
            : ['off']
          : undefined;
    const derivedReasoning =
      patch.resetThinkingLevels
        ? undefined
        : patch.reasoning !== undefined
          ? Boolean(patch.reasoning)
          : effectiveLevels !== undefined
            ? effectiveLevels.some((l) => l !== 'off')
            : undefined;

    const hasModelsJsonChange =
      Boolean(patch.name?.trim()) ||
      (patch.contextWindow !== undefined && patch.contextWindow > 0) ||
      patch.maxTokens !== undefined ||
      derivedReasoning !== undefined ||
      Boolean(patch.resetThinkingLevels) ||
      patch.vision !== undefined;

    const builtinDef = getActiveBuiltinProviders().find((p) => p.id === providerId);
    const builtinModel = builtinDef?.models.find((m) => m.id === modelId);

    if (hasModelsJsonChange) {
      const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
      modelsFile.providers = modelsFile.providers ?? {};
      const prev = modelsFile.providers[providerId] ?? {};
      const customList = prev.models ?? [];
      const customIdx = customList.findIndex((m) => m.id === modelId);

      if (customIdx >= 0) {
        const existing = customList[customIdx]!;
        const next = {
          ...existing,
          ...(patch.name?.trim() ? { name: patch.name.trim() } : {}),
          ...(patch.contextWindow && patch.contextWindow > 0 ? { contextWindow: Math.round(patch.contextWindow) } : {}),
          ...(patch.maxTokens !== undefined
            ? patch.maxTokens > 0
              ? { maxTokens: Math.round(patch.maxTokens) }
              : { maxTokens: undefined }
            : {}),
          ...(derivedReasoning !== undefined ? { reasoning: derivedReasoning } : {}),
          ...(patch.vision !== undefined ? { input: patch.vision ? ['text', 'image'] : ['text'] } : {})
        };
        if (next.maxTokens === undefined) delete next.maxTokens;
        customList[customIdx] = next;
        modelsFile.providers[providerId] = { ...prev, models: customList };
      } else {
        const overrides = { ...(prev.modelOverrides ?? {}) };
        const existingMo = overrides[modelId] ?? {};
        const nextMo = {
          ...existingMo,
          ...(patch.name?.trim() ? { name: patch.name.trim() } : {}),
          ...(patch.contextWindow && patch.contextWindow > 0 ? { contextWindow: Math.round(patch.contextWindow) } : {}),
          ...(patch.maxTokens !== undefined
            ? patch.maxTokens > 0
              ? { maxTokens: Math.round(patch.maxTokens) }
              : { maxTokens: undefined }
            : {}),
          ...(derivedReasoning !== undefined ? { reasoning: derivedReasoning } : {}),
          ...(patch.vision !== undefined ? { input: patch.vision ? ['text', 'image'] : ['text'] } : {})
        };
        if (patch.resetThinkingLevels) {
          delete nextMo.reasoning;
        }
        if (nextMo.maxTokens === undefined) delete nextMo.maxTokens;
        if (Object.keys(nextMo).length === 0) {
          delete overrides[modelId];
        } else {
          overrides[modelId] = nextMo;
        }
        if (Object.keys(overrides).length === 0) {
          const restPrev = { ...prev };
          delete restPrev.modelOverrides;
          modelsFile.providers[providerId] = restPrev;
        } else {
          modelsFile.providers[providerId] = { ...prev, modelOverrides: overrides };
        }
      }
      writeJsonSafe(this.modelsPath, modelsFile, 0o600);
    }

    if (patch.video !== undefined || effectiveLevels !== undefined || patch.resetThinkingLevels) {
      const metaFile = readJsonSafe<PiGoModelMetaFile>(this.metaPath, {});
      const metaKey = `${providerId}/${modelId}`;
      const prevMeta = metaFile[metaKey] ?? {};

      // Compute the model's native Pi default thinking levels so matching defaults aren't frozen as custom overrides
      let nativeDefaultLevels: string[] | undefined;
      if (effectiveLevels !== undefined) {
        const latestModels = readJsonSafe<PiModelsFile>(this.modelsPath, {});
        const provEntry = latestModels.providers?.[providerId];
        if (builtinModel) {
          nativeDefaultLevels = this.resolveBuiltinDefaultLevels(
            providerId,
            builtinModel,
            provEntry?.modelOverrides?.[modelId]
          );
        } else {
          const customEntry = provEntry?.models?.find((m) => m.id === modelId);
          if (customEntry) {
            nativeDefaultLevels = getSupportedThinkingLevels({
              reasoning: Boolean(customEntry.reasoning),
              thinkingLevelMap: customEntry.thinkingLevelMap
            });
          }
        }
      }

      const shouldClearLevels =
        Boolean(patch.resetThinkingLevels) ||
        (effectiveLevels !== undefined &&
          nativeDefaultLevels !== undefined &&
          levelsEqual(effectiveLevels, nativeDefaultLevels));

      const nextMeta = {
        ...prevMeta,
        ...(patch.video !== undefined ? { video: Boolean(patch.video) } : {}),
        ...(shouldClearLevels
          ? { thinkingLevels: undefined }
          : effectiveLevels !== undefined
            ? { thinkingLevels: effectiveLevels }
            : {})
      };
      if (!nextMeta.video) delete nextMeta.video;
      if (!nextMeta.thinkingLevels || nextMeta.thinkingLevels.length === 0) delete nextMeta.thinkingLevels;
      if (Object.keys(nextMeta).length === 0) {
        delete metaFile[metaKey];
      } else {
        metaFile[metaKey] = nextMeta;
      }
      writeJsonSafe(this.metaPath, metaFile, 0o600);
    }
  }

  deleteCustomModel(providerId: string, modelId: string): void {
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const prov = modelsFile.providers?.[providerId];
    if (!prov?.models) return;
    prov.models = prov.models.filter((m) => m.id !== modelId);
    writeJsonSafe(this.modelsPath, modelsFile, 0o600);
    const metaFile = readJsonSafe<PiGoModelMetaFile>(this.metaPath, {});
    const metaKey = `${providerId}/${modelId}`;
    if (metaKey in metaFile) {
      delete metaFile[metaKey];
      writeJsonSafe(this.metaPath, metaFile, 0o600);
    }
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

  /**
   * Read the current Pi runtime profile view from `~/.pi/agent/settings.json`
   * without mutating the file. Used as the initial baseline before any Pi-Go
   * global default or per-host override has been explicitly saved.
   */
  readRuntimeProfile(fallback: PiRuntimeProfile = DEFAULT_PI_RUNTIME_PROFILE): PiRuntimeProfile {
    const settings = readJsonSafe<PiSettingsFile>(this.settingsPath, {});
    const draft = normalizePiRuntimeProfile(fallback);

    if (Array.isArray(settings.defaultTools)) {
      const entries = settings.defaultTools.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (entries.length === 0) {
        draft.enabledTools = [];
      } else {
        const plainNames = entries.filter((e) => !e.startsWith('+') && !e.startsWith('-'));
        const active = new Set<string>(plainNames.length > 0 ? plainNames : PI_DEFAULT_ENABLED_TOOLS);
        for (const e of entries) {
          if (e.startsWith('+')) active.add(e.slice(1));
          else if (e.startsWith('-')) active.delete(e.slice(1));
        }
        draft.enabledTools = PI_BUILTIN_TOOL_NAMES.filter((t) => active.has(t));
      }
    }

    if (Array.isArray(settings.extensions)) {
      const extEntries = settings.extensions.filter((x): x is string => typeof x === 'string');
      for (const ext of PI_BUILTIN_EXTENSION_NAMES) {
        let enabled = draft.builtinExtensions[ext];
        for (const entry of extEntries) {
          if (entry === `-builtin:${ext}`) enabled = false;
          else if (entry === `+builtin:${ext}` || entry === `builtin:${ext}`) enabled = true;
        }
        draft.builtinExtensions[ext] = enabled;
      }
    }

    if (typeof settings.enableSkillCommands === 'boolean') {
      draft.enableSkillCommands = settings.enableSkillCommands;
    }

    const compaction =
      settings.compaction && typeof settings.compaction === 'object' && !Array.isArray(settings.compaction)
        ? (settings.compaction as Record<string, unknown>)
        : null;
    if (typeof compaction?.enabled === 'boolean') {
      draft.autoCompaction = compaction.enabled;
    }

    const retry =
      settings.retry && typeof settings.retry === 'object' && !Array.isArray(settings.retry)
        ? (settings.retry as Record<string, unknown>)
        : null;
    if (typeof retry?.enabled === 'boolean') draft.autoRetry = retry.enabled;
    if (typeof retry?.maxRetries === 'number' && Number.isFinite(retry.maxRetries)) {
      draft.maxRetries = Math.max(0, Math.min(10, Math.round(retry.maxRetries)));
    }

    if (
      settings.cacheWarming === 'off' ||
      settings.cacheWarming === 'streaming' ||
      settings.cacheWarming === 'idle'
    ) {
      draft.cacheWarming = settings.cacheWarming;
    }

    if (
      settings.transport === 'auto' ||
      settings.transport === 'sse' ||
      settings.transport === 'websocket' ||
      settings.transport === 'websocket-cached'
    ) {
      draft.transport = settings.transport;
    }

    if (settings.steeringMode === 'one-at-a-time' || settings.steeringMode === 'all') {
      draft.steeringMode = settings.steeringMode;
    }
    if (settings.followUpMode === 'one-at-a-time' || settings.followUpMode === 'all') {
      draft.followUpMode = settings.followUpMode;
    }

    const images =
      settings.images && typeof settings.images === 'object' && !Array.isArray(settings.images)
        ? (settings.images as Record<string, unknown>)
        : null;
    if (typeof images?.blockImages === 'boolean') draft.blockImages = images.blockImages;
    if (typeof images?.autoResize === 'boolean') draft.autoResizeImages = images.autoResize;

    const codemode =
      settings.codemode && typeof settings.codemode === 'object' && !Array.isArray(settings.codemode)
        ? (settings.codemode as Record<string, unknown>)
        : null;
    if (codemode?.mode === 'on' || codemode?.mode === 'only') {
      draft.codemodeMode = codemode.mode;
    }

    if (
      settings.defaultProjectTrust === 'ask' ||
      settings.defaultProjectTrust === 'always' ||
      settings.defaultProjectTrust === 'never'
    ) {
      draft.defaultProjectTrust = settings.defaultProjectTrust;
    }

    return normalizePiRuntimeProfile(draft);
  }

  /**
   * Merge a normalized Pi runtime profile into `~/.pi/agent/settings.json` while
   * preserving all unrelated Pi settings (models, packages, theme, compaction budgets, custom extensions).
   */
  applyRuntimeProfile(profile: PiRuntimeProfile): PiRuntimeProfile {
    const normalized = normalizePiRuntimeProfile(profile);
    const settings = readJsonSafe<PiSettingsFile>(this.settingsPath, {});

    settings.defaultTools = normalized.toolsEnabled ? ([...normalized.enabledTools] as PiBuiltinToolName[]) : [];

    const managedBuiltinExtRe = /^[+-]?builtin:(mcp|codemode|tool-search|llama\.cpp)$/;
    const existingExts = Array.isArray(settings.extensions)
      ? settings.extensions.filter((x): x is string => typeof x === 'string' && !managedBuiltinExtRe.test(x))
      : [];
    const disabledBuiltins = PI_BUILTIN_EXTENSION_NAMES.filter((ext) => !normalized.builtinExtensions[ext]).map(
      (ext) => `-builtin:${ext}`
    );
    const nextExts = [...existingExts, ...disabledBuiltins];
    if (nextExts.length > 0 || Array.isArray(settings.extensions)) {
      settings.extensions = nextExts;
    }

    settings.enableSkillCommands = normalized.enableSkillCommands;

    const existingCompaction =
      settings.compaction && typeof settings.compaction === 'object' && !Array.isArray(settings.compaction)
        ? (settings.compaction as Record<string, unknown>)
        : {};
    settings.compaction = { ...existingCompaction, enabled: normalized.autoCompaction };

    const existingRetry =
      settings.retry && typeof settings.retry === 'object' && !Array.isArray(settings.retry)
        ? (settings.retry as Record<string, unknown>)
        : {};
    settings.retry = {
      ...existingRetry,
      enabled: normalized.autoRetry,
      maxRetries: normalized.maxRetries
    };

    settings.cacheWarming = normalized.cacheWarming;
    settings.transport = normalized.transport;
    settings.steeringMode = normalized.steeringMode;
    settings.followUpMode = normalized.followUpMode;

    const existingImages =
      settings.images && typeof settings.images === 'object' && !Array.isArray(settings.images)
        ? (settings.images as Record<string, unknown>)
        : {};
    settings.images = {
      ...existingImages,
      blockImages: normalized.blockImages,
      autoResize: normalized.autoResizeImages
    };

    const existingCodemode =
      settings.codemode && typeof settings.codemode === 'object' && !Array.isArray(settings.codemode)
        ? (settings.codemode as Record<string, unknown>)
        : {};
    settings.codemode = {
      ...existingCodemode,
      mode: normalized.codemodeMode
    };

    settings.defaultProjectTrust = normalized.defaultProjectTrust;

    writeJsonSafe(this.settingsPath, settings, 0o644);
    return normalized;
  }

  async testProvider(params: {
    providerId: string;
    api?: string;
    baseUrl?: string;
    apiKey?: string;
    headers?: ProviderHeaderEntry[];
    modelId?: string;
  }): Promise<ProviderTestResult> {
    const startedAt = Date.now();
    const auth = readJsonSafe<PiAuthFile>(this.authPath, {});
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const override = modelsFile.providers?.[params.providerId];
    const builtinDef = getActiveBuiltinProviders().find((p) => p.id === params.providerId);
    const modelMeta = params.modelId
      ? cachedCatalog?.modelMeta.get(`${params.providerId}/${params.modelId}`)
      : undefined;

    const expandEnv = (val: string): string => {
      const trimmed = val.trim();
      if (trimmed.startsWith('$') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed.slice(1))) {
        return process.env[trimmed.slice(1)] ?? trimmed;
      }
      return val;
    };

    const authEntry = auth[params.providerId];
    const isOAuth = Boolean(!params.apiKey?.trim() && (authEntry?.type === 'oauth' || authEntry?.access));
    const detectedEnvKey =
      cachedCatalog?.getEnvApiKey?.(params.providerId) ||
      (builtinDef?.envVar ? process.env[builtinDef.envVar] : undefined);
    const rawKey =
      params.apiKey?.trim() ||
      authEntry?.access ||
      authEntry?.key ||
      override?.apiKey ||
      detectedEnvKey ||
      '';
    const resolvedKey = rawKey ? expandEnv(rawKey) : '';

    const api = params.api?.trim() || modelMeta?.api || override?.api || builtinDef?.api || 'openai-completions';
    const rawBaseUrl =
      params.baseUrl?.trim() ||
      override?.baseUrl ||
      modelMeta?.baseUrl ||
      builtinDef?.baseUrl ||
      '';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');

    if (!baseUrl) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: '未配置 Base URL，无法发起连接测试'
      };
    }

    const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(baseUrl);
    if (!resolvedKey && !isLocalEndpoint) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: '尚未配置 API Key / OAuth 或对应环境变量'
      };
    }

    const headers: Record<string, string> = {};
    for (const h of builtinDef?.builtinHeaders ?? []) {
      headers[h.key] = expandEnv(h.value);
    }
    if (modelMeta?.headers) {
      for (const [k, v] of Object.entries(modelMeta.headers)) {
        headers[k] = expandEnv(v);
      }
    }
    const userHeaders = params.headers ?? recordToHeaders(override?.headers);
    for (const h of userHeaders) {
      const k = h.key.trim();
      if (k) headers[k] = expandEnv(h.value);
    }

    const parseErrorText = (bodyText: string, status: number): string => {
      try {
        const j = JSON.parse(bodyText) as {
          error?: { message?: string; type?: string } | string;
          message?: string;
          detail?: string;
        };
        const msg =
          (typeof j.error === 'object' && j.error?.message) ||
          (typeof j.error === 'string' && j.error) ||
          j.message ||
          j.detail;
        if (msg) return String(msg).slice(0, 220);
      } catch {
        // non-JSON body
      }
      const clean = bodyText.replace(/\s+/g, ' ').trim();
      return clean ? clean.slice(0, 180) : `HTTP ${status}`;
    };

    const doFetch = async (url: string, init: RequestInit) => {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      const text = await res.text().catch(() => '');
      return { res, text };
    };

    try {
      // 1. Model-level real availability test (minimal 1-token request to the exact model)
      if (params.modelId) {
        const modelId = params.modelId;
        if (api === 'anthropic-messages') {
          const url = baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
          const reqHeaders: Record<string, string> = {
            'content-type': 'application/json',
            'anthropic-version': '2023-06-01',
            ...headers
          };
          if (resolvedKey) {
            if (isOAuth) reqHeaders.authorization = `Bearer ${resolvedKey}`;
            else reqHeaders['x-api-key'] = resolvedKey;
          }
          const { res, text } = await doFetch(url, {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify({
              model: modelId,
              max_tokens: 1,
              messages: [{ role: 'user', content: 'hi' }]
            })
          });
          const latencyMs = Date.now() - startedAt;
          if (res.ok) {
            return { ok: true, latencyMs, statusCode: res.status, endpoint: url, message: '模型可用' };
          }
          return {
            ok: false,
            latencyMs,
            statusCode: res.status,
            endpoint: url,
            message: `HTTP ${res.status}：${parseErrorText(text, res.status)}`
          };
        }

        if (api === 'google-generative-ai') {
          const url = `${baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`;
          const reqHeaders: Record<string, string> = {
            'content-type': 'application/json',
            ...headers
          };
          if (resolvedKey) reqHeaders['x-goog-api-key'] = resolvedKey;
          const { res, text } = await doFetch(url, {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
              generationConfig: { maxOutputTokens: 1 }
            })
          });
          const latencyMs = Date.now() - startedAt;
          if (res.ok) {
            return { ok: true, latencyMs, statusCode: res.status, endpoint: url, message: '模型可用' };
          }
          return {
            ok: false,
            latencyMs,
            statusCode: res.status,
            endpoint: url,
            message: `HTTP ${res.status}：${parseErrorText(text, res.status)}`
          };
        }

        if (api === 'openai-responses') {
          const url = `${baseUrl}/responses`;
          const reqHeaders: Record<string, string> = {
            'content-type': 'application/json',
            ...headers
          };
          if (resolvedKey && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'authorization')) {
            reqHeaders.authorization = `Bearer ${resolvedKey}`;
          }
          const { res, text } = await doFetch(url, {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify({
              model: modelId,
              input: 'hi',
              max_output_tokens: 16
            })
          });
          const latencyMs = Date.now() - startedAt;
          if (res.ok) {
            return { ok: true, latencyMs, statusCode: res.status, endpoint: url, message: '模型可用' };
          }
          return {
            ok: false,
            latencyMs,
            statusCode: res.status,
            endpoint: url,
            message: `HTTP ${res.status}：${parseErrorText(text, res.status)}`
          };
        }

        // Default: openai-completions & compatible APIs
        const url = `${baseUrl}/chat/completions`;
        const reqHeaders: Record<string, string> = {
          'content-type': 'application/json',
          ...headers
        };
        if (resolvedKey && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'authorization')) {
          reqHeaders.authorization = `Bearer ${resolvedKey}`;
        }
        const { res, text } = await doFetch(url, {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 1
          })
        });
        const latencyMs = Date.now() - startedAt;
        if (res.ok) {
          return { ok: true, latencyMs, statusCode: res.status, endpoint: url, message: '模型可用' };
        }
        return {
          ok: false,
          latencyMs,
          statusCode: res.status,
          endpoint: url,
          message: `HTTP ${res.status}：${parseErrorText(text, res.status)}`
        };
      }

      // 2. Provider-level key & endpoint check (zero-token /models or /auth/key probe)
      let probeUrl = `${baseUrl}/models`;
      const probeHeaders: Record<string, string> = { ...headers };
      if (params.providerId === 'openrouter') {
        probeUrl = `${baseUrl}/auth/key`;
        if (resolvedKey) probeHeaders.authorization = `Bearer ${resolvedKey}`;
      } else if (api === 'anthropic-messages') {
        probeUrl = baseUrl.endsWith('/v1') ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
        probeHeaders['anthropic-version'] = '2023-06-01';
        if (resolvedKey) {
          if (isOAuth) probeHeaders.authorization = `Bearer ${resolvedKey}`;
          else probeHeaders['x-api-key'] = resolvedKey;
        }
      } else if (api === 'google-generative-ai') {
        probeUrl = `${baseUrl}/models`;
        if (resolvedKey) probeHeaders['x-goog-api-key'] = resolvedKey;
      } else {
        if (resolvedKey && !Object.keys(probeHeaders).some((k) => k.toLowerCase() === 'authorization')) {
          probeHeaders.authorization = `Bearer ${resolvedKey}`;
        }
      }

      const { res, text } = await doFetch(probeUrl, { method: 'GET', headers: probeHeaders });
      const latencyMs = Date.now() - startedAt;
      if (res.ok) {
        let modelCount: number | undefined;
        try {
          const j = JSON.parse(text) as { data?: unknown[]; models?: unknown[] };
          if (Array.isArray(j.data)) modelCount = j.data.length;
          else if (Array.isArray(j.models)) modelCount = j.models.length;
        } catch {
          // ignore
        }
        return {
          ok: true,
          latencyMs,
          statusCode: res.status,
          endpoint: probeUrl,
          modelCount,
          message: modelCount !== undefined ? `连接正常 · 发现 ${modelCount} 个模型` : '密钥验证通过'
        };
      }

      return {
        ok: false,
        latencyMs,
        statusCode: res.status,
        endpoint: probeUrl,
        message: `HTTP ${res.status}：${parseErrorText(text, res.status)}`
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: `连接失败：${msg}`
      };
    }
  }

  /**
   * Generates a concise session title from the user's first prompt using the configured
   * `providerId/modelId`. Never throws; returns null on missing credentials or request error.
   */
  async generateSessionTitle(modelKey: string, firstPrompt: string): Promise<string | null> {
    const cleanKey = modelKey.trim();
    const promptText = firstPrompt.trim();
    if (!cleanKey || !cleanKey.includes('/') || !promptText) return null;

    const slash = cleanKey.indexOf('/');
    const providerId = cleanKey.slice(0, slash).trim();
    const modelId = cleanKey.slice(slash + 1).trim();
    if (!providerId || !modelId) return null;

    const auth = readJsonSafe<PiAuthFile>(this.authPath, {});
    const modelsFile = readJsonSafe<PiModelsFile>(this.modelsPath, {});
    const override = modelsFile.providers?.[providerId];
    const builtinDef = getActiveBuiltinProviders().find((p) => p.id === providerId);
    const modelMeta = cachedCatalog?.modelMeta.get(`${providerId}/${modelId}`);

    const expandEnv = (val: string): string => {
      const trimmed = val.trim();
      if (trimmed.startsWith('$') && /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed.slice(1))) {
        return process.env[trimmed.slice(1)] ?? trimmed;
      }
      return val;
    };

    const authEntry = auth[providerId];
    const isOAuth = Boolean(authEntry?.type === 'oauth' || authEntry?.access);
    const detectedEnvKey =
      cachedCatalog?.getEnvApiKey?.(providerId) ||
      (builtinDef?.envVar ? process.env[builtinDef.envVar] : undefined);
    const rawKey = authEntry?.access || authEntry?.key || override?.apiKey || detectedEnvKey || '';
    const resolvedKey = rawKey ? expandEnv(rawKey) : '';

    const api = modelMeta?.api || override?.api || builtinDef?.api || 'openai-completions';
    const rawBaseUrl = override?.baseUrl || modelMeta?.baseUrl || builtinDef?.baseUrl || '';
    const baseUrl = rawBaseUrl.replace(/\/+$/, '');
    if (!baseUrl) return null;

    const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(baseUrl);
    if (!resolvedKey && !isLocalEndpoint) return null;

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    for (const h of builtinDef?.builtinHeaders ?? []) {
      headers[h.key] = expandEnv(h.value);
    }
    if (modelMeta?.headers) {
      for (const [k, v] of Object.entries(modelMeta.headers)) {
        headers[k] = expandEnv(v);
      }
    }
    for (const h of recordToHeaders(override?.headers)) {
      const k = h.key.trim();
      if (k) headers[k] = expandEnv(h.value);
    }

    const systemInstruction =
      '请将用户的首条消息总结为一个极简会话标题（中文不超过14个字，英文不超过6个词），保持与用户消息相同的语言。只输出标题本身，不要加引号、书名号、标点符号、前缀或任何解释。';
    const clippedPrompt = promptText.slice(0, 600);

    const sanitizeTitle = (raw: string): string | null => {
      const cleaned = raw
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (!cleaned) return null;
      const stripped = cleaned
        .replace(/^(?:标题|title)\s*[:：]\s*/i, '')
        .replace(/^["'“”‘’《》【】\[\]`]+|["'“”‘’《》【】\[\]`。！!？?.,;；:：]+$/g, '')
        .trim();
      if (!stripped) return null;
      return stripped.length > 36 ? `${stripped.slice(0, 35)}…` : stripped;
    };

    try {
      if (api === 'anthropic-messages') {
        const url = baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
        const reqHeaders: Record<string, string> = { 'anthropic-version': '2023-06-01', ...headers };
        if (resolvedKey) {
          if (isOAuth) reqHeaders.authorization = `Bearer ${resolvedKey}`;
          else reqHeaders['x-api-key'] = resolvedKey;
        }
        const res = await fetch(url, {
          method: 'POST',
          headers: reqHeaders,
          signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({
            model: modelId,
            max_tokens: 64,
            temperature: 0.2,
            system: systemInstruction,
            messages: [{ role: 'user', content: clippedPrompt }]
          })
        });
        if (!res.ok) return null;
        const json = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
        const txt = (json.content ?? []).find((c) => c.type === 'text' && typeof c.text === 'string')?.text ?? '';
        return sanitizeTitle(txt);
      }

      if (api === 'google-generative-ai') {
        const url = `${baseUrl}/models/${encodeURIComponent(modelId)}:generateContent`;
        const reqHeaders: Record<string, string> = { ...headers };
        if (resolvedKey) reqHeaders['x-goog-api-key'] = resolvedKey;
        const res = await fetch(url, {
          method: 'POST',
          headers: reqHeaders,
          signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemInstruction }] },
            contents: [{ role: 'user', parts: [{ text: clippedPrompt }] }],
            generationConfig: { maxOutputTokens: 64, temperature: 0.2 }
          })
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const txt = json.candidates?.[0]?.content?.parts?.find((p) => typeof p.text === 'string')?.text ?? '';
        return sanitizeTitle(txt);
      }

      if (api === 'openai-responses') {
        const url = `${baseUrl}/responses`;
        const reqHeaders: Record<string, string> = { ...headers };
        if (resolvedKey && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'authorization')) {
          reqHeaders.authorization = `Bearer ${resolvedKey}`;
        }
        const res = await fetch(url, {
          method: 'POST',
          headers: reqHeaders,
          signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({
            model: modelId,
            instructions: systemInstruction,
            input: clippedPrompt,
            max_output_tokens: 64
          })
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
          output_text?: string;
          output?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
        };
        const txt =
          json.output_text ||
          json.output
            ?.flatMap((o) => o.content ?? [])
            .find((c) => typeof c.text === 'string')?.text ||
          '';
        return sanitizeTitle(txt);
      }

      // Default: openai-completions & compatible endpoints
      const url = `${baseUrl}/chat/completions`;
      const reqHeaders: Record<string, string> = { ...headers };
      if (resolvedKey && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'authorization')) {
        reqHeaders.authorization = `Bearer ${resolvedKey}`;
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: reqHeaders,
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          model: modelId,
          max_tokens: 64,
          temperature: 0.2,
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: clippedPrompt }
          ]
        })
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
      };
      const content = json.choices?.[0]?.message?.content;
      const txt =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.find((c) => typeof c.text === 'string')?.text ?? ''
            : '';
      return sanitizeTitle(txt);
    } catch {
      return null;
    }
  }
}
