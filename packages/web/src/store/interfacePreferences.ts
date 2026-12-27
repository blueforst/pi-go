import type { StoreApi } from 'zustand';
import { DSH_PRESETS } from '../lib/theme';
import type { AppState } from './types';

const key = 'pigo_interface_v1';

type Preferences = Pick<AppState,
  'themePref' | 'accentSource' | 'preset' | 'customHue' | 'motionLevel' | 'chatFontSize' |
  'foldCompletedSteps' | 'steerMode'>;

// Whitelist both reads and writes. The rest of the store can contain messages
// and credentials and must never end up in the interface preferences.
function selectPreferences(value: Partial<Preferences>): Preferences {
  return {
    themePref: value.themePref === 'system' || value.themePref === 'dark' ? value.themePref : 'light',
    accentSource: value.accentSource === 'custom' ? 'custom' : 'preset',
    preset: DSH_PRESETS.find(p => p.id === value.preset)?.id ?? 'mist',
    customHue: typeof value.customHue === 'number' && value.customHue >= 0 && value.customHue <= 360 ? value.customHue : 267,
    motionLevel: value.motionLevel === 'lively' || value.motionLevel === 'reduced' ? value.motionLevel : 'standard',
    chatFontSize: value.chatFontSize === 'compact' || value.chatFontSize === 'large' ? value.chatFontSize : 'normal',
    foldCompletedSteps: value.foldCompletedSteps !== false,
    steerMode: value.steerMode === 'steer' ? 'steer' : 'queue'
  };
}

export function loadInterfacePreferences(): Preferences {
  try {
    return selectPreferences(JSON.parse(localStorage.getItem(key) || '{}') ?? {});
  } catch {
    return selectPreferences({});
  }
}

export function createInterfacePreferences(set: StoreApi<AppState>['setState']): Preferences & Pick<AppState,
  'setThemePref' | 'setPreset' | 'setCustomHue' | 'setChatFontSize' | 'setMotionLevel' |
  'toggleFoldSteps' | 'toggleSteerMode'> {
  const change = (patch: (p: Preferences) => Partial<Preferences>) => {
    set(state => {
      const next = { ...selectPreferences(state), ...patch(state) };
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // A blocked or full store should still allow changes for this session.
      }
      return next;
    });
  };
  return {
    ...loadInterfacePreferences(),
    setThemePref: themePref => change(() => ({ themePref })),
    setPreset: preset => change(() => ({ accentSource: 'preset', preset })),
    setCustomHue: customHue => change(() => ({ accentSource: 'custom', customHue })),
    setChatFontSize: chatFontSize => change(() => ({ chatFontSize })),
    setMotionLevel: motionLevel => change(() => ({ motionLevel })),
    toggleFoldSteps: () => change(p => ({ foldCompletedSteps: !p.foldCompletedSteps })),
    toggleSteerMode: () => change(p => ({ steerMode: p.steerMode === 'steer' ? 'queue' : 'steer' }))
  };
}
