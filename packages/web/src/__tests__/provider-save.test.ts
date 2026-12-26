import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PiProviderEntry } from '@pi-go/protocol';
import type { liveTransport as Transport, useAppStore as Store } from '../store/useAppStore';

let wire!: typeof Transport;
let app!: typeof Store;
const state = () => app.getState();
const toast = vi.fn();
const provider: PiProviderEntry = {
  id: 'p', name: 'Original', custom: true, api: 'openai-completions', baseUrl: 'https://one.test',
  headers: [], authType: 'custom', authLabel: 'local',
  models: [{ id: 'one', name: 'First', pinned: true }, { id: 'two', name: 'Next', pinned: false }]
};
const custom = { id: 'other', name: 'Other', api: provider.api, baseUrl: 'https://other.test', headers: [] };

beforeAll(async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  const module = await import('../store/useAppStore');
  wire = module.liveTransport;
  app = module.useAppStore;
});

describe('settings saves', () => {
  beforeEach(() => {
    toast.mockClear();
    vi.spyOn(wire, 'isConnected', 'get').mockReturnValue(true);
    app.setState({
      connectedHostId: 'a', activeHostId: 'a', activeChatId: null,
      selectedProviderId: 'p', settingsPage: 'provider-detail',
      defaultModelKey: 'p/one', activeModelKey: 'p/one', titleSummaryModel: 'p/one',
      providers: [provider], providerWarnings: [], enabledModelKeys: ['p/one', 'plugin/hidden'], showToast: toast
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('waits for the Host, ignores double saves and only displays the returned provider snapshot', async () => {
    let reply!: (value: unknown) => void;
    const rpc = vi.spyOn(wire, 'rpc').mockImplementation(() => new Promise(resolve => { reply = resolve; }));
    const patch = { apiKey: 'test-key', baseUrl: 'https://new.test' };
    const pending = state().updateProviderConfig('p', patch);
    const during = state();
    const duplicate = state().updateProviderConfig('p', patch);
    const saved = { ...provider, authLabel: '••••••', baseUrl: patch.baseUrl };
    const shown = toast.mock.calls.length;
    reply({ providers: [saved] });
    expect(await pending).toBe(true);
    expect(await duplicate).toBe(false);
    expect(rpc).toHaveBeenCalledOnce();
    expect(shown).toBe(0);
    expect(during.providerSaving).toBe(true);
    expect(during.providers).toEqual([provider]);
    expect(state().providerSaving).toBe(false);
    expect(state().providers).toEqual([saved]);
    expect(JSON.stringify(toast.mock.calls)).not.toContain(patch.apiKey);
  });

  it('passes a cleared URL through for built-ins and rejects it for custom providers', async () => {
    const builtin = { ...provider, custom: false };
    const rpc = vi.spyOn(wire, 'rpc').mockResolvedValue({ providers: [builtin] });
    expect(await state().updateProviderConfig(provider.id, { baseUrl: ' ' })).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    app.setState({ providers: [builtin] });
    expect(await state().updateProviderConfig(provider.id, { baseUrl: ' ' })).toBe(true);
    expect(rpc.mock.calls[0]?.[0]).toMatchObject({
      method: 'providers.upsert', params: { provider: { baseUrl: '' } }
    });
  });

  it('keeps the form on a disk failure and never pretends a failed write succeeded', async () => {
    vi.spyOn(wire, 'rpc').mockRejectedValue(new Error('配置文件只读'));
    const actions = [
      () => state().updateProviderConfig('p', { apiKey: 'test-key' }),
      () => state().deleteCustomProvider('p'),
      () => state().addCustomModel('p', { id: 'third', name: 'Third' }),
      () => state().updateModelConfig('p', 'one', { name: 'updated' }),
      () => state().deleteCustomModel('p', 'two'),
      () => state().togglePinModel('p', 'two'),
      () => state().setDefaultModel('p/two'),
      () => state().setTitleSummaryModel('p/two')
    ];
    for (const action of actions) {
      expect(await action()).toBe(false);
      expect(state().providers).toEqual([provider]);
      expect(state().defaultModelKey).toBe('p/one');
      expect(state().titleSummaryModel).toBe('p/one');
      expect(state().settingsPage).toBe('provider-detail');
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('配置文件只读'));
    }
    expect(await state().addCustomProvider(custom)).toBeNull();
    expect(state().providers).toEqual([provider]);
    expect(state().providerSaving).toBe(false);
  });

  it('never sends credentials to a different connection or edits the offline catalog', async () => {
    const rpc = vi.spyOn(wire, 'rpc').mockResolvedValue({ providers: [] });
    vi.spyOn(wire, 'targetHostId', 'get').mockReturnValue('b');
    expect(await state().updateProviderConfig('p', { apiKey: 'test-key' })).toBe(false);
    expect((await state().testProvider({ providerId: 'p', apiKey: 'test-key' })).ok).toBe(false);
    app.setState({ connectedHostId: null });
    expect(await state().addCustomProvider(custom)).toBeNull();
    expect(await state().deleteCustomProvider('p')).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(state().providers).toEqual([provider]);
  });

  it('ignores a late catalog after switching hosts', async () => {
    let reply!: (value: unknown) => void;
    vi.spyOn(wire, 'rpc').mockImplementation(() => new Promise(resolve => { reply = resolve; }));
    const pending = state().addCustomProvider(custom);
    const current = { ...provider, name: 'Host B' };
    app.setState({ activeHostId: 'b', connectedHostId: 'b', providers: [current] });
    reply({ providers: [provider] });
    expect(await pending).toBeNull();
    expect(state().providers).toEqual([current]);
    expect(toast).not.toHaveBeenCalled();
  });

  it('does not leave a deleted model selected in the blank composer', async () => {
    const remaining = { ...provider, models: [{ id: 'two', name: 'Next', pinned: true }] };
    vi.spyOn(wire, 'rpc').mockResolvedValue({
      providers: [remaining], enabledModels: ['p/two', 'plugin/hidden']
    });
    expect(await state().deleteCustomModel('p', 'one')).toBe(true);
    expect(state().activeModelKey).toBe('p/two');
    expect(state().defaultModelKey).toBe('');
    expect(state().enabledModelKeys).toEqual(['p/two', 'plugin/hidden']);
  });

  it('clears a deleted default without silently rerouting an existing session', async () => {
    app.setState({ activeChatId: 'chat' });
    vi.spyOn(wire, 'rpc').mockResolvedValue({ providers: [], enabledModels: [] });
    expect(await state().deleteCustomProvider('p')).toBe(true);
    expect(state().defaultModelKey).toBe('');
    expect(state().activeModelKey).toBe('p/one');
  });

  it('does not navigate away if a delayed deletion completes on another page', async () => {
    let done!: (result: unknown) => void;
    vi.spyOn(wire, 'rpc').mockImplementation(() => new Promise(resolve => { done = resolve; }));
    const pending = state().deleteCustomProvider('p');
    app.setState({ settingsPage: 'appearance' });
    done({ providers: [] });
    expect(await pending).toBe(true);
    expect(state().settingsPage).toBe('appearance');
  });

  it('does not persist the first pinned model as a default without an explicit choice', async () => {
    app.setState({ defaultModelKey: '', activeModelKey: '', enabledModelKeys: ['plugin/hidden'] });
    const pinned = { ...provider, models: provider.models.map(model => ({ ...model, pinned: model.id === 'two' })) };
    const rpc = vi.spyOn(wire, 'rpc').mockResolvedValue({ providers: [pinned], enabledModels: ['plugin/hidden', 'p/two'] });
    expect(await state().togglePinModel('p', 'two')).toBe(true);
    expect(rpc).toHaveBeenCalledWith({
      method: 'models.setEnabled', params: { enabledModels: ['plugin/hidden', 'p/two'] }
    });
    expect(state().defaultModelKey).toBe('');
    expect(state().activeModelKey).toBe('p/two');
  });

  it('pins a new default in one write and retains models missing from the catalog', async () => {
    const pinned = { ...provider, models: provider.models.map(m => ({ ...m, pinned: true })) };
    const rpc = vi.spyOn(wire, 'rpc').mockResolvedValue({
      providers: [pinned], enabledModels: ['p/one', 'plugin/hidden', 'p/two'], defaultModel: 'p/two'
    });
    expect(await state().setDefaultModel('p/two')).toBe(true);
    expect(rpc).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledWith({
      method: 'models.setEnabled', params: { enabledModels: ['p/one', 'plugin/hidden', 'p/two'], defaultModel: 'p/two' }
    });
    expect(state().defaultModelKey).toBe('p/two');
    expect(state().activeModelKey).toBe('p/two');
    expect(state().providers).toEqual([pinned]);
  });
});
