import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBuiltinCatalog, PiConfigManager, setBuiltinCatalogForTests } from '../pi-config.js';

const builtin = {
  id: 'mixed', name: 'Mixed', custom: false, api: 'anthropic-messages', baseUrl: 'https://mixed.invalid/anthropic',
  headers: [] as { key: string; value: string }[]
};
const completions = 'https://mixed.invalid/v1';
const testModel = { providerId: builtin.id, modelId: 'chat' };
let folder: string;
let config: PiConfigManager;
const fetchMock = vi.fn<typeof fetch>();
function override() {
  return existsSync(config.modelsPath) ? JSON.parse(readFileSync(config.modelsPath, 'utf8')).providers?.mixed : undefined;
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'pi-go-routing-'));
  config = new PiConfigManager(folder);
  setBuiltinCatalogForTests(buildBuiltinCatalog([['mixed', [
    { id: 'claude', api: builtin.api, baseUrl: builtin.baseUrl, headers: { 'x-only-claude': '1' } },
    { id: 'chat', api: 'openai-completions', baseUrl: completions, headers: { 'X-Client': 'builtin' } }
  ]]], () => 'stub-key'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  setBuiltinCatalogForTests(null);
  rmSync(folder, { recursive: true, force: true });
});

describe('model-specific provider routing', () => {
  it('keeps per-model URLs and headers after a headers-only edit and removes the empty override', async () => {
    config.upsertProvider({ ...builtin, headers: [{ key: 'x-client', value: 'override' }] });
    expect(override()).toEqual({ headers: { 'x-client': 'override' } });
    fetchMock.mockImplementation(async () => Response.json({ choices: [{ message: { content: '标题' } }] }));
    expect((await config.testProvider(testModel)).ok).toBe(true);
    expect((await config.testProvider({ ...testModel, baseUrl: builtin.baseUrl })).ok).toBe(true);
    expect(await config.generateSessionTitle('mixed/chat', 'hello')).toBe('标题');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe(completions + '/chat/completions');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer stub-key');
      expect(headers.get('x-client')).toBe('override');
      expect(headers.has('x-only-claude')).toBe(false);
    }
    config.upsertProvider(builtin);
    expect(override()).toBeUndefined();
  });

  it.each(['', builtin.baseUrl])('can clear an edited gateway using "%s" without deleting unrelated settings', async baseUrl => {
    const extra = {
      compat: { supportsStore: false }, modelOverrides: { chat: { contextWindow: 128000 } },
      models: [{ id: 'other', api: 'openai-completions', baseUrl: 'https://local.invalid/v2' }]
    };
    writeFileSync(config.modelsPath, JSON.stringify({ providers: { mixed: extra } }));
    config.upsertProvider({ ...builtin, baseUrl: 'https://gateway.invalid/v1' });
    expect(override().baseUrl).toBe('https://gateway.invalid/v1');
    fetchMock.mockImplementation(async () => Response.json({ choices: [{ message: { content: 'ok' } }] }));
    await config.testProvider(testModel);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('https://gateway.invalid/v1/chat/completions');
    await config.testProvider({ ...testModel, baseUrl });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(completions + '/chat/completions');
    config.upsertProvider({ ...builtin, baseUrl });
    expect(override()).toEqual(extra);
    await config.testProvider({ providerId: builtin.id, modelId: 'other' });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('https://local.invalid/v2/chat/completions');
  });

  it('preserves explicit provider settings for custom models and respects model headers', async () => {
    const prev = {
      api: 'openai-completions', authHeader: true, apiKey: 'local-key',
      models: [{ id: 'added', headers: { 'X-model': 'custom' } }],
      modelOverrides: { chat: { headers: { 'X-model': 'override' } } }
    };
    writeFileSync(config.modelsPath, JSON.stringify({ providers: { mixed: prev } }));
    config.upsertProvider({ ...builtin, api: prev.api, apiKey: 'new-key' });
    expect(override()).toEqual(prev);
    fetchMock.mockImplementation(async () => Response.json({ choices: [{ message: { content: 'ok' } }] }));
    await config.testProvider({ ...testModel, modelId: 'added' });
    await config.testProvider(testModel);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(completions + '/chat/completions'));
    expect(fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-model'))).toEqual(['custom', 'override']);
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('authorization')).toBe('Bearer new-key');
  });

  it('does not fall back to a different endpoint if a model override is damaged', async () => {
    writeFileSync(config.modelsPath, JSON.stringify({ providers: { mixed: { models: [{ id: 'chat', baseUrl: 123 }] } } }));
    expect(await config.generateSessionTitle('mixed/chat', 'private prompt')).toBeNull();
    expect(await config.testProvider(testModel)).toMatchObject({ ok: false, message: expect.stringContaining('models.json') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not persist a provider-wide URL for a key-only edit', () => {
    config.upsertProvider({ ...builtin, apiKey: 'new-key' });
    expect(existsSync(config.modelsPath)).toBe(false);
    expect(JSON.parse(readFileSync(config.authPath, 'utf8')).mixed.key).toBe('new-key');
  });
});
