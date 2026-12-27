import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPiSpawnArgs, PI_BUILTIN_TOOL_NAMES, type PiBuiltinToolName, type PiRuntimeProfile
} from '@pi-go/protocol';
import { readPiObject } from './config-files.js';

export function selectBuiltinTools(entries: unknown[], inherited: readonly PiBuiltinToolName[]): PiBuiltinToolName[] {
  const names = entries.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  if (!names.length) return [];
  const plain = names.filter(e => !e.startsWith('+') && !e.startsWith('-'));
  const active = new Set<string>(plain.length ? plain : inherited);
  for (const name of names) {
    if (name.startsWith('+')) active.add(name.slice(1));
    else if (name.startsWith('-')) active.delete(name.slice(1));
  }
  return PI_BUILTIN_TOOL_NAMES.filter(t => active.has(t));
}

function projectTools(cwd: string): unknown[] | undefined {
  const file = path.join(cwd, '.pi', 'settings.json');
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > 1024 * 1024) return [];
    const { defaultTools } = readPiObject<{ defaultTools?: unknown }>(file);
    return defaultTools === undefined || Array.isArray(defaultTools) ? defaultTools : [];
  } catch {
    // An unreadable project configuration must not broaden tool access.
    return [];
  }
}

export function workerSpawnArgs(profile: PiRuntimeProfile, cwd: string, applySavedTools: boolean): string[] {
  const args = buildPiSpawnArgs(profile);
  if (!profile.toolsEnabled) return args;

  // Project settings can narrow an explicit Host selection. Never forward
  // arbitrary values from a workspace as CLI arguments.
  const project = applySavedTools ? projectTools(cwd) : undefined;
  const tools = project
    ? selectBuiltinTools(project, profile.enabledTools).filter(t => profile.enabledTools.includes(t))
    : profile.enabledTools;
  const readSession = profile.extensionsEnabled && tools.includes('read') && !project?.includes('-read_session') &&
    !profile.excludeTools.includes('read') && !profile.excludeTools.includes('read_session');

  if (applySavedTools) {
    // Plain --tools lists would disable third-party extensions. Modifiers
    // change only the selected built-ins and Pi-Go's own session reader.
    const modifiers = PI_BUILTIN_TOOL_NAMES.map(t => (tools.includes(t) ? '+' : '-') + t);
    if (readSession) modifiers.push('+read_session');
    args.push('--tools', modifiers.join(','));
  }
  if (readSession) {
    const file = import.meta.url.endsWith('.ts') ? './read-session-extension.ts' : './read-session-extension.js';
    args.push('--extension', fileURLToPath(new URL(file, import.meta.url)));
  }
  return args;
}
