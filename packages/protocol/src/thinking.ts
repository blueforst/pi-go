/**
 * Pi-compatible thinking level resolution and clamping helpers.
 * Mirrors `@earendil-works/pi-ai/dist/models.js` (`getSupportedThinkingLevels` / `clampThinkingLevel`).
 */

export const EXTENDED_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ThinkingLevel = (typeof EXTENDED_THINKING_LEVELS)[number];

/** Default thinking levels for a reasoning-capable model with no explicit `thinkingLevelMap` overrides. */
export const DEFAULT_REASONING_THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high'
];

export type ThinkingLevelMap = Record<string, string | null>;

/**
 * Returns the canonical ordered list of valid thinking levels from arbitrary input.
 */
export function normalizeThinkingLevels(levels: readonly string[]): ThinkingLevel[] {
  const wanted = new Set(levels);
  return EXTENDED_THINKING_LEVELS.filter((lvl) => wanted.has(lvl));
}

/**
 * Computes the exact thinking levels supported by a Pi model definition.
 * - Non-reasoning models support only `['off']`.
 * - Reasoning models start with `off`, `minimal`, `low`, `medium`, `high`.
 * - Any level mapped to `null` in `thinkingLevelMap` is hidden.
 * - `xhigh` and `max` are only included when explicitly present (non-null, non-undefined) in `thinkingLevelMap`.
 */
export function getSupportedThinkingLevels(model: {
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
}): ThinkingLevel[] {
  if (!model.reasoning) return ['off'];
  const supported = EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
  return supported.length > 0 ? supported : ['off'];
}

/**
 * Clamps a requested thinking level to the nearest valid level supported by a model,
 * matching Pi's `clampThinkingLevel` behavior:
 * 1. Exact match if supported.
 * 2. Nearest higher level in `EXTENDED_THINKING_LEVELS`.
 * 3. Nearest lower level in `EXTENDED_THINKING_LEVELS`.
 * 4. First available level, or `'off'`.
 */
export function clampThinkingLevel(
  availableLevels: readonly string[] | undefined,
  requested?: string
): ThinkingLevel {
  const available = availableLevels && availableLevels.length > 0 ? normalizeThinkingLevels(availableLevels) : [];
  const effective: readonly ThinkingLevel[] = available.length > 0 ? available : ['off'];
  if (requested && (effective as readonly string[]).includes(requested)) {
    return requested as ThinkingLevel;
  }
  const requestedIndex = requested
    ? EXTENDED_THINKING_LEVELS.indexOf(requested as ThinkingLevel)
    : -1;
  if (requestedIndex === -1) {
    return effective[0] ?? 'off';
  }
  for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
    const candidate = EXTENDED_THINKING_LEVELS[i]!;
    if (effective.includes(candidate)) return candidate;
  }
  for (let i = requestedIndex - 1; i >= 0; i--) {
    const candidate = EXTENDED_THINKING_LEVELS[i]!;
    if (effective.includes(candidate)) return candidate;
  }
  return effective[0] ?? 'off';
}
