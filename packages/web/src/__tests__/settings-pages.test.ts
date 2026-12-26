import { describe, expect, it } from 'vitest';
import { shallow } from 'zustand/shallow';
import { formatBytes, formatTokenLimit, parseTokenInput } from '../lib/format';
import { settingsDepth, settingsRoutes } from '../components/settings/navigation';
import { selectHostInfo } from '../store/sessionSelectors';
import { useAppStore, type HostItem, type SettingsPage } from '../store/useAppStore';

describe('settings navigation and subscriptions', () => {
  it('routes every subpage back to settings and closes only at the root', () => {
    for (const page of Object.keys(settingsRoutes) as SettingsPage[]) {
      const seen = new Set<SettingsPage>();
      let at: SettingsPage | null = page;
      while (at) {
        expect(seen.has(at)).toBe(false);
        seen.add(at);
        at = settingsRoutes[at].parent;
      }
      expect([...seen].at(-1)).toBe('hub');
      expect(settingsDepth(page)).toBe(seen.size - 1);
    }
    expect(settingsRoutes['model-detail'].parent).toBe('provider-detail');
    expect(settingsRoutes['plugin-magic-context'].parent).toBe('plugins');
  });

  it('isolates non-chat pages from stream updates and never picks another selected Host', () => {
    const host: HostItem = {
      id: 'a', name: 'Test host', status: 'online', shortStatus: '', detail: '', workspaces: [], chats: []
    };
    const state = { ...useAppStore.getState(), activeHostId: 'a', hosts: [host] };
    const info = selectHostInfo(state);
    const withNewChats = { ...state, hosts: [{ ...host, chats: [...host.chats] }] };
    expect(shallow(info, selectHostInfo(withNewChats))).toBe(true);
    expect(shallow(info, selectHostInfo({ ...state, hosts: [{ ...host, name: 'Changed' }] }))).toBe(false);
    expect(selectHostInfo({ ...state, activeHostId: 'unavailable' })).toBeNull();
  });
});

describe('model and usage display', () => {
  it('uses the same units when adding and editing a model', () => {
    expect(parseTokenInput('1M')).toBe(1_000_000);
    expect(parseTokenInput('1.005K')).toBe(1005);
    expect(parseTokenInput('0.25 m')).toBe(250_000);
    expect(parseTokenInput('128k')).toBe(128_000);
    expect(parseTokenInput('131072')).toBe(131_072);
    for (const invalid of ['', '0', '-2K', '1E6', '128KB', '1.1', '0.0000005M', '9007199254740992']) {
      expect(parseTokenInput(invalid)).toBeUndefined();
    }
  });

  it('formats sizes and preserves page-specific fallbacks', () => {
    expect(formatTokenLimit(undefined, '默认')).toBe('默认');
    expect(formatTokenLimit(1_500_000)).toBe('1.5M');
    expect(formatTokenLimit(128_000)).toBe('128K');
    expect(formatBytes(undefined)).toBe('');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024 ** 3)).toBe('1.00 GB');
  });
});
