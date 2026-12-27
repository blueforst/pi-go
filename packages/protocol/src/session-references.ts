/** Explicit mentions survive draft restore, queuing and editing. A raw ID in a
 * log or ordinary text never authorizes a reference on its own. */
export interface SessionReference {
  sessionId: string;
  /** One-based turn to start at. Omit to read the most recent turns. */
  firstTurn?: number;
}

export const MAX_SESSION_REFERENCES = 3;
export const REFERENCE_TURNS = 24;
export const REFERENCE_CHARACTERS = 24_000;

export function sessionMention({ sessionId, firstTurn }: SessionReference): string {
  return '@会话(' + sessionId + (firstTurn ? '#' + firstTurn : '') + ')';
}

export function sessionReferences(text: string): SessionReference[] {
  if (!text.includes('@会话(')) return [];
  const found = new Map<string, SessionReference>();
  for (const match of text.matchAll(/@会话\(([\w-][\w.-]{0,127})(?:#([1-9]\d{0,7}))?\)/g)) {
    found.set(match[0], { sessionId: match[1]!, ...(match[2] ? { firstTurn: Number(match[2]) } : {}) });
    // The extra match lets both the client and Host reject oversized requests.
    if (found.size > MAX_SESSION_REFERENCES) break;
  }
  return [...found.values()];
}
