import os from 'node:os';
import path from 'node:path';
import { readPiObject } from './config-files.js';

// Resolve once in the Host. Each Pi process starts in a different workspace.
function absoluteDir(value: string): string {
  return path.resolve(/^~(?:[\\/]|$)/.test(value) ? path.join(os.homedir(), value.slice(2)) : value);
}

export function piAgentDir(explicit?: string): string {
  return absoluteDir(explicit || process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || '~/.pi/agent');
}

export function piSessionStorage(explicit?: string, agent = piAgentDir()) {
  const root = explicit || process.env.PI_SESSIONS_DIR;
  if (root) return { directory: absoluteDir(root), flat: false };

  // Pi's own custom session directory is flat. Its default and the existing
  // Pi-Go override group files by workspace. Keep reading both layouts.
  let custom: unknown = process.env.PI_CODING_AGENT_SESSION_DIR;
  if (!custom) {
    try {
      custom = readPiObject<{ sessionDir?: unknown }>(path.join(agent, 'settings.json')).sessionDir;
    } catch {
      // The settings page reports malformed files. Keep the Host reachable
      // and stay within this profile while the configuration is repaired.
    }
  }
  if (typeof custom === 'string' && custom.trim() && !custom.includes('\0')) {
    return { directory: absoluteDir(custom), flat: true };
  }
  return { directory: path.join(agent, 'sessions'), flat: false };
}
