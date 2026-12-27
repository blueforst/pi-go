import type { OverviewCardSlot } from './plugins';

/**
 * Resolves the active ordered overview widget list by combining:
 * 1. User's saved custom ordering (`savedIds`), filtered to widgets currently available.
 * 2. Any newly registered plugin widgets with `defaultEnabled !== false` that the user has not dismissed.
 */
export function resolveOrderedOverviewWidgets(
  allWidgets: OverviewCardSlot[],
  savedIds: string[],
  dismissedIds: string[]
): { active: OverviewCardSlot[]; available: OverviewCardSlot[] } {
  const byId = new Map(allWidgets.map((w) => [w.id, w]));
  const dismissedSet = new Set(dismissedIds);
  const active: OverviewCardSlot[] = [];
  const seen = new Set<string>();

  for (const id of savedIds) {
    const w = byId.get(id);
    if (w && !seen.has(id)) {
      active.push(w);
      seen.add(id);
    }
  }

  // Auto-surface newly added default-enabled widgets (builtin or plugin) unless explicitly dismissed
  for (const w of allWidgets) {
    if (w.defaultEnabled !== false && !seen.has(w.id) && !dismissedSet.has(w.id)) {
      active.push(w);
      seen.add(w.id);
    }
  }

  const available = allWidgets.filter((w) => !seen.has(w.id));
  return { active, available };
}
