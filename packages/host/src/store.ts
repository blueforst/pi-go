import fs from 'node:fs';
import { PiConfigEdits } from './config-files.js';
import os from 'node:os';
import path from 'node:path';
import {
  bytesToBase64Url,
  generateIdentityKeyPair,
  normalizePiProfileEnvelope,
  normalizePiRuntimeProfile,
  normalizeRelayHttpBase,
  randomBytes,
  type IdentityKeyPair,
  type PiProfileEnvelope,
  type PiRuntimeProfile,
  type RelayFleetTrustedDevicesEnvelope,
  type TrustedDeviceSummary,
  type WorkspaceRecord
} from '@pi-go/protocol';

export interface HostConfig {
  identity: IdentityKeyPair;
  hostName: string;
  relayUrl?: string;
  relaySecret?: string;
  listenHost: string;
  listenPort: number;
  ipcSecret: string;
  maxConcurrentWorkers: number;
  piCommand: string;
  titleSummaryModel?: string;
  autoUpdate?: boolean;
  fleetDeviceSync?: boolean;
  updatePublicKeys?: string[];
}

export interface HostPiProfileRecord {
  globalDefaults: PiProfileEnvelope | null;
  overrideEnabled: boolean;
  hostOverride: PiRuntimeProfile | null;
}

function mergeConfig(current: HostConfig, overrides: Partial<HostConfig>): HostConfig {
  // Never forward an existing registration secret to a different Relay.
  if (current.relaySecret && overrides.relayUrl && overrides.relaySecret === undefined &&
      normalizeRelayHttpBase(current.relayUrl || '') !== normalizeRelayHttpBase(overrides.relayUrl)) {
    throw new Error('RELAY_SECRET_REQUIRED: 更换 Relay 时请同时提供新地址和对应的 RELAY_SECRET');
  }
  return { ...current, ...overrides };
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// Only a missing registry is empty. Returning [] or {} for any other
// read failure would let the next mutation silently replace all prior data.
function readRegistry<T>(filePath: string, empty: T, valid: (value: T) => boolean): T {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw new Error(`HOST_STORE_UNREADABLE: 无法读取 ${filePath}，请检查磁盘和权限`, { cause: error });
  }
  try {
    const value = JSON.parse(raw.replace(/^\uFEFF/, '')) as T;
    if (!valid(value)) throw new Error('Invalid registry contents');
    return value;
  } catch (error) {
    throw new Error(`HOST_STORE_INVALID: 数据损坏，请检查或从备份恢复 ${filePath}`, { cause: error });
  }
}

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* keep the original error */ }
    throw error;
  }
}

export interface SessionMetaRecord {
  pinned?: boolean;
  archived?: boolean;
  updatedAt?: string;
}

export class HostStore {
  readonly configDir: string;
  readonly configPath: string;
  readonly devicesPath: string;
  readonly workspacesPath: string;
  readonly sessionMetaPath: string;
  readonly piProfilePath: string;

  constructor(configDir?: string) {
    this.configDir =
      configDir ||
      process.env.PIGO_CONFIG_DIR ||
      path.join(os.homedir(), '.config', 'pi-go');
    this.configPath = path.join(this.configDir, 'config.json');
    this.devicesPath = path.join(this.configDir, 'devices.json');
    this.workspacesPath = path.join(this.configDir, 'workspaces.json');
    this.sessionMetaPath = path.join(this.configDir, 'session-meta.json');
    this.piProfilePath = path.join(this.configDir, 'pi-profile.json');
  }

  readConfig(): HostConfig | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(this.configPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new Error(`HOST_CONFIG_UNREADABLE: 无法读取 ${this.configPath}，请检查文件权限`, { cause: error });
    }
    try {
      const existing = JSON.parse(raw.replace(/^\uFEFF/, '')) as HostConfig;
      const identity = existing?.identity;
      if (![identity?.id, identity?.publicKey, identity?.privateKey].every(nonEmpty)) {
        throw new Error('Missing Host identity');
      }
      return existing;
    } catch {
      throw new Error(`HOST_CONFIG_INVALID: 配置或宿主机身份损坏，请检查或从备份恢复 ${this.configPath}`);
    }
  }

  loadOrCreateConfig(
    overrides?: Partial<
      Pick<
        HostConfig,
        | 'hostName'
        | 'relayUrl'
        | 'relaySecret'
        | 'listenPort'
        | 'listenHost'
        | 'piCommand'
        | 'maxConcurrentWorkers'
        | 'fleetDeviceSync'
      >
    >
  ): HostConfig {
    const existing = this.readConfig();
    if (existing) {
      if (overrides) {
        const merged = mergeConfig(existing, overrides);
        writeJsonAtomic(this.configPath, merged, 0o600);
        return merged;
      }
      return existing;
    }
    const created: HostConfig = {
      identity: generateIdentityKeyPair(),
      hostName: overrides?.hostName || os.hostname(),
      relayUrl: overrides?.relayUrl,
      relaySecret: overrides?.relaySecret,
      listenHost: overrides?.listenHost || '127.0.0.1',
      listenPort: overrides?.listenPort ?? 7788,
      ipcSecret: bytesToBase64Url(randomBytes(24)),
      maxConcurrentWorkers: overrides?.maxConcurrentWorkers ?? 4,
      piCommand: overrides?.piCommand || 'pi',
      ...(overrides?.fleetDeviceSync !== undefined ? { fleetDeviceSync: overrides.fleetDeviceSync } : {})
    };
    // Publish the complete file only if another CLI/daemon did not win first.
    ensureDir(this.configDir);
    const temp = `${this.configPath}.init.${process.pid}.${created.identity.id}`;
    fs.writeFileSync(temp, JSON.stringify(created, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    try {
      fs.linkSync(temp, this.configPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A concurrently starting daemon or CLI published its identity first.
      const winner = this.readConfig();
      if (!winner) throw error;
      if (!overrides) return winner;
      const merged = mergeConfig(winner, overrides);
      this.saveConfig(merged);
      return merged;
    } finally {
      fs.unlinkSync(temp);
    }
    return created;
  }

  saveConfig(cfg: HostConfig): void {
    writeJsonAtomic(this.configPath, cfg, 0o600);
  }

  listDevices(): TrustedDeviceSummary[] {
    return readRegistry<TrustedDeviceSummary[]>(this.devicesPath, [], devices =>
      Array.isArray(devices) && devices.every(d => nonEmpty(d?.id) && nonEmpty(d?.publicKey))
    );
  }

  getDevice(deviceIdOrPubKey: string): TrustedDeviceSummary | undefined {
    return this.listDevices().find((d) => d.id === deviceIdOrPubKey || d.publicKey === deviceIdOrPubKey);
  }

  isDeviceTrusted(publicKey: string): boolean {
    return this.listDevices().some((d) => d.publicKey === publicKey);
  }

  addOrUpdateDevice(dev: Omit<TrustedDeviceSummary, 'addedAt'>): TrustedDeviceSummary {
    if (!nonEmpty(dev.id) || !nonEmpty(dev.publicKey)) throw new Error('Missing device identity');
    const list = this.listDevices();
    const now = new Date().toISOString();
    const idx = list.findIndex((d) => d.publicKey === dev.publicKey || d.id === dev.id);
    if (idx >= 0) {
      const updated: TrustedDeviceSummary = {
        ...list[idx]!,
        ...dev,
        lastSeenAt: now
      };
      list[idx] = updated;
      writeJsonAtomic(this.devicesPath, list, 0o600);
      return updated;
    }
    const created: TrustedDeviceSummary = { ...dev, addedAt: now, lastSeenAt: now };
    list.push(created);
    writeJsonAtomic(this.devicesPath, list, 0o600);
    return created;
  }

  revokeDevice(deviceIdOrPubKey: string): boolean {
    const list = this.listDevices();
    const next = list.filter((d) => d.id !== deviceIdOrPubKey && d.publicKey !== deviceIdOrPubKey);
    if (next.length === list.length) return false;
    writeJsonAtomic(this.devicesPath, next, 0o600);
    return true;
  }

  mergeFleetTrustedDevices(fleet: RelayFleetTrustedDevicesEnvelope): {
    changed: boolean;
    addedPubKeys: string[];
    revokedPubKeys: string[];
  } {
    const list = this.listDevices();
    const parseMs = (iso?: string): number => {
      if (!iso) return 0;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? ms : 0;
    };

    const revokedMap = new Map<string, number>();
    for (const r of fleet.revoked ?? []) {
      if (!nonEmpty(r?.publicKey)) continue;
      revokedMap.set(r.publicKey.trim(), parseMs(r.revokedAt));
    }

    const next: TrustedDeviceSummary[] = [];
    const revokedPubKeys: string[] = [];
    const addedPubKeys: string[] = [];
    let changed = false;

    for (const d of list) {
      const revAt = revokedMap.get(d.publicKey);
      if (revAt !== undefined && parseMs(d.addedAt) <= revAt) {
        revokedPubKeys.push(d.publicKey);
        changed = true;
        continue;
      }
      next.push(d);
    }

    for (const raw of fleet.devices ?? []) {
      if (!nonEmpty(raw?.id) || !nonEmpty(raw?.publicKey)) continue;
      const pk = raw.publicKey.trim();
      const idx = next.findIndex((d) => d.publicKey === pk);
      if (idx < 0) {
        next.push({
          id: raw.id.trim(),
          name: raw.name?.trim() || 'Pi-Go Client',
          platform: raw.platform?.trim() || 'web',
          publicKey: pk,
          addedAt: raw.addedAt || new Date().toISOString(),
          ...(raw.lastSeenAt ? { lastSeenAt: raw.lastSeenAt } : {})
        });
        addedPubKeys.push(pk);
        changed = true;
      } else {
        const cur = next[idx]!;
        if (parseMs(raw.lastSeenAt) > parseMs(cur.lastSeenAt)) {
          next[idx] = {
            ...cur,
            name: raw.name?.trim() || cur.name,
            platform: raw.platform?.trim() || cur.platform,
            lastSeenAt: raw.lastSeenAt
          };
          changed = true;
        }
      }
    }

    if (changed) {
      writeJsonAtomic(this.devicesPath, next, 0o600);
    }
    return { changed, addedPubKeys, revokedPubKeys };
  }

  private canonicalDirPath(dirPath: string): string {
    const resolved = path.resolve(dirPath.replace(/^~(?=\/|$)/, os.homedir()));
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }

  listWorkspaces(): WorkspaceRecord[] {
    const raw = readRegistry<WorkspaceRecord[]>(this.workspacesPath, [], workspaces =>
      Array.isArray(workspaces) && workspaces.every(w => nonEmpty(w?.id) && nonEmpty(w?.path))
    );
    const seen = new Set<string>();
    const out: WorkspaceRecord[] = [];
    for (const w of raw) {
      const key = this.canonicalDirPath(w.path);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(w);
    }
    return out;
  }

  addWorkspaceDetailed(dirPath: string, name?: string): { workspace: WorkspaceRecord; created: boolean } {
    const resolved = path.resolve(dirPath.replace(/^~(?=\/|$)/, os.homedir()));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist: ${resolved}`);
    }
    const canonicalTarget = this.canonicalDirPath(resolved);
    const list = this.listWorkspaces();
    const existing = list.find((w) => this.canonicalDirPath(w.path) === canonicalTarget);
    if (existing) return { workspace: existing, created: false };
    const rec: WorkspaceRecord = {
      id: `ws-${bytesToBase64Url(randomBytes(6))}`,
      name: name?.trim() || path.basename(resolved) || resolved,
      path: resolved,
      createdAt: new Date().toISOString()
    };
    list.push(rec);
    writeJsonAtomic(this.workspacesPath, list, 0o644);
    return { workspace: rec, created: true };
  }

  addWorkspace(dirPath: string, name?: string): WorkspaceRecord {
    return this.addWorkspaceDetailed(dirPath, name).workspace;
  }

  /** Non-destructive rename: changes display name in registry only, never renames folder on disk */
  renameWorkspace(id: string, name: string): WorkspaceRecord {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Workspace name cannot be empty');
    const list = this.listWorkspaces();
    const target = list.find((w) => w.id === id);
    if (!target) throw new Error(`Workspace not found: ${id}`);
    target.name = trimmed;
    writeJsonAtomic(this.workspacesPath, list, 0o644);
    return target;
  }

  /** Non-destructive remove: unbinds from registry only; disk folder and Pi sessions remain intact */
  removeWorkspace(id: string): boolean {
    const list = this.listWorkspaces();
    const next = list.filter((w) => w.id !== id);
    if (next.length === list.length) return false;
    writeJsonAtomic(this.workspacesPath, next, 0o644);
    return true;
  }

  getSessionMetaMap(): Record<string, SessionMetaRecord> {
    return readRegistry<Record<string, SessionMetaRecord>>(this.sessionMetaPath, {}, map =>
      map !== null && typeof map === 'object' && !Array.isArray(map) &&
      Object.values(map).every(meta => meta !== null && typeof meta === 'object' && !Array.isArray(meta) &&
        (meta.pinned === undefined || typeof meta.pinned === 'boolean') &&
        (meta.archived === undefined || typeof meta.archived === 'boolean'))
    );
  }

  setSessionMeta(sessionId: string, patch: { pinned?: boolean; archived?: boolean }): SessionMetaRecord {
    const map = this.getSessionMetaMap();
    const prev = map[sessionId] ?? {};
    const nextArchived = patch.archived !== undefined ? Boolean(patch.archived) : Boolean(prev.archived);
    // Archiving a session clears pinned so restored sessions don't unexpectedly jump to pinned
    const nextPinned = nextArchived
      ? false
      : patch.pinned !== undefined
        ? Boolean(patch.pinned)
        : Boolean(prev.pinned);
    if (!nextPinned && !nextArchived) {
      delete map[sessionId];
      writeJsonAtomic(this.sessionMetaPath, map, 0o644);
      return { pinned: false, archived: false };
    }
    const next: SessionMetaRecord = {
      pinned: nextPinned,
      archived: nextArchived,
      updatedAt: new Date().toISOString()
    };
    map[sessionId] = next;
    writeJsonAtomic(this.sessionMetaPath, map, 0o644);
    return next;
  }

  deleteSessionMeta(sessionId: string): void {
    const map = this.getSessionMetaMap();
    if (!(sessionId in map)) return;
    delete map[sessionId];
    writeJsonAtomic(this.sessionMetaPath, map, 0o644);
  }

  getPiProfileRecord(): HostPiProfileRecord {
    const raw = readRegistry<Record<string, unknown>>(
      this.piProfilePath,
      {},
      (val) => val !== null && typeof val === 'object' && !Array.isArray(val)
    );
    const globalDefaults = raw.globalDefaults ? normalizePiProfileEnvelope(raw.globalDefaults) : null;
    const overrideEnabled = Boolean(raw.overrideEnabled);
    const hostOverride =
      raw.hostOverride && typeof raw.hostOverride === 'object' && !Array.isArray(raw.hostOverride)
        ? normalizePiRuntimeProfile(raw.hostOverride)
        : null;
    return { globalDefaults, overrideEnabled, hostOverride };
  }

  savePiProfileRecord(record: HostPiProfileRecord, edits = new PiConfigEdits()): HostPiProfileRecord {
    const clean: HostPiProfileRecord = {
      globalDefaults: record.globalDefaults ? normalizePiProfileEnvelope(record.globalDefaults) : null,
      overrideEnabled: Boolean(record.overrideEnabled),
      hostOverride: record.hostOverride ? normalizePiRuntimeProfile(record.hostOverride) : null
    };
    Object.assign(edits.edit(this.piProfilePath, 0o644), clean);
    edits.commit();
    return clean;
  }
}
