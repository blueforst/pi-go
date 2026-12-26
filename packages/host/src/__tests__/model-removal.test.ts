import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildBuiltinCatalog, PiConfigManager, setBuiltinCatalogForTests } from '../pi-config.js';

let root: string;
let config: PiConfigManager;
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
const builtin = { id: 'native', api: 'openai-completions', baseUrl: 'https://example.invalid/v1' };
const extra = { id: 'team/custom', name: 'extra', pinned: true };
const custom = { id: 'proxy', name: 'local', baseUrl: builtin.baseUrl, api: builtin.api, custom: true, apiKey: 'stub', headers: [] };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-go-remove-'));
  config = new PiConfigManager(root);
  setBuiltinCatalogForTests(buildBuiltinCatalog([['builtin', [builtin]]]));
});

afterEach(() => {
  setBuiltinCatalogForTests(null);
  rmSync(root, { recursive: true, force: true });
});

describe('Pi model and provider removal', () => {
  it('drops the last model override instead of leaving a provider Pi cannot load', () => {
    config.updateModel('builtin', builtin.id, { reasoning: true });
    expect(read(config.modelsPath).providers.builtin.modelOverrides.native.reasoning).toBe(true);
    config.updateModel('builtin', builtin.id, { resetThinkingLevels: true });
    expect(read(config.modelsPath).providers?.builtin).toBeUndefined();
  });

  it('clears the deleted model from Pi defaults, pins and metadata without touching unrelated entries', () => {
    const key = 'builtin/' + extra.id;
    config.addCustomModel('builtin', extra);
    config.setEnabledModels([key, 'builtin/native', 'proxy/team/custom', 'other/*'], key);
    write(config.metaPath, { [key]: { video: true }, 'builtin/native': { video: false } });
    config.deleteCustomModel('builtin', extra.id);
    expect(read(config.modelsPath).providers?.builtin).toBeUndefined();
    expect(read(config.settingsPath)).toEqual({ enabledModels: ['builtin/native', 'proxy/team/custom', 'other/*'] });
    expect(read(config.metaPath)).toEqual({ 'builtin/native': { video: false } });
    expect(config.listProviders().providers[0]?.models.map(m => m.id)).toEqual(['native']);
  });

  it('keeps image and classifier definitions even when they share a chat model ID', () => {
    const images = [{ type: 'image', id: extra.id }, { type: 'classifier', id: 'detector' }];
    write(config.modelsPath, { providers: { builtin: { models: [...images, extra] } } });
    expect(config.listProviders().providers[0]?.models.map(m => m.id)).toEqual(['native', extra.id]);
    config.updateModel('builtin', extra.id, { name: 'renamed' });
    expect(read(config.modelsPath).providers.builtin.models[2].name).toBe('renamed');
    config.deleteCustomModel('builtin', extra.id);
    expect(read(config.modelsPath).providers.builtin.models).toEqual(images);
  });

  it('removes only the deleted provider’s selections and keeps separately managed Pi credentials', () => {
    config.upsertProvider(custom);
    config.addCustomModel(custom.id, extra);
    config.setEnabledModels(['proxy/team/custom', 'proxy/two', 'proxy-2/two', 'builtin/native'], 'proxy/team/custom');
    write(config.metaPath, { 'proxy/team/custom': { video: true }, 'proxy-2/two': { video: true } });
    config.deleteCustomProvider(custom.id);
    expect(read(config.settingsPath)).toEqual({ enabledModels: ['proxy-2/two', 'builtin/native'] });
    expect(read(config.metaPath)).toEqual({ 'proxy-2/two': { video: true } });
    expect(read(config.authPath).proxy.key).toBe('stub');
    expect(read(config.modelsPath).providers.proxy).toBeUndefined();
  });

  it('keeps definitions and metadata if the settings file cannot be updated', () => {
    config.addCustomModel('builtin', extra);
    write(config.metaPath, { 'builtin/team/custom': { video: true } });
    writeFileSync(config.settingsPath, '{');
    expect(() => config.deleteCustomModel('builtin', extra.id)).toThrow(/settings.json/);
    expect(read(config.modelsPath).providers.builtin.models[0].id).toBe(extra.id);
    expect(read(config.metaPath)['builtin/team/custom'].video).toBe(true);
  });

  it('does not remove a built-in model or a default configured on a different provider', () => {
    config.addCustomModel('builtin', extra);
    config.setEnabledModels(['builtin/native', 'other/team/custom'], 'other/team/custom');
    config.deleteCustomModel('builtin', 'native');
    config.deleteCustomModel('builtin', extra.id);
    expect(config.listProviders().defaultModel).toBe('other/team/custom');
    expect(read(config.settingsPath).enabledModels).toEqual(['builtin/native', 'other/team/custom']);
  });
});
