import fs from 'node:fs';
import path from 'node:path';
import { sanitizeUpdateReleaseId } from '@pi-go/protocol';
import { parseRegistry, writeJsonAtomic } from './json-registry.js';

export interface HostReleaseSlot {
  releaseId: string;
  version: string;
  buildId: string;
  /** Relative path from `<releasesDir>/<releaseId>` to CLI entry (e.g. `packages/host/dist/cli.js`) */
  entryPath: string;
  installedAt: string;
  sha256: string;
}

export interface HostReleaseState {
  active?: HostReleaseSlot;
  previous?: HostReleaseSlot;
  pending?: HostReleaseSlot;
  bootAttempt: number;
  rollbackFrom?: string;
  updatedAt: string;
}

export function sanitizeReleaseId(version: string, buildId: string): string {
  return sanitizeUpdateReleaseId(version, buildId);
}

function validSlot(slot: HostReleaseSlot): boolean {
  return typeof slot?.version === 'string' && !!slot.version &&
    typeof slot.buildId === 'string' && !!slot.buildId &&
    slot.releaseId === sanitizeReleaseId(slot.version, slot.buildId) &&
    typeof slot.entryPath === 'string' && !!slot.entryPath &&
    !slot.entryPath.includes(':') && slot.entryPath.split(/[\\/]/).every(p => p && p !== '..' && p !== '.') &&
    typeof slot.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(slot.sha256) &&
    typeof slot.installedAt === 'string' && Number.isFinite(Date.parse(slot.installedAt));
}

function validState(state: HostReleaseState): boolean {
  return Number.isSafeInteger(state?.bootAttempt) && state.bootAttempt >= 0 &&
    typeof state.updatedAt === 'string' &&
    (state.rollbackFrom === undefined || typeof state.rollbackFrom === 'string') &&
    [state.active, state.previous, state.pending].every(s => s === undefined || validSlot(s));
}

function emptyState(): HostReleaseState {
  return { bootAttempt: 0, updatedAt: new Date().toISOString() };
}

function readSmallJson(file: string): string {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024) throw new Error('Invalid release metadata');
  return fs.readFileSync(file, 'utf8');
}

export class ReleaseStateManager {
  readonly releasesDir: string;
  readonly statePath: string;

  constructor(configDir: string) {
    this.releasesDir = path.join(configDir, 'releases');
    this.statePath = path.join(this.releasesDir, 'state.json');
  }

  // The supervisor can still serve the builtin Host with damaged metadata.
  // Updates must not mistake that fallback for a fresh installation.
  load(): HostReleaseState & { readError?: string } {
    try {
      return this.loadForUpdate();
    } catch {
      return { ...emptyState(), readError: '无法读取 releases/state.json，已暂停 Host 更新，请检查文件权限或从备份恢复' };
    }
  }

  loadForUpdate(): HostReleaseState {
    try {
      const raw = readSmallJson(this.statePath);
      return parseRegistry(this.statePath, raw, emptyState(), validState);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState();
      throw new Error('无法读取 releases/state.json，已保留现有版本', { cause: error });
    }
  }

  save(state: HostReleaseState): void {
    this.loadForUpdate();
    if (!validState(state)) throw new Error('无效的 Host 更新状态');
    writeJsonAtomic(this.statePath, { ...state, updatedAt: new Date().toISOString() });
  }

  getSlotDir(releaseId: string): string {
    if (!/^[a-zA-Z0-9_.-]+$/.test(releaseId) || releaseId === '.' || releaseId === '..') {
      throw new Error('无效的 Host 版本目录');
    }
    return path.join(this.releasesDir, releaseId);
  }

  resolveEntryPath(slot: HostReleaseSlot): string {
    const slotDir = path.resolve(this.getSlotDir(slot.releaseId));
    const entry = path.resolve(slotDir, slot.entryPath);
    if (!entry.startsWith(slotDir + path.sep)) {
      throw new Error(`Invalid entryPath outside release directory: ${slot.entryPath}`);
    }
    return entry;
  }

  installed(releaseId: string): HostReleaseSlot | undefined {
    const dir = this.getSlotDir(releaseId);
    try {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
      const slot = JSON.parse(readSmallJson(path.join(dir, 'release.json'))) as HostReleaseSlot;
      if (validSlot(slot) && slot.releaseId === releaseId) return slot;
    } catch {
      // Incomplete metadata cannot establish ownership of the directory.
    }
    return undefined;
  }

  isInstalled(slot: HostReleaseSlot): boolean {
    const current = this.installed(slot.releaseId);
    if (!current || current.sha256 !== slot.sha256 || current.entryPath !== slot.entryPath ||
        current.version !== slot.version || current.buildId !== slot.buildId) return false;
    try {
      return fs.lstatSync(this.resolveEntryPath(slot)).isFile();
    } catch {
      return false;
    }
  }

  pruneOldReleases(keepIds: Set<string>): void {
    try {
      const state = this.loadForUpdate();
      const keep = new Set(keepIds);
      for (const slot of [state.active, state.previous, state.pending]) {
        if (slot) keep.add(slot.releaseId);
      }
      for (const entry of fs.readdirSync(this.releasesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.staging-') || keep.has(entry.name)) continue;
        try {
          if (this.installed(entry.name)) {
            fs.rmSync(this.getSlotDir(entry.name), { recursive: true, force: true });
          }
        } catch {
          // ignore cleanup failure
        }
      }
    } catch {
      // ignore
    }
  }
}
