import type { ProviderTestResult } from '@pi-go/protocol';
import type { ProviderRoute } from './provider-routing.js';

type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

interface Request {
  url: string;
  init: RequestInit;
}

function authHeaders(route: ProviderRoute): Record<string, string> {
  const { api, key, oauth } = route;
  const headers = { ...route.headers };
  if (api === 'anthropic-messages') {
    headers['anthropic-version'] ??= '2023-06-01';
    if (key && !headers.authorization && !headers['x-api-key']) {
      if (oauth) headers.authorization = 'Bearer ' + key;
      else headers['x-api-key'] = key;
    }
  } else if (api === 'google-generative-ai') {
    if (key && !headers.authorization) headers['x-goog-api-key'] ??= key;
  } else if (key) {
    headers.authorization ??= 'Bearer ' + key;
  }
  return headers;
}

function anthropicUrl(base: string): string {
  return base.endsWith('/v1') ? base : base + '/v1';
}

function providerRequest(route: ProviderRoute): Request {
  const { api, baseUrl, providerId } = route;
  const url = providerId === 'openrouter' ? baseUrl + '/auth/key'
    : (api === 'anthropic-messages' ? anthropicUrl(baseUrl) : baseUrl) + '/models';
  return { url, init: { method: 'GET', headers: authHeaders(route) } };
}

interface TitleInput {
  instruction: string;
  prompt: string;
}

/** Model probes and title generation use the same endpoint, authentication,
 * request envelope and response decoder. Provider-only checks use GET. */
function modelRequest(route: ProviderRoute, model: string, title?: TitleInput): Request {
  const { api, baseUrl } = route;
  const headers = { 'content-type': 'application/json', ...authHeaders(route) };
  const prompt = title?.prompt ?? 'hi';
  const user = { role: 'user', content: prompt };
  const post = (url: string, body: JsonObject): Request => ({
    url, init: { method: 'POST', headers, body: JSON.stringify(body) }
  });

  if (api === 'anthropic-messages') {
    return post(anthropicUrl(baseUrl) + '/messages', {
      model, max_tokens: title ? 64 : 1, messages: [user],
      ...(title && { system: title.instruction, temperature: 0.2 })
    });
  }
  if (api === 'google-generative-ai') {
    return post(baseUrl + '/models/' + encodeURIComponent(model) + ':generateContent', {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: title ? { maxOutputTokens: 64, temperature: 0.2 } : { maxOutputTokens: 1 },
      ...(title && { systemInstruction: { parts: [{ text: title.instruction }] } })
    });
  }
  if (api === 'openai-responses') {
    return post(baseUrl + '/responses', {
      model, input: prompt, max_output_tokens: title ? 64 : 16, ...(title && { instructions: title.instruction })
    });
  }
  return post(baseUrl + '/chat/completions', {
    model, max_tokens: title ? 64 : 1,
    messages: title ? [{ role: 'system', content: title.instruction }, user] : [user],
    ...(title && { temperature: 0.2 })
  });
}

function firstText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!object(item) || item.thought === true || item.type === 'thinking') continue;
      if (typeof item.text === 'string') return item.text;
    }
  }
  return '';
}

// null means a bad envelope. A valid 1-token response can have no visible
// text (for example, a reasoning token followed by the length limit).
function decodeModel(api: string, data: JsonObject): string | null {
  if (data.error || data.type === 'error' || data.status === 'failed' || data.status === 'cancelled') return null;
  if (api === 'anthropic-messages') {
    return Array.isArray(data.content) && (data.type === 'message' || data.content.some(object))
      ? firstText(data.content) : null;
  }
  if (api === 'google-generative-ai') {
    const item = Array.isArray(data.candidates) && data.candidates[0];
    if (!object(item) || (item.finishReason && !['STOP', 'MAX_TOKENS'].includes(String(item.finishReason)))) return null;
    if (object(item.content) && Array.isArray(item.content.parts)) return firstText(item.content.parts);
    return item.finishReason === 'MAX_TOKENS' ? '' : null;
  }
  if (api === 'openai-responses') {
    if (typeof data.output_text === 'string') return data.output_text;
    if (!Array.isArray(data.output)) return null;
    const limited = object(data.incomplete_details) && data.incomplete_details.reason === 'max_output_tokens';
    if (!data.output.some(object) && !limited) return null;
    return firstText(data.output.flatMap(item => object(item) && Array.isArray(item.content) ? item.content : []));
  }
  const choice = Array.isArray(data.choices) && data.choices[0];
  if (!object(choice) || choice.error || choice.finish_reason === 'error' || choice.finish_reason === 'content_filter') return null;
  if (object(choice.message)) return firstText(choice.message.content);
  return typeof choice.text === 'string' ? choice.text : null;
}

function redact(message: string, route: ProviderRoute): string {
  let safe = message;
  const values = [route.key, ...Object.values(route.headers)];
  for (const value of values) {
    if (value) safe = safe.replaceAll(value, '[已隐藏]');
    const token = /^Bearer\s+(.+)$/i.exec(value)?.[1];
    if (token) safe = safe.replaceAll(token, '[已隐藏]');
  }
  return safe.replace(/\s+/g, ' ').trim().slice(0, 220);
}

function diagnostic(data: JsonObject | null, route: ProviderRoute): string {
  const detail = object(data?.error) ? data.error.message : data?.error;
  const message = [detail, data?.message, data?.detail].find(v => typeof v === 'string' && v.trim());
  return typeof message === 'string' ? redact(message, route) : '';
}

function publicEndpoint(url: string): string {
  const endpoint = new URL(url);
  return endpoint.origin + endpoint.pathname;
}

export async function probeProvider(route: ProviderRoute, modelId: string | undefined, start: number): Promise<ProviderTestResult> {
  try {
    const { url, init } = modelId ? modelRequest(route, modelId) : providerRequest(route);
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const raw: unknown = await response.json().catch(() => null);
    const data = object(raw) ? raw : null;
    const result = { latencyMs: Date.now() - start, statusCode: response.status, endpoint: publicEndpoint(url) };
    if (response.ok && data && !data.error) {
      if (modelId) {
        if (decodeModel(route.api, data) !== null) return { ...result, ok: true, message: '模型可用' };
      } else if (route.providerId === 'openrouter' && object(data.data)) {
        return { ...result, ok: true, message: '密钥验证通过' };
      } else {
        const list = Array.isArray(data.data) ? data.data : data.models;
        if (Array.isArray(list)) {
          return { ...result, ok: true, modelCount: list.length, message: `连接正常 · 发现 ${list.length} 个模型` };
        }
      }
    }
    // Never reflect a login page or other raw gateway body back to the UI.
    const reason = diagnostic(data, route) || (response.ok ? '未收到预期的 API 响应，请检查接口类型和 Base URL' : '请求失败');
    return { ...result, ok: false, message: `HTTP ${response.status}：${reason}` };
  } catch (error) {
    const message = error instanceof Error ? redact(error.message, route) : '请求失败';
    return { ok: false, latencyMs: Date.now() - start, message: '连接失败：' + message };
  }
}

export async function requestTitle(route: ProviderRoute, modelId: string, title: TitleInput): Promise<string | null> {
  const { url, init } = modelRequest(route, modelId, title);
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const data: unknown = await response.json();
  return object(data) ? decodeModel(route.api, data) : null;
}
