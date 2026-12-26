import { isLocalHostRoute, relayAddress } from '../lib/connectionAddress';
import type { SavedPairedHost } from './types';

const PAIRED_HOSTS_KEY = 'pigo_paired_hosts_v1';
export const OVERVIEW_WIDGETS_KEY = 'pigo_overview_widgets_v1';
export const OVERVIEW_DISMISSED_KEY = 'pigo_overview_dismissed_v1';
const ENABLED_PLUGINS_KEY = 'pigo_enabled_plugins_v1';

const DEFAULT_ENABLED_PLUGINS: Record<string, boolean> = {
  trajectory: true,
  context: true,
  changes: true,
  files: true,
  tree: true,
  usage: true,
  magicContext: false
};

export function loadEnabledPlugins(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(ENABLED_PLUGINS_KEY);
    if (!raw) return { ...DEFAULT_ENABLED_PLUGINS };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_ENABLED_PLUGINS };
    const flags = Object.entries(parsed).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');
    return { ...DEFAULT_ENABLED_PLUGINS, ...Object.fromEntries(flags) };
  } catch {
    return { ...DEFAULT_ENABLED_PLUGINS };
  }
}

export function hasSavedPluginPref(key: string): boolean {
  try {
    const raw = localStorage.getItem(ENABLED_PLUGINS_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return Boolean(parsed && !Array.isArray(parsed) && typeof parsed[key] === 'boolean');
  } catch {
    return false;
  }
}

export function saveEnabledPlugins(map: Record<string, boolean>): void {
  try {
    localStorage.setItem(ENABLED_PLUGINS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export function loadNum(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

export function loadStrArray(key: string, fallback: string[]): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    return parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    return fallback;
  }
}

export function saveStrArray(key: string, arr: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(arr));
  } catch {
    // ignore storage quota errors
  }
}

function readHostRecords(): unknown[] {
  const raw = localStorage.getItem(PAIRED_HOSTS_KEY);
  if (raw === null) return [];
  const records: unknown = JSON.parse(raw);
  if (!Array.isArray(records)) throw new Error('Invalid saved host list');
  return records;
}

function isHostRecord(value: unknown): value is Partial<SavedPairedHost> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function loadSavedHosts(): SavedPairedHost[] {
  try {
    const hosts: SavedPairedHost[] = [];
    const seen = new Set<string>();
    for (const record of readHostRecords()) {
      if (!isHostRecord(record)) continue;
      const { hostId, hostName, hostSignPub, relayUrl } = record;
      if (typeof hostId !== 'string' || !hostId.trim() || seen.has(hostId)) continue;
      if (typeof hostSignPub !== 'string' || !hostSignPub.trim()) continue;
      if (typeof relayUrl !== 'string' || !(isLocalHostRoute(relayUrl) || relayAddress(relayUrl))) continue;
      const name = typeof hostName === 'string' && hostName.trim() ? hostName : hostId;
      hosts.push({ hostId, hostName: name, hostSignPub, relayUrl });
      seen.add(hostId);
    }
    return hosts;
  } catch {
    return [];
  }
}

export function savePairedHost(entry: SavedPairedHost, discovered = false): boolean {
  try {
    // Do not rewrite unreadable storage as a new single-host list. Preserve
    // unknown fields and unrelated records even if this client skips them.
    const saved = readHostRecords();
    const matches = (item: unknown) => isHostRecord(item) && item.hostId === entry.hostId;
    const previous = saved.find(matches);
    if (discovered && previous) return false;
    const updated = isHostRecord(previous) ? { ...previous, ...entry } : entry;
    const next = discovered ? [...saved, entry] : [updated, ...saved.filter(item => !matches(item))];
    localStorage.setItem(PAIRED_HOSTS_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}
