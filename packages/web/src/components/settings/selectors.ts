import { useMemo } from 'react';
import { resolveThemeMode } from '../../lib/theme';
import { useAppStore } from '../../store/useAppStore';

export function usePinnedModels() {
  const providers = useAppStore(s => s.providers);
  return useMemo(() => providers.flatMap(p => p.authType === 'none' ? [] :
    p.models.filter(m => m.pinned).map(m => ({
      key: `${p.id}/${m.id}`,
      name: m.name,
      short: m.shortName || m.name,
      label: `${p.name} · ${m.name} (${p.id}/${m.id})`,
      providerName: p.name
    }))
  ), [providers]);
}

export function useSettingsColors() {
  const mode = resolveThemeMode(useAppStore(s => s.themePref));
  const isDark = mode === 'dark';
  return {
    ai: isDark ? { bg: 'rgba(130, 152, 224, 0.18)', fg: '#A3B8F5' } : { bg: 'rgba(75, 103, 180, 0.13)', fg: '#415BA3' },
    plugins: isDark ? { bg: 'rgba(176, 154, 214, 0.18)', fg: '#C7B6E8' } : { bg: 'rgba(114, 98, 145, 0.14)', fg: '#635382' },
    appearance: isDark ? { bg: 'rgba(128, 188, 180, 0.18)', fg: '#9AD0C8' } : { bg: 'rgba(52, 118, 111, 0.13)', fg: '#2B6761' },
    data: isDark ? { bg: 'rgba(220, 168, 96, 0.18)', fg: '#E6BC82' } : { bg: 'rgba(184, 114, 29, 0.13)', fg: '#995D14' },
    hosts: isDark ? { bg: 'rgba(124, 174, 212, 0.18)', fg: '#9AC6E6' } : { bg: 'rgba(35, 97, 133, 0.13)', fg: '#1F5677' },
    help: isDark ? { bg: 'rgba(164, 172, 188, 0.16)', fg: '#B9C1D1' } : { bg: 'rgba(92, 99, 112, 0.12)', fg: '#505766' }
  };
}
