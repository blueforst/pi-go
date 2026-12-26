import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PI_RUNTIME_PROFILE } from '@pi-go/protocol';
import { PiConfigManager } from '../pi-config.js';
import { PiGoHostDaemon } from '../daemon.js';
import { HostStore } from '../store.js';

describe('Pi configuration recovery', () => {
  let root: string;
  let config: PiConfigManager;
  const provider = {
    id: 'custom', name: 'Custom', custom: true, api: 'openai-completions',
    baseUrl: 'https://provider.test/v1', apiKey: 'fake-new-value', headers: []
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-config-'));
    config = new PiConfigManager(root);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['{ "existing": "incomplete', '', 'null', '[]', '7'])('never replaces unreadable auth data (%#)', raw => {
    fs.writeFileSync(config.authPath, raw);
    expect(() => config.upsertProvider(provider)).toThrow(/PI_CONFIG_INVALID.*auth.json/);
    expect(fs.readFileSync(config.authPath, 'utf8')).toBe(raw);
    expect(fs.existsSync(config.modelsPath)).toBe(false);
  });

  it('can read and update UTF-8 BOM files written from Windows without losing unrelated fields', () => {
    const original = { packages: ['package-a'], retry: { maxDelayMs: 4200 }, enabledModels: ['custom/test'] };
    fs.writeFileSync(config.settingsPath, '\uFEFF' + JSON.stringify(original));
    expect(config.listProviders().enabledModels).toEqual(['custom/test']);
    config.applyRuntimeProfile(DEFAULT_PI_RUNTIME_PROFILE);
    expect(JSON.parse(fs.readFileSync(config.settingsPath, 'utf8'))).toMatchObject(original);
  });

  it('retains the old credentials if the provider map is invalid', () => {
    const original = '{"custom":{"type":"api_key","key":"fake-old-value"}}';
    fs.writeFileSync(config.authPath, original);
    fs.writeFileSync(config.modelsPath, '{"providers":[]}');
    expect(() => config.upsertProvider(provider)).toThrow(/PI_CONFIG_INVALID.*models.json/);
    expect(fs.readFileSync(config.authPath, 'utf8')).toBe(original);
    expect(fs.readFileSync(config.modelsPath, 'utf8')).toBe('{"providers":[]}');
  });

  it('never treats a read failure as absence, or logs a fragment from a damaged credential file', () => {
    fs.writeFileSync(config.authPath, '{"private":{"key": "fake-sensitive-data"');
    let failure: unknown;
    try { config.upsertProvider(provider); } catch (err) { failure = err; }
    expect(String(failure)).toMatch(/PI_CONFIG_INVALID/);
    expect(String(failure)).not.toContain('fake-sensitive-data');
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((filename, ...args) => {
      if (filename === config.settingsPath) throw Object.assign(new Error('disk busy'), { code: 'EBUSY' });
      return read(filename, ...args);
    });
    expect(() => config.setEnabledModels(['custom/new'])).toThrow(/PI_CONFIG_UNREADABLE.*settings.json/);
    expect(fs.existsSync(config.settingsPath)).toBe(false);
  });

  it('does not touch model configuration when pinning or metadata changes cannot be saved', () => {
    config.upsertProvider(provider);
    const original = fs.readFileSync(config.modelsPath, 'utf8');
    fs.writeFileSync(config.settingsPath, '{');
    fs.writeFileSync(config.metaPath, 'null');
    expect(() => config.addCustomModel('custom', { id: 'm', name: 'M', pinned: true })).toThrow(/settings.json/);
    expect(() => config.updateModel('custom', 'm', { name: 'renamed', video: true })).toThrow(/pi-go-model-meta.json/);
    expect(fs.readFileSync(config.modelsPath, 'utf8')).toBe(original);
  });

  it.each([false, true])('rolls back a failed second rename and removes private temporary files (existing=%s)', existing => {
    const original = '{"old":{"key":"fake-old-value"}}\n';
    if (existing) fs.writeFileSync(config.authPath, original, { mode: 0o600 });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (dst === config.modelsPath) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      rename(src, dst);
    });
    expect(() => config.upsertProvider(provider)).toThrow();
    expect(fs.readdirSync(root)).toEqual(existing ? ['auth.json'] : []);
    if (existing) expect(fs.readFileSync(config.authPath, 'utf8')).toBe(original);
  });

  it('can still list built-ins if a single file is damaged and reports only the filename', () => {
    fs.writeFileSync(config.modelsPath, '{"providers":{"custom":{"models":[{"id":"m","name":55}]}}}');
    fs.writeFileSync(config.authPath, '{"bad":{"key":"sensitive-field"');
    const result = config.listProviders();
    expect(result.providers.length).toBeGreaterThan(0);
    expect(result.warnings).toEqual([expect.stringContaining('auth.json'), expect.stringContaining('models.json')]);
    expect(result.warnings?.join(' ')).not.toContain('sensitive-field');
  });

  it('keeps a concurrent external edit and rolls back the other file', () => {
    config.upsertProvider(provider);
    const original = fs.readFileSync(config.authPath, 'utf8');
    const rename = fs.renameSync;
    const other = '{"providers":{},"external":true}';
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      rename(src, dst);
      if (dst === config.authPath) fs.writeFileSync(config.modelsPath, other);
    });
    expect(() => config.upsertProvider({
      ...provider, apiKey: 'fake-replacement', baseUrl: 'https://new.test'
    })).toThrow(/PI_CONFIG_CHANGED/);
    expect(fs.readFileSync(config.modelsPath, 'utf8')).toBe(other);
    expect(fs.readFileSync(config.authPath, 'utf8')).toBe(original);
    expect(fs.readdirSync(root).sort()).toEqual(['auth.json', 'models.json']);
  });

  it.skipIf(process.platform === 'win32')('preserves linked settings and never widens private permissions', () => {
    const target = path.join(root, 'shared.json');
    fs.writeFileSync(target, '{"other":1}', { mode: 0o600 });
    fs.symlinkSync(target, config.settingsPath);
    config.setEnabledModels(['example/model']);
    expect(fs.lstatSync(config.settingsPath).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ other: 1, enabledModels: ['example/model'] });
  });

  it('rejects a local profile update before publishing a revision when settings are unreadable', () => {
    const store = new HostStore(path.join(root, 'host'));
    store.loadOrCreateConfig({ listenHost: '127.0.0.1', listenPort: 0 });
    const daemon = new PiGoHostDaemon({ store, piConfig: config, forceMockPi: true });
    const before = store.getPiProfileRecord();
    fs.writeFileSync(config.settingsPath, '{');
    expect(() => daemon['updateGlobalPiSettings'](DEFAULT_PI_RUNTIME_PROFILE)).toThrow(/settings.json/);
    expect(store.getPiProfileRecord()).toEqual(before);
    expect(() => daemon['updateHostPiOverride'](true, DEFAULT_PI_RUNTIME_PROFILE)).toThrow(/settings.json/);
    expect(store.getPiProfileRecord()).toEqual(before);
    expect(fs.readFileSync(config.settingsPath, 'utf8')).toBe('{');
  });
});
