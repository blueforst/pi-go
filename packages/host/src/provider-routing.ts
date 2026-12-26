import type { ClientRpcRequest, ProviderHeaderEntry, ThinkingLevelMap } from '@pi-go/protocol';

export interface PiAuthFile {
  [providerId: string]: {
    type?: 'api_key' | 'oauth';
    key?: string;
    access?: string;
  };
}

export interface PiModelsFile {
  providers?: Record<
    string,
    {
      name?: string;
      api?: string;
      baseUrl?: string;
      apiKey?: string;
      oauth?: string;
      authHeader?: boolean;
      headers?: Record<string, string>;
      models?: Array<{
        id: string;
        type?: string;
        api?: string;
        baseUrl?: string;
        headers?: Record<string, string>;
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
          headers?: Record<string, string>;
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

function headersToRecord(entries: ProviderHeaderEntry[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const h of entries) {
    const k = h.key.trim();
    if (k) out[k] = h.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export type ProviderProbe = Extract<ClientRpcRequest, { method: 'providers.test' }>['params'];
export type ProviderUpdate = Extract<ClientRpcRequest, { method: 'providers.upsert' }>['params']['provider'];
type Override = NonNullable<PiModelsFile['providers']>[string];
type ModelRoute = Pick<Override, 'baseUrl' | 'api' | 'headers'>;

interface BuiltinRoute {
  api: string;
  baseUrl: string;
  models: { id: string }[];
  builtinHeaders?: ProviderHeaderEntry[];
}

export function isChatModel(model: { type?: string }): boolean {
  return !model.type || model.type === 'chat';
}

function gateway(value: string, builtin?: BuiltinRoute): string | undefined {
  const url = value.trim().replace(/\/+$/, '');
  return url && url !== builtin?.baseUrl.replace(/\/+$/, '') ? url : undefined;
}

/** Pi applies a provider URL to *every* model. Never write the first model's
 * default URL when editing an unrelated header or key on a mixed provider. */
export function mergeProviderConfig(
  params: ProviderUpdate, previous: Override | undefined, builtin: BuiltinRoute | undefined
): Override | undefined {
  const next = { ...previous };
  const headers = headersToRecord(params.headers);
  if (headers) next.headers = headers;
  else delete next.headers;

  if (!builtin) {
    return { ...next, name: params.name, api: params.api, baseUrl: params.baseUrl.trim() };
  }
  const url = gateway(params.baseUrl, builtin);
  if (url) next.baseUrl = url;
  else if (next.oauth) next.baseUrl = builtin.baseUrl;
  else delete next.baseUrl;

  return hasProviderSettings(next) ? next : undefined;
}

// Keep hand-written provider fields. An override with only name/api or
// empty collections would make Pi reject the entire models.json file.
export function hasProviderSettings(next: Override): boolean {
  return Object.entries(next).some(([key, value]) => {
    if (key === 'name' || key === 'api') return false;
    if (key === 'models') return Boolean(next.models?.length);
    if (key.endsWith('Overrides')) return value && Object.keys(value).length > 0;
    return true;
  });
}

interface RouteInputs {
  builtin?: BuiltinRoute;
  entries?: ReadonlyMap<string, ModelRoute>;
  override?: Override;
  auth?: PiAuthFile[string];
  envKey?: string;
}

function resolveVariable(value: string): string {
  const name = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value.trim())?.[1];
  if (!name) return value;
  const resolved = process.env[name];
  if (!resolved) throw new Error('请求所需的环境变量未设置：' + name);
  return resolved;
}

export interface ProviderRoute {
  providerId: string;
  api: string;
  baseUrl: string;
  key: string;
  oauth: boolean;
  headers: Record<string, string>;
}

/** Follow Pi's custom model fallback order: same ID, matching API, OpenAI
 * completions, then the first model. Model-level URLs override the gateway. */
export function resolveProviderRoute(params: ProviderProbe, inputs: RouteInputs): ProviderRoute {
  const { builtin, entries, override, auth, envKey } = inputs;
  const { modelId, providerId } = params;
  const definition = modelId ? override?.models?.slice().reverse().find(m => m.id === modelId && isChatModel(m)) : undefined;
  const entry = (id: string) => entries?.get(providerId + '/' + id);
  const exact = modelId ? entry(modelId) : undefined;
  const findByApi = (api: string) => {
    const selected = builtin?.models.find(m => entry(m.id)?.api === api);
    return selected && entry(selected.id);
  };
  const preferredApi = definition?.api || override?.api;
  const defaults = exact ?? (definition && ((preferredApi && findByApi(preferredApi)) || findByApi('openai-completions')));
  const api = params.api?.trim() || (definition && preferredApi) || defaults?.api || override?.api || builtin?.api || 'openai-completions';
  // An explicitly cleared URL means test the unsaved reset, not the old gateway.
  const edited = params.baseUrl !== undefined ? gateway(params.baseUrl, builtin) : override?.baseUrl;
  const url = definition?.baseUrl || edited || defaults?.baseUrl || builtin?.baseUrl;
  if (!url) throw new Error('未配置 Base URL，无法发起连接测试');
  const baseUrl = url.trim().replace(/\/+$/, '');
  const inputKey = params.apiKey?.trim();
  const oauth = !inputKey && Boolean(auth?.type === 'oauth' || auth?.access);
  const key = resolveVariable(inputKey || auth?.access || auth?.key || override?.apiKey || envKey || '');

  // Use only the selected model's built-ins. The catalog also carries the
  // union for display, which can include headers meant for another endpoint.
  const headers: Record<string, string> = {};
  function add(name: string, value: string) {
    const normalized = name.trim().toLowerCase();
    if (normalized) headers[normalized] = resolveVariable(value);
  }
  function merge(values?: Record<string, string>) {
    if (values) for (const [name, value] of Object.entries(values)) add(name, value);
  }
  if (entries && builtin?.models.length) merge((defaults ?? entry(builtin.models[0]!.id))?.headers);
  else for (const h of builtin?.builtinHeaders ?? []) add(h.key, h.value);
  if (params.headers) for (const h of params.headers) add(h.key, h.value);
  else merge(override?.headers);
  merge(definition?.headers);
  if (modelId) merge(override?.modelOverrides?.[modelId]?.headers);

  const local = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::|\/|$)/i.test(baseUrl);
  if (!key && !local && !headers.authorization && !headers['x-api-key'] && !headers['x-goog-api-key']) {
    throw new Error('尚未配置 API Key / OAuth 或对应环境变量');
  }
  return { providerId, api, baseUrl, key, oauth, headers };
}
