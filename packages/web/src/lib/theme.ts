import { useSyncExternalStore } from 'react';

export interface ThemePreset {
  id: string;
  name: string;
  light: string;
  dark: string;
  bubbleL: string;
  glowL: string;
  bgTopL: string;
  bgBotL: string;
}

export const DSH_PRESETS: ThemePreset[] = [
  { id: 'mist', name: '雾蓝', light: '#4B67B4', dark: '#97B1F0', bubbleL: '#E4EAF9', glowL: 'rgba(154,178,236,0.34)', bgTopL: '#F2F4FA', bgBotL: '#E7ECF6' },
  { id: 'tealblue', name: '黛青', light: '#236185', dark: '#8CB9D7', bubbleL: '#DFECF4', glowL: 'rgba(132,182,214,0.30)', bgTopL: '#F1F5F8', bgBotL: '#E5EEF3' },
  { id: 'dusk', name: '暮紫', light: '#726291', dark: '#B8ABD2', bubbleL: '#ECE8F5', glowL: 'rgba(189,165,214,0.28)', bgTopL: '#F5F3F8', bgBotL: '#ECE8F3' },
  { id: 'pine', name: '松石', light: '#34766F', dark: '#8DBEB7', bubbleL: '#E1F0EE', glowL: 'rgba(138,195,188,0.26)', bgTopL: '#F2F6F5', bgBotL: '#E6EFEF' },
  { id: 'amber', name: '琥珀', light: '#8D6636', dark: '#CCAC87', bubbleL: '#F3EBDF', glowL: 'rgba(216,184,142,0.28)', bgTopL: '#F7F4EE', bgBotL: '#EFEAE0' },
  { id: 'graphite', name: '石墨', light: '#2C2E32', dark: '#E5E8ED', bubbleL: '#E7E9ED', glowL: 'rgba(165,172,184,0.22)', bgTopL: '#F4F5F7', bgBotL: '#EAECEF' }
];

const darkScheme = '(prefers-color-scheme: dark)';

function subscribeToSystemTheme(update: () => void) {
  const media = window.matchMedia?.(darkScheme);
  media?.addEventListener?.('change', update);
  return () => media?.removeEventListener?.('change', update);
}

const noopSubscribe = () => () => {};

export function useThemeMode(pref: 'light' | 'dark' | 'system'): 'light' | 'dark' {
  return useSyncExternalStore(
    pref === 'system' ? subscribeToSystemTheme : noopSubscribe,
    () => pref === 'system' ? (window.matchMedia?.(darkScheme).matches ? 'dark' : 'light') : pref,
    () => pref === 'dark' ? 'dark' : 'light'
  );
}

export function getActiveAccent(
  mode: 'light' | 'dark',
  source: 'preset' | 'custom',
  presetId: string,
  customHue: number
): string {
  if (source === 'custom') {
    return mode === 'light'
      ? `oklch(0.51 0.115 ${customHue})`
      : `oklch(0.76 0.105 ${customHue})`;
  }
  const p = DSH_PRESETS.find((x) => x.id === presetId) ?? DSH_PRESETS[0]!;
  return mode === 'light' ? p.light : p.dark;
}

export function applyDshThemeToRoot(opts: {
  mode: 'light' | 'dark';
  accentSource: 'preset' | 'custom';
  preset: string;
  customHue: number;
  motionLevel: 'standard' | 'lively' | 'reduced';
}): void {
  const root = document.documentElement;
  const p = DSH_PRESETS.find((x) => x.id === opts.preset) ?? DSH_PRESETS[0]!;
  root.dataset.mode = opts.mode;
  root.classList.toggle('motion-lively', opts.motionLevel === 'lively');
  root.classList.toggle('motion-reduced', opts.motionLevel === 'reduced');

  const accent = getActiveAccent(opts.mode, opts.accentSource, opts.preset, opts.customHue);
  root.style.setProperty('--dsh-accent', accent);
  if (opts.mode === 'light') {
    root.style.setProperty('--dsh-bubble', opts.accentSource === 'custom' ? `oklch(0.935 0.022 ${opts.customHue})` : p.bubbleL);
    root.style.setProperty('--dsh-glow', opts.accentSource === 'custom' ? `oklch(0.84 0.065 ${opts.customHue} / 0.34)` : p.glowL);
    root.style.setProperty('--dsh-bg-top', opts.accentSource === 'custom' ? `oklch(0.968 0.011 ${opts.customHue})` : p.bgTopL);
    root.style.setProperty('--dsh-bg-bottom', opts.accentSource === 'custom' ? `oklch(0.946 0.016 ${opts.customHue})` : p.bgBotL);
    root.style.setProperty('--dsh-active-row', `color-mix(in srgb, ${accent} 11%, transparent)`);
  } else {
    root.style.setProperty('--dsh-bubble', `color-mix(in srgb, ${accent} 16%, transparent)`);
    root.style.setProperty('--dsh-glow', `color-mix(in srgb, ${accent} 18%, transparent)`);
    root.style.setProperty('--dsh-bg-top', '#141720');
    root.style.setProperty('--dsh-bg-bottom', '#191D29');
    root.style.setProperty('--dsh-active-row', `color-mix(in srgb, ${accent} 15%, transparent)`);
  }
}
