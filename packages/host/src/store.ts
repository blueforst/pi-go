import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bytesToBase64Url,
  generateIdentityKeyPair,
  randomBytes,
  type IdentityKeyPair,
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
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, filePath);
}

export class HostStore {
  readonly configDir: string;
  readonly configPath: string;
  readonly devicesPath: string;
  readonly workspacesPath: string;

  constructor(configDir?: string) {
    this.configDir =
      configDir ||
      process.env.PIGO_CONFIG_DIR ||
      path.join(os.homedir(), '.config', 'pi-go');
    this.configPath = path.join(this.configDir, 'config.json');
    this.devicesPath = path.join(this.configDir, 'devices.json');
    this.workspacesPath = path.join(this.configDir, 'workspaces.json');
  }

  loadOrCreateConfig(overrides?: Partial<Pick<HostConfig, 'hostName' | 'relayUrl' | 'relaySecret' | 'listenPort' | 'listenHost' | 'piCommand'>>): HostConfig {
    const existing = readJson<HostConfig | null>(this.configPath, null);
    if (existing && existing.identity?.publicKey && existing.identity?.privateKey) {
      if (overrides) {
        const merged: HostConfig = { ...existing, ...overrides };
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
      maxConcurrentWorkers: 4,
      piCommand: overrides?.piCommand || 'pi'
    };
    writeJsonAtomic(this.configPath, created, 0o600);
    return created;
  }

  saveConfig(cfg: HostConfig): void {
    writeJsonAtomic(this.configPath, cfg, 0o600);
  }

  listDevices(): TrustedDeviceSummary[] {
    return readJson<TrustedDeviceSummary[]>(this.devicesPath, []);
  }

  isDeviceTrusted(publicKey: string): boolean {
    return this.listDevices().some((d) => d.publicKey === publicKey);
  }

  addOrUpdateDevice(dev: Omit<TrustedDeviceSummary, 'addedAt'>): TrustedDeviceSummary {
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

  listWorkspaces(): WorkspaceRecord[] {
    return readJson<WorkspaceRecord[]>(this.workspacesPath, []);
  }

  addWorkspace(dirPath: string, name?: string): WorkspaceRecord {
    const resolved = path.resolve(dirPath.replace(/^~(?=\/|$)/, os.homedir()));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist: ${resolved}`);
    }
    const list = this.listWorkspaces();
    const existing = list.find((w) => path.resolve(w.path) === resolved);
    if (existing) return existing;
    const rec: WorkspaceRecord = {
      id: `ws-${bytesToBase64Url(randomBytes(6))}`,
      name: name?.trim() || path.basename(resolved) || resolved,
      path: resolved,
      createdAt: new Date().toISOString()
    };
    list.push(rec);
    writeJsonAtomic(this.workspacesPath, list, 0o644);
    return rec;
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
}
