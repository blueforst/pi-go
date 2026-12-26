import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiConfigManager } from '../pi-config.js';

const baseUrl = 'https://example.invalid/v1';
const apiKey = 'not-a-real-token';
const probe = { providerId: 'proxy', baseUrl, apiKey };
const mock = vi.fn<typeof fetch>();
let dir: string;
let config: PiConfigManager;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pi-go-probes-'));
  config = new PiConfigManager(dir);
  vi.stubGlobal('fetch', mock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  mock.mockReset();
  rmSync(dir, { recursive: true, force: true });
});

describe('provider and model probes', () => {
  it.each(['', '<html>Sign in</html>', '{}', 'null', '{"error":{"message":"blocked"}}'])(
    'does not mistake an HTTP 200 gateway page or an API error for a successful probe (%s)', async body => {
      mock.mockImplementation(async () => new Response(body));
      for (const modelId of [undefined, 'chat']) {
        expect(await config.testProvider({ ...probe, modelId })).toMatchObject({ ok: false, statusCode: 200 });
      }
    }
  );

  it('does not echo raw keys, private headers or HTML from error responses', async () => {
    const headers = [{ key: 'X-Proxy-Key', value: 'sensitive-header' }];
    mock.mockResolvedValueOnce(Response.json({ error: { message: 'unauthorized ' + apiKey + ' sensitive-header' } }, { status: 401 }));
    const error = await config.testProvider({ ...probe, headers });
    expect(error.message).toContain('unauthorized');
    expect(error.message).not.toContain(apiKey);
    expect(error.message).not.toContain('sensitive-header');
    mock.mockResolvedValueOnce(new Response('<html>login prompt</html>', { status: 502 }));
    const page = await config.testProvider(probe);
    expect(page.ok).toBe(false);
    expect(page.message).toContain('502');
    expect(page.message).not.toContain('login prompt');
  });

  it('checks model list shapes and the OpenRouter account response without generating tokens', async () => {
    mock.mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ models: [{ name: 'm' }] }))
      .mockResolvedValueOnce(Response.json({ data: { label: 'key', limit: null } }));
    expect(await config.testProvider(probe)).toMatchObject({ ok: true, modelCount: 0 });
    expect(await config.testProvider({ ...probe, api: 'google-generative-ai' })).toMatchObject({ ok: true, modelCount: 1 });
    expect(await config.testProvider({ ...probe, providerId: 'openrouter' })).toMatchObject({ ok: true, endpoint: baseUrl + '/auth/key' });
    for (const [, init] of mock.mock.calls) expect(init?.method).toBe('GET');
  });

  it.each([
    ['openai-completions', '/chat/completions', 'authorization', 'Bearer ' + apiKey,
      { choices: [{ message: { content: [{ type: 'text', text: '标题：路由' }] } }] }],
    ['openai-responses', '/responses', 'authorization', 'Bearer ' + apiKey,
      { output: [{ content: [{ type: 'output_text', text: '路由' }] }] }],
    ['google-generative-ai', '/models/chat:generateContent', 'x-goog-api-key', apiKey,
      { candidates: [{ content: { parts: [{ text: '路由' }] } }] }],
    ['anthropic-messages', '/messages', 'x-api-key', apiKey, { type: 'message', content: [{ type: 'text', text: '路由' }] }]
  ] as const)('uses the same %s endpoint and credentials for model checks and title generation', async (api, suffix, name, value, result) => {
    config.upsertProvider({ id: probe.providerId, name: 'proxy', custom: true, api, apiKey, baseUrl, headers: [] });
    mock.mockImplementation(async () => Response.json(result));
    const test = await config.testProvider({ providerId: probe.providerId, modelId: 'chat' });
    expect(test).toMatchObject({ ok: true, endpoint: baseUrl + suffix });
    expect(await config.generateSessionTitle('proxy/chat', 'first message')).toBe('路由');
    expect(mock).toHaveBeenCalledTimes(2);
    for (const [url, init] of mock.mock.calls) {
      expect(url).toBe(baseUrl + suffix);
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get(name)).toBe(value);
    }
  });

  it('accepts a reasoning-only token limit but rejects a failed response or a blocked prompt', async () => {
    mock.mockResolvedValueOnce(Response.json({ status: 'incomplete', output: [], incomplete_details: { reason: 'max_output_tokens' } }))
      .mockResolvedValueOnce(Response.json({ status: 'failed', error: { message: 'bad request' }, output: [] }))
      .mockResolvedValueOnce(Response.json({ candidates: [{ finishReason: 'SAFETY' }] }));
    const model = { ...probe, modelId: 'chat', api: 'openai-responses' };
    expect((await config.testProvider(model)).ok).toBe(true);
    expect((await config.testProvider(model)).ok).toBe(false);
    expect((await config.testProvider({ ...model, api: 'google-generative-ai' })).ok).toBe(false);
  });
});
