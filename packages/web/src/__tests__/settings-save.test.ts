import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { shouldConfirmUnsavedBack, type SettingsHeaderSaveState } from '../components/settingsSave';
import type { liveTransport as LiveTransportType, useAppStore as UseAppStoreType } from '../store/useAppStore';

let liveTransport!: typeof LiveTransportType;
let useAppStore!: typeof UseAppStoreType;

beforeAll(async () => {
  if (typeof globalThis.localStorage === 'undefined') {
    const bag = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => bag.get(k) ?? null,
        setItem: (k: string, v: string) => bag.set(k, String(v)),
        removeItem: (k: string) => bag.delete(k)
      }
    });
  }
  const mod = await import('../store/useAppStore');
  liveTransport = mod.liveTransport;
  useAppStore = mod.useAppStore;
});

function makeSaveState(overrides: Partial<SettingsHeaderSaveState> = {}): SettingsHeaderSaveState {
  return {
    visible: true,
    dirty: false,
    saving: false,
    onSave: () => true,
    ...overrides
  };
}

describe('Settings header Save contract & unsaved-back guard', () => {
  it('only asks to confirm navigating back when visible, dirty, and not currently saving', () => {
    expect(shouldConfirmUnsavedBack(null)).toBe(false);
    expect(shouldConfirmUnsavedBack(undefined)).toBe(false);
    expect(shouldConfirmUnsavedBack(makeSaveState({ visible: false, dirty: true }))).toBe(false);
    expect(shouldConfirmUnsavedBack(makeSaveState({ visible: true, dirty: false }))).toBe(false);
    expect(shouldConfirmUnsavedBack(makeSaveState({ visible: true, dirty: true, saving: true }))).toBe(false);
    expect(shouldConfirmUnsavedBack(makeSaveState({ visible: true, dirty: true, saving: false }))).toBe(true);
    expect(
      shouldConfirmUnsavedBack(makeSaveState({ visible: true, dirty: true, saving: false, disabled: true }))
    ).toBe(true);
  });
});

describe('Web Store: setTitleSummaryModel boolean result & rollback', () => {
  let rpcSpy: { mockRestore(): void } | null = null;
  let connectedSpy: { mockRestore(): void } | null = null;

  beforeEach(() => {
    useAppStore.setState({
      titleSummaryModel: 'openai/gpt-4o-mini',
      activeHostId: 'h1',
      connectedHostId: 'h1',
      showToast: () => {}
    });
  });

  afterEach(() => {
    rpcSpy?.mockRestore();
    connectedSpy?.mockRestore();
    rpcSpy = null;
    connectedSpy = null;
  });

  it('returns true and persists when host RPC succeeds', async () => {
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockResolvedValue({
      titleSummaryModel: 'opencode-go/iceman-contributor-free'
    } as never);

    const ok = await useAppStore.getState().setTitleSummaryModel('opencode-go/iceman-contributor-free');
    expect(ok).toBe(true);
    expect(useAppStore.getState().titleSummaryModel).toBe('opencode-go/iceman-contributor-free');
  });

  it('returns false and rolls back previous titleSummaryModel when host RPC fails', async () => {
    const toasts: string[] = [];
    useAppStore.setState({ showToast: (m: string) => toasts.push(m) });
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(true);
    rpcSpy = vi.spyOn(liveTransport, 'rpc').mockRejectedValue(new Error('network timeout'));

    const ok = await useAppStore.getState().setTitleSummaryModel('opencode-go/broken');
    expect(ok).toBe(false);
    expect(useAppStore.getState().titleSummaryModel).toBe('openai/gpt-4o-mini');
    expect(toasts.at(-1)).toContain('network timeout');
  });

  it('does not mistake a disconnected host for a change to a local preference', async () => {
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(false);
    useAppStore.setState({ connectedHostId: null });
    expect(await useAppStore.getState().setTitleSummaryModel('other/m')).toBe(false);
    expect(useAppStore.getState().titleSummaryModel).toBe('openai/gpt-4o-mini');
  });

  it('returns true for local-only updates when no host is selected', async () => {
    connectedSpy = vi.spyOn(liveTransport, 'isConnected', 'get').mockReturnValue(false);
    const toast = vi.fn();
    useAppStore.setState({ activeHostId: '', connectedHostId: null, showToast: toast });

    const ok = await useAppStore.getState().setTitleSummaryModel('anthropic/claude-haiku');
    expect(ok).toBe(true);
    expect(useAppStore.getState().titleSummaryModel).toBe('anthropic/claude-haiku');
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('仅本次打开有效'));
  });
});
