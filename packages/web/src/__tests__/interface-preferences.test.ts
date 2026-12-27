import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadInterfacePreferences } from '../store/interfacePreferences';
import { useAppStore } from '../store/useAppStore';

afterEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  vi.unstubAllGlobals();
});

describe('local interface preferences', () => {
  it('round trips explicit choices without persisting other application state', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, json: string) => store.set(key, json)
    });
    useAppStore.setState({ relayUrl: 'https://private.example' });
    const state = useAppStore.getState();
    state.setThemePref('system');
    state.setPreset('pine');
    state.setCustomHue(0);
    state.setChatFontSize('large');
    state.setMotionLevel('reduced');
    state.toggleFoldSteps();
    state.toggleSteerMode();
    const expected = {
      themePref: 'system', accentSource: 'custom', preset: 'pine', customHue: 0,
      chatFontSize: 'large', motionLevel: 'reduced', foldCompletedSteps: false, steerMode: 'steer'
    };
    expect(loadInterfacePreferences()).toEqual(expected);
    expect(Array.from(store.values()).map(json => JSON.parse(json))).toEqual([expected]);
    state.setPreset('mist');
    expect(loadInterfacePreferences()).toMatchObject({ ...expected, accentSource: 'preset', preset: 'mist' });
  });

  it('keeps valid fields, rejects unexpected values, and handles broken or unavailable storage', () => {
    const read = vi.fn().mockReturnValue(null);
    vi.stubGlobal('localStorage', { getItem: read, setItem: () => { throw new Error('quota'); } });
    const defaults = loadInterfacePreferences();
    read.mockReturnValue(JSON.stringify({
      themePref: 'blue', accentSource: 'unknown', customHue: -8, preset: 'missing', motionLevel: true,
      foldCompletedSteps: 'false', chatFontSize: 'compact', steerMode: 'now', activeHostId: 'untrusted'
    }));
    expect(loadInterfacePreferences()).toEqual({ ...defaults, chatFontSize: 'compact' });
    read.mockReturnValue('{');
    expect(loadInterfacePreferences()).toEqual(defaults);
    read.mockImplementation(() => { throw new Error('access denied'); });
    expect(loadInterfacePreferences()).toEqual(defaults);
    useAppStore.getState().setThemePref('dark');
    expect(useAppStore.getState().themePref).toBe('dark');
  });
});
