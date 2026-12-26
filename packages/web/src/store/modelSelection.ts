import { clampThinkingLevel, type PiModelEntry, type PiProviderEntry } from '@pi-go/protocol';

export const THINKING_LABELS: Record<string, string> = {
  off: '关',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大'
};

export function resolveModelEntry(
  providers: PiProviderEntry[],
  rawModel?: string
): { key: string; model: PiModelEntry } | null {
  const clean = rawModel?.trim();
  if (!clean) return null;
  if (clean.includes('/')) {
    const slash = clean.indexOf('/');
    const provId = clean.slice(0, slash);
    const modelId = clean.slice(slash + 1);
    const prov = providers.find((p) => p.id === provId);
    const model = prov?.models.find((m) => m.id === modelId);
    if (prov && model) return { key: `${prov.id}/${model.id}`, model };
  }
  // Fallback: match bare modelId (preferring configured + pinned models)
  let fallback: { key: string; model: PiModelEntry } | null = null;
  for (const prov of providers) {
    for (const model of prov.models) {
      if (model.id !== clean) continue;
      const hit = { key: `${prov.id}/${model.id}`, model };
      if (prov.authType !== 'none' && model.pinned) return hit;
      if (!fallback || (prov.authType !== 'none' && !fallback.model.pinned)) {
        fallback = hit;
      }
    }
  }
  return fallback;
}

export function formatModelWithThinking(
  providers: PiProviderEntry[],
  modelKey: string,
  thinkingLevel?: string
): string {
  const entry = resolveModelEntry(providers, modelKey);
  if (!entry) {
    return thinkingLevel && thinkingLevel !== 'off'
      ? `${modelKey} · ${THINKING_LABELS[thinkingLevel] || thinkingLevel}`
      : modelKey;
  }
  const lvls = entry.model.thinkingLevels && entry.model.thinkingLevels.length > 0
    ? entry.model.thinkingLevels
    : ['off'];
  const clamped = clampThinkingLevel(lvls, thinkingLevel);
  const showT = lvls.length > 1 || lvls[0] !== 'off';
  const name = entry.model.shortName || entry.model.name;
  return showT ? `${name} · ${THINKING_LABELS[clamped] || clamped}` : name;
}

export function enabledKeys(providers: PiProviderEntry[]): string[] {
  return providers.flatMap(p => p.models.filter(m => m.pinned).map(m => `${p.id}/${m.id}`));
}

/** The first configured pin is a fallback for a new composer. It is not a
 * persisted Pi default and should never disable the explicit Save action. */
export function initialComposerModel(
  providers: PiProviderEntry[], defaultModel?: string, previousModel?: string
): string {
  if (defaultModel) return defaultModel;
  for (const provider of providers) {
    if (provider.authType === 'none') continue;
    const first = provider.models.find(model => model.pinned);
    if (first) return provider.id + '/' + first.id;
  }
  return resolveModelEntry(providers, previousModel)?.key ?? '';
}
