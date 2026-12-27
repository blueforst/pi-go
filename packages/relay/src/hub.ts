import fs from 'node:fs';
import path from 'node:path';
import {
  bytesToBase64Url,
  isNewerVersion,
  isValidPiPackageSpec,
  normalizePiProfileEnvelope,
  normalizePiRuntimeProfile,
  randomBytes,
  sanitizeUpdateReleaseId,
  type HostHubTelemetry,
  type PiProfileEnvelope,
  type PiRuntimeProfile,
  type RelayFleetTrustedDevicesEnvelope,
  type RelayHostUpdateMode,
  type RelayHubCommand,
  type RelayHubCommandResult,
  type RelayHubHostInfo,
  type RelayHubPolicy,
  type RelayHubRolloutStatus,
  type RelayRolloutStrategy,
  type RevokedDeviceTombstone,
  type TrustedDeviceSummary
} from '@pi-go/protocol';
import type { UpdateSummaryEntry } from './updates.js';

const IN_FLIGHT_TIMEOUT_MS = 5 * 60 * 1000;
const PI_AUTO_SYNC_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_REVOKED_TOMBSTONES = 500;

export interface RelayHubPolicyPatch {
  hostUpdateMode?: RelayHostUpdateMode;
  rolloutStrategy?: RelayRolloutStrategy;
  pauseOnRollback?: boolean;
  piTargetSpec?: string | null;
  piAutoUpdate?: boolean;
  fleetDeviceSync?: boolean;
  clearCircuitBreaker?: boolean;
}

export interface HubHostView {
  hostId: string;
  hostName: string;
  hostSignPub: string;
  online: boolean;
  connectedAt: string;
  lastSeenAt: string;
  allowedClientsCount: number;
  telemetry?: HostHubTelemetry;
}

export interface HubDispatchIntent {
  hostId: string;
  command: RelayHubCommand;
}

interface PendingHubCommand {
  commandId: string;
  hostId: string;
  hostName: string;
  resolve: (result: RelayHubCommandResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface InternalRollout {
  targetReleaseId: string;
  targetVersion: string;
  targetBuildId: string;
  targetSha256?: string;
  strategy: RelayRolloutStrategy;
  inFlight: Map<string, { startedAt: number; lastProgress: number; automatic: boolean }>;
  reportedRollbacks: Set<string>;
  completedHostIds: Set<string>;
  failedHostIds: Set<string>;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function defaultPolicy(): RelayHubPolicy {
  return {
    hostUpdateMode: 'auto',
    rolloutStrategy: 'rolling',
    pauseOnRollback: true,
    piAutoUpdate: false,
    fleetDeviceSync: true,
    updatedAt: new Date().toISOString()
  };
}

function parseIsoMs(iso?: string): number {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function sanitizeTrustedDevice(raw: unknown): TrustedDeviceSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<TrustedDeviceSummary>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  const publicKey = typeof r.publicKey === 'string' ? r.publicKey.trim() : '';
  if (!id || !publicKey) return null;
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 120) : 'Pi-Go Client';
  const platform = typeof r.platform === 'string' && r.platform.trim() ? r.platform.trim().slice(0, 48) : 'web';
  const addedAt =
    typeof r.addedAt === 'string' && Number.isFinite(Date.parse(r.addedAt))
      ? r.addedAt
      : new Date().toISOString();
  const lastSeenAt =
    typeof r.lastSeenAt === 'string' && Number.isFinite(Date.parse(r.lastSeenAt)) ? r.lastSeenAt : undefined;
  return {
    id,
    name,
    platform,
    publicKey,
    addedAt,
    ...(lastSeenAt ? { lastSeenAt } : {})
  };
}

function emptyFleetTrustedDevices(): RelayFleetTrustedDevicesEnvelope {
  return {
    devices: [],
    revoked: [],
    revision: 0,
    updatedAt: ''
  };
}

function isValidUpdateMode(v: unknown): v is RelayHostUpdateMode {
  return v === 'auto' || v === 'manual' || v === 'paused';
}

function isValidRolloutStrategy(v: unknown): v is RelayRolloutStrategy {
  return v === 'rolling' || v === 'parallel';
}

function extractPinnedPiVersion(spec: string): string | null {
  const trimmed = spec.trim();
  const atIdx = trimmed.indexOf('@', 1);
  if (atIdx < 0) return null;
  const tag = trimmed.slice(atIdx + 1).trim();
  if (!tag || tag === 'latest' || tag === 'next' || tag === 'beta' || tag === 'canary') return null;
  return tag.replace(/^v/i, '');
}

/**
 * Centralized Host Control Hub running inside Pi-Go Relay.
 *
 * Manages persisted fleet update policy, global default Pi profile sync,
 * rolling/parallel Host update scheduling, rollback circuit-breaking,
 * Pi kernel fleet synchronization, and request/response tracking for
 * admin commands dispatched over `/ws/host`.
 */
export class RelayHostHub {
  readonly policyPath?: string;
  readonly piDefaultsPath?: string;
  readonly trustedDevicesPath?: string;
  private policy: RelayHubPolicy;
  private policyLoadFailed = false;
  private piDefaults: PiProfileEnvelope | null = null;
  private piDefaultsLoadFailed = false;
  private fleetDevices: RelayFleetTrustedDevicesEnvelope;
  private fleetDevicesLoadFailed = false;
  private rollout: InternalRollout | null = null;
  private readonly pendingCommands = new Map<string, PendingHubCommand>();
  private readonly piSyncAttemptedAt = new Map<string, number>();

  constructor(opts: { dataDir?: string; updatesDir?: string } = {}) {
    const baseDir = opts.dataDir
      ? path.resolve(opts.dataDir)
      : opts.updatesDir
        ? path.join(path.resolve(opts.updatesDir), '.hub')
        : undefined;
    this.policyPath = baseDir ? path.join(baseDir, 'policy.json') : undefined;
    this.piDefaultsPath = baseDir ? path.join(baseDir, 'pi-defaults.json') : undefined;
    this.trustedDevicesPath = baseDir ? path.join(baseDir, 'trusted-devices.json') : undefined;
    this.policy = this.loadPolicy();
    this.piDefaults = this.loadPiDefaults();
    this.fleetDevices = this.loadFleetTrustedDevices();
  }

  private loadFleetTrustedDevices(): RelayFleetTrustedDevicesEnvelope {
    if (!this.trustedDevicesPath) return emptyFleetTrustedDevices();
    try {
      const raw = JSON.parse(fs.readFileSync(this.trustedDevicesPath, 'utf8')) as Partial<RelayFleetTrustedDevicesEnvelope>;
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.devices) || !Array.isArray(raw.revoked)) {
        throw new Error('Invalid persisted trusted-devices.json');
      }
      const devices: TrustedDeviceSummary[] = [];
      const seenPub = new Set<string>();
      for (const item of raw.devices) {
        const clean = sanitizeTrustedDevice(item);
        if (!clean || seenPub.has(clean.publicKey)) continue;
        seenPub.add(clean.publicKey);
        devices.push(clean);
      }
      const revoked: RevokedDeviceTombstone[] = [];
      const seenRevoked = new Set<string>();
      for (const item of raw.revoked) {
        if (!item || typeof item !== 'object') continue;
        const pk = typeof item.publicKey === 'string' ? item.publicKey.trim() : '';
        const at = typeof item.revokedAt === 'string' && Number.isFinite(Date.parse(item.revokedAt)) ? item.revokedAt : '';
        if (!pk || !at || seenRevoked.has(pk) || seenPub.has(pk)) continue;
        seenRevoked.add(pk);
        revoked.push({
          publicKey: pk,
          revokedAt: at,
          ...(typeof item.revokedByHostId === 'string' && item.revokedByHostId.trim()
            ? { revokedByHostId: item.revokedByHostId.trim() }
            : {})
        });
      }
      return {
        devices,
        revoked: revoked.slice(-MAX_REVOKED_TOMBSTONES),
        revision: typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0 ? Math.floor(raw.revision) : 0,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
        ...(typeof raw.updatedByHostId === 'string' && raw.updatedByHostId.trim()
          ? { updatedByHostId: raw.updatedByHostId.trim() }
          : {}),
        ...(typeof raw.updatedByHostName === 'string' && raw.updatedByHostName.trim()
          ? { updatedByHostName: raw.updatedByHostName.trim() }
          : {})
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyFleetTrustedDevices();
      this.fleetDevicesLoadFailed = true;
      console.error(`[pi-go-relay] HUB_TRUSTED_DEVICES_UNAVAILABLE: ${this.trustedDevicesPath}`, err);
      return emptyFleetTrustedDevices();
    }
  }

  getFleetTrustedDevices(): RelayFleetTrustedDevicesEnvelope {
    return {
      ...this.fleetDevices,
      devices: this.fleetDevices.devices.map((d) => ({ ...d })),
      revoked: this.fleetDevices.revoked.map((r) => ({ ...r }))
    };
  }

  hasFleetTrustedData(): boolean {
    return this.fleetDevices.devices.length > 0 || this.fleetDevices.revoked.length > 0;
  }

  mergeHostTrustedDevices(input: {
    devices: TrustedDeviceSummary[];
    hostId?: string;
    hostName?: string;
  }): { fleet: RelayFleetTrustedDevicesEnvelope; changed: boolean } {
    if (this.fleetDevicesLoadFailed || !Array.isArray(input.devices) || input.devices.length === 0) {
      return { fleet: this.getFleetTrustedDevices(), changed: false };
    }
    const nextDevices = this.fleetDevices.devices.map((d) => ({ ...d }));
    const nextRevoked = this.fleetDevices.revoked.map((r) => ({ ...r }));
    let changed = false;

    for (const rawItem of input.devices) {
      const dev = sanitizeTrustedDevice(rawItem);
      if (!dev) continue;
      const revIdx = nextRevoked.findIndex((r) => r.publicKey === dev.publicKey);
      if (revIdx >= 0) {
        // Offline host must not resurrect a revoked device unless explicitly re-paired strictly after revocation.
        if (parseIsoMs(dev.addedAt) <= parseIsoMs(nextRevoked[revIdx]!.revokedAt)) {
          continue;
        }
        nextRevoked.splice(revIdx, 1);
        changed = true;
      }
      const existingIdx = nextDevices.findIndex((d) => d.publicKey === dev.publicKey);
      if (existingIdx < 0) {
        nextDevices.push(dev);
        changed = true;
      } else {
        const cur = nextDevices[existingIdx]!;
        if (parseIsoMs(dev.lastSeenAt) > parseIsoMs(cur.lastSeenAt)) {
          nextDevices[existingIdx] = {
            ...cur,
            name: dev.name || cur.name,
            platform: dev.platform || cur.platform,
            lastSeenAt: dev.lastSeenAt
          };
          changed = true;
        }
      }
    }

    if (changed) {
      const next: RelayFleetTrustedDevicesEnvelope = {
        devices: nextDevices,
        revoked: nextRevoked.slice(-MAX_REVOKED_TOMBSTONES),
        revision: this.fleetDevices.revision + 1,
        updatedAt: new Date().toISOString(),
        ...(input.hostId?.trim() ? { updatedByHostId: input.hostId.trim() } : {}),
        ...(input.hostName?.trim() ? { updatedByHostName: input.hostName.trim() } : {})
      };
      if (this.trustedDevicesPath) writeJsonAtomic(this.trustedDevicesPath, next);
      this.fleetDevices = next;
    }

    return { fleet: this.getFleetTrustedDevices(), changed };
  }

  upsertFleetTrustedDevice(input: {
    device: TrustedDeviceSummary;
    hostId?: string;
    hostName?: string;
  }): RelayFleetTrustedDevicesEnvelope {
    if (this.fleetDevicesLoadFailed) {
      throw new Error('HUB_TRUSTED_DEVICES_UNAVAILABLE: 请检查或恢复 trusted-devices.json 后重启 Relay');
    }
    const clean = sanitizeTrustedDevice(input.device);
    if (!clean) {
      throw new Error('Invalid trusted device payload');
    }
    const nextDevices = this.fleetDevices.devices.filter((d) => d.publicKey !== clean.publicKey);
    nextDevices.push(clean);
    const nextRevoked = this.fleetDevices.revoked.filter((r) => r.publicKey !== clean.publicKey);
    const next: RelayFleetTrustedDevicesEnvelope = {
      devices: nextDevices,
      revoked: nextRevoked,
      revision: this.fleetDevices.revision + 1,
      updatedAt: new Date().toISOString(),
      ...(input.hostId?.trim() ? { updatedByHostId: input.hostId.trim() } : {}),
      ...(input.hostName?.trim() ? { updatedByHostName: input.hostName.trim() } : {})
    };
    if (this.trustedDevicesPath) writeJsonAtomic(this.trustedDevicesPath, next);
    this.fleetDevices = next;
    return this.getFleetTrustedDevices();
  }

  revokeFleetTrustedDevice(input: {
    publicKey: string;
    revokedAt?: string;
    hostId?: string;
    hostName?: string;
  }): RelayFleetTrustedDevicesEnvelope {
    if (this.fleetDevicesLoadFailed) {
      throw new Error('HUB_TRUSTED_DEVICES_UNAVAILABLE: 请检查或恢复 trusted-devices.json 后重启 Relay');
    }
    const pk = typeof input.publicKey === 'string' ? input.publicKey.trim() : '';
    if (!pk) {
      throw new Error('Missing device publicKey to revoke');
    }
    const queuedAt = parseIsoMs(input.revokedAt);
    // A retry can arrive after either an acknowledgement was lost or a
    // newer pairing was approved on a different Host.
    if (queuedAt && (
      this.fleetDevices.revoked.some(r => r.publicKey === pk && parseIsoMs(r.revokedAt) >= queuedAt) ||
      this.fleetDevices.devices.some(d => d.publicKey === pk && parseIsoMs(d.addedAt) > queuedAt)
    )) return this.getFleetTrustedDevices();
    const now = new Date().toISOString();
    const nextDevices = this.fleetDevices.devices.filter((d) => d.publicKey !== pk);
    const nextRevoked = this.fleetDevices.revoked.filter((r) => r.publicKey !== pk);
    nextRevoked.push({
      publicKey: pk,
      revokedAt: queuedAt ? new Date(queuedAt).toISOString() : now,
      ...(input.hostId?.trim() ? { revokedByHostId: input.hostId.trim() } : {})
    });
    const next: RelayFleetTrustedDevicesEnvelope = {
      devices: nextDevices,
      revoked: nextRevoked.slice(-MAX_REVOKED_TOMBSTONES),
      revision: this.fleetDevices.revision + 1,
      updatedAt: now,
      ...(input.hostId?.trim() ? { updatedByHostId: input.hostId.trim() } : {}),
      ...(input.hostName?.trim() ? { updatedByHostName: input.hostName.trim() } : {})
    };
    if (this.trustedDevicesPath) writeJsonAtomic(this.trustedDevicesPath, next);
    this.fleetDevices = next;
    return this.getFleetTrustedDevices();
  }

  private loadPiDefaults(): PiProfileEnvelope | null {
    if (!this.piDefaultsPath) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.piDefaultsPath, 'utf8')) as unknown;
      const env = normalizePiProfileEnvelope(raw);
      if (!env) throw new Error('Invalid persisted pi-defaults.json');
      return env;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      this.piDefaultsLoadFailed = true;
      console.error(`[pi-go-relay] HUB_PI_DEFAULTS_UNAVAILABLE: ${this.piDefaultsPath}`, err);
      return null;
    }
  }

  getPiDefaults(): PiProfileEnvelope | null {
    if (!this.piDefaults) return null;
    return normalizePiProfileEnvelope(this.piDefaults);
  }

  updatePiDefaults(input: {
    profile: PiRuntimeProfile;
    updatedByHostId?: string;
    updatedByHostName?: string;
  }): PiProfileEnvelope {
    if (this.piDefaultsLoadFailed) {
      throw new Error('HUB_PI_DEFAULTS_UNAVAILABLE: 请检查或恢复 pi-defaults.json 后重启 Relay');
    }
    const next: PiProfileEnvelope = {
      profile: normalizePiRuntimeProfile(input.profile),
      revision: (this.piDefaults?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      ...(input.updatedByHostId?.trim() ? { updatedByHostId: input.updatedByHostId.trim() } : {}),
      ...(input.updatedByHostName?.trim() ? { updatedByHostName: input.updatedByHostName.trim() } : {})
    };
    if (this.piDefaultsPath) writeJsonAtomic(this.piDefaultsPath, next);
    this.piDefaults = next;
    return this.getPiDefaults()!;
  }

  private loadPolicy(): RelayHubPolicy {
    if (!this.policyPath) return defaultPolicy();
    try {
      const raw = JSON.parse(fs.readFileSync(this.policyPath, 'utf8')) as Partial<RelayHubPolicy>;
      if (!isValidUpdateMode(raw?.hostUpdateMode) ||
          (raw.rolloutStrategy !== undefined && !isValidRolloutStrategy(raw.rolloutStrategy)) ||
          (raw.pausedReleaseId !== undefined && typeof raw.pausedReleaseId !== 'string')) {
        throw new Error('Invalid persisted rollout policy');
      }
      const base = defaultPolicy();
      return {
        hostUpdateMode: raw.hostUpdateMode,
        rolloutStrategy: raw.rolloutStrategy ?? base.rolloutStrategy,
        pauseOnRollback: typeof raw.pauseOnRollback === 'boolean' ? raw.pauseOnRollback : base.pauseOnRollback,
        ...(typeof raw.pausedReleaseId === 'string' && raw.pausedReleaseId.trim()
          ? { pausedReleaseId: raw.pausedReleaseId.trim() }
          : {}),
        ...(typeof raw.pausedReason === 'string' && raw.pausedReason.trim()
          ? { pausedReason: raw.pausedReason.trim() }
          : {}),
        ...(typeof raw.piTargetSpec === 'string' && isValidPiPackageSpec(raw.piTargetSpec)
          ? { piTargetSpec: raw.piTargetSpec.trim() }
          : {}),
        piAutoUpdate: typeof raw.piAutoUpdate === 'boolean' ? raw.piAutoUpdate : base.piAutoUpdate,
        fleetDeviceSync: typeof raw.fleetDeviceSync === 'boolean' ? raw.fleetDeviceSync : base.fleetDeviceSync,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultPolicy();
      this.policyLoadFailed = true;
      console.error(`[pi-go-relay] HUB_POLICY_UNAVAILABLE: ${this.policyPath}. Auto updates paused.`, err);
      return { ...defaultPolicy(), hostUpdateMode: 'paused' };
    }
  }

  private saveBreakerState(): void {
    if (!this.policyPath || this.policyLoadFailed) return;
    try {
      writeJsonAtomic(this.policyPath, this.policy);
    } catch (err) {
      // A disk failure must not disable an automatic pause in this process.
      console.error('[pi-go-relay] Cannot persist circuit breaker state', err);
    }
  }

  getPolicy(): RelayHubPolicy {
    return { ...this.policy };
  }

  updatePolicy(patch: RelayHubPolicyPatch): RelayHubPolicy {
    if (this.policyLoadFailed) {
      throw new Error('HUB_POLICY_UNAVAILABLE: 请检查或恢复 policy.json 后重启 Relay');
    }
    const next: RelayHubPolicy = { ...this.policy };
    for (const key of ['pauseOnRollback', 'piAutoUpdate', 'fleetDeviceSync', 'clearCircuitBreaker'] as const) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
        throw new Error(`${key} must be a boolean`);
      }
    }

    if (patch.hostUpdateMode !== undefined) {
      if (!isValidUpdateMode(patch.hostUpdateMode)) {
        throw new Error(`Invalid hostUpdateMode: ${String(patch.hostUpdateMode)}`);
      }
      next.hostUpdateMode = patch.hostUpdateMode;
    }

    if (patch.rolloutStrategy !== undefined) {
      if (!isValidRolloutStrategy(patch.rolloutStrategy)) {
        throw new Error(`Invalid rolloutStrategy: ${String(patch.rolloutStrategy)}`);
      }
      next.rolloutStrategy = patch.rolloutStrategy;
    }

    if (patch.pauseOnRollback !== undefined) {
      next.pauseOnRollback = Boolean(patch.pauseOnRollback);
    }

    if (patch.piTargetSpec !== undefined) {
      if (patch.piTargetSpec === null || patch.piTargetSpec.trim() === '') {
        delete next.piTargetSpec;
      } else {
        const trimmed = patch.piTargetSpec.trim();
        if (!isValidPiPackageSpec(trimmed)) {
          throw new Error(`Invalid piTargetSpec: ${trimmed}`);
        }
        next.piTargetSpec = trimmed;
      }
    }

    if (patch.piAutoUpdate !== undefined) {
      next.piAutoUpdate = Boolean(patch.piAutoUpdate);
    }

    if (patch.fleetDeviceSync !== undefined) {
      next.fleetDeviceSync = Boolean(patch.fleetDeviceSync);
    }

    if (patch.clearCircuitBreaker) {
      delete next.pausedReleaseId;
      delete next.pausedReason;
    }

    next.updatedAt = new Date().toISOString();
    if (this.policyPath) writeJsonAtomic(this.policyPath, next);
    if (patch.clearCircuitBreaker) this.rollout?.failedHostIds.clear();
    this.policy = next;
    return this.getPolicy();
  }

  clearCircuitBreaker(): void {
    if (!this.policy.pausedReleaseId && !this.policy.pausedReason) return;
    delete this.policy.pausedReleaseId;
    delete this.policy.pausedReason;
    this.policy.updatedAt = new Date().toISOString();
    this.saveBreakerState();
  }

  getActiveRollout(): RelayHubRolloutStatus | undefined {
    if (!this.rollout) return undefined;
    const current = this.rollout.strategy === 'rolling' ? this.rollout.inFlight.entries().next().value : undefined;
    const paused = this.policy.hostUpdateMode === 'paused' || this.policy.pausedReleaseId === this.rollout.targetReleaseId;
    return {
      targetReleaseId: this.rollout.targetReleaseId,
      targetVersion: this.rollout.targetVersion,
      targetBuildId: this.rollout.targetBuildId,
      strategy: this.policy.rolloutStrategy,
      ...(current ? { inFlightHostId: current[0], inFlightStartedAt: new Date(current[1].startedAt).toISOString() } : {}),
      completedHostIds: [...this.rollout.completedHostIds],
      failedHostIds: [...this.rollout.failedHostIds],
      paused,
      ...(paused && this.policy.pausedReason ? { pausedReason: this.policy.pausedReason } : {})
    };
  }

  private ensureRollout(target: UpdateSummaryEntry): InternalRollout {
    const releaseId = sanitizeUpdateReleaseId(target.version, target.buildId);
    if (!this.rollout || this.rollout.targetVersion !== target.version || this.rollout.targetBuildId !== target.buildId ||
        this.rollout.targetSha256 !== target.sha256) {
      this.rollout = {
        targetReleaseId: releaseId,
        targetVersion: target.version,
        targetBuildId: target.buildId,
        targetSha256: target.sha256,
        strategy: this.policy.rolloutStrategy,
        inFlight: new Map(),
        reportedRollbacks: new Set(),
        completedHostIds: new Set(),
        failedHostIds: new Set()
      };
      // Publishing a different/fixed release clears any circuit breaker tripped on an older release.
      if (this.policy.pausedReleaseId && this.policy.pausedReleaseId !== releaseId) {
        this.clearCircuitBreaker();
      }
    } else {
      this.rollout.strategy = this.policy.rolloutStrategy;
    }
    return this.rollout;
  }

  /** A queued automatic switch can outlive the release or the policy that allowed it. */
  confirmAutomaticRestart(
    hostId: string, current: UpdateSummaryEntry | null, requested: { version: string; buildId: string; sha256: string }
  ): boolean {
    const rollout = this.rollout;
    return !!current && !!rollout && this.policy.hostUpdateMode === 'auto' &&
      this.policy.pausedReleaseId !== rollout.targetReleaseId && rollout.inFlight.get(hostId)?.automatic === true &&
      current.version === rollout.targetVersion && current.buildId === rollout.targetBuildId &&
      !!current.sha256 && current.sha256 === rollout.targetSha256 &&
      current.version === requested.version && current.buildId === requested.buildId && current.sha256 === requested.sha256;
  }

  /**
   * Evaluates connected Host telemetry against the target Host release and policy.
   * Returns any `hub_command` dispatches that Relay should immediately send.
   */
  evaluateRollout(
    hosts: readonly HubHostView[],
    hostTarget: UpdateSummaryEntry | null,
    options: { manualTrigger?: boolean; targetHostIds?: readonly string[]; force?: boolean } = {}
  ): HubDispatchIntent[] {
    if (!hostTarget) {
      this.rollout = null;
      return [];
    }

    const rollout = this.ensureRollout(hostTarget);
    const targetReleaseId = rollout.targetReleaseId;
    const now = Date.now();

    // 1. Inspect telemetry of all online Hosts: mark completions and trip circuit breaker on rollback
    for (const host of hosts) {
      const t = host.telemetry;
      if (!host.online || !t) continue;

      if (t.rollbackFrom === targetReleaseId) {
        rollout.completedHostIds.delete(host.hostId);
        rollout.failedHostIds.add(host.hostId);
        rollout.inFlight.delete(host.hostId);
        // rollbackFrom is persistent. Acknowledging a breaker must survive
        // subsequent telemetry packets from the same failed boot.
        const firstReport = !rollout.reportedRollbacks.has(host.hostId);
        rollout.reportedRollbacks.add(host.hostId);
        if (firstReport && this.policy.pauseOnRollback && this.policy.pausedReleaseId !== targetReleaseId) {
          this.policy = {
            ...this.policy,
            pausedReleaseId: targetReleaseId,
            pausedReason: `宿主机 ${host.hostName} (${host.hostId.slice(0, 8)}) 升级 ${targetReleaseId} 失败并已自动回滚，已触发熔断暂停其余主机推送`,
            updatedAt: new Date().toISOString()
          };
          this.saveBreakerState();
        }
        continue;
      }

      rollout.reportedRollbacks.delete(host.hostId);
      const outdated = isNewerVersion(hostTarget.version, t.hostVersion, hostTarget.buildId, t.hostBuildId);
      if (!outdated) {
        rollout.completedHostIds.add(host.hostId);
        rollout.failedHostIds.delete(host.hostId);
        rollout.inFlight.delete(host.hostId);
        continue;
      }
      rollout.completedHostIds.delete(host.hostId);
      const scheduled = rollout.inFlight.get(host.hostId);
      if (!scheduled) continue;
      if (t.updateState === 'error' || t.updateState === 'disabled' || !t.managedBySupervisor) {
        rollout.failedHostIds.add(host.hostId);
        rollout.inFlight.delete(host.hostId);
      } else if (t.updateState === 'waiting_idle') {
        // Long user jobs can legitimately take hours. Keep their slot while
        // the Host is connected, and time out only once it disappears.
        scheduled.lastProgress = now;
      } else if (t.updateState === 'staged' && (this.policy.hostUpdateMode === 'paused' ||
                 (scheduled.automatic && this.policy.hostUpdateMode === 'manual') ||
                 this.policy.pausedReleaseId === targetReleaseId)) {
        rollout.inFlight.delete(host.hostId);
      }
    }

    for (const [hostId, pending] of rollout.inFlight) {
      if (now - pending.lastProgress <= IN_FLIGHT_TIMEOUT_MS) continue;
      rollout.failedHostIds.add(hostId);
      rollout.inFlight.delete(hostId);
    }

    // 3. Respect policy gates unless admin explicitly triggered a manual rollout
    if (!options.manualTrigger) {
      if (this.policy.hostUpdateMode !== 'auto') return [];
      if (this.policy.pausedReleaseId === targetReleaseId) return [];
    } else if ((this.policy.hostUpdateMode === 'paused' || this.policy.pausedReleaseId === targetReleaseId) && !options.force) {
      return [];
    }

    const filterSet =
      options.targetHostIds ? new Set(options.targetHostIds) : null;

    const eligible = hosts.filter((h) => {
      if (!h.online || !h.telemetry) return false;
      if (filterSet && !filterSet.has(h.hostId)) return false;
      const t = h.telemetry;
      if (!t.managedBySupervisor || t.updateState === 'disabled') return false;
      if (!options.force && (rollout.inFlight.has(h.hostId) || t.piUpdating)) return false;
      const outdated = isNewerVersion(hostTarget.version, t.hostVersion, hostTarget.buildId, t.hostBuildId);
      if (!outdated) return false;
      if (!options.force && rollout.failedHostIds.has(h.hostId)) return false;
      if (!options.force && t.rollbackFrom === targetReleaseId) return false;
      if (
        !options.force &&
        (t.updateState === 'checking' ||
          t.updateState === 'downloading' ||
          t.updateState === 'waiting_idle' ||
          t.updateState === 'restarting')
      ) {
        return false;
      }
      return true;
    });

    const rolling = rollout.strategy === 'rolling' && !options.force;
    if (rolling && rollout.inFlight.size > 0) return [];
    const selected = rolling ? eligible.slice(0, 1) : eligible;
    const automatic = !options.manualTrigger;
    for (const host of selected) {
      rollout.inFlight.set(host.hostId, { startedAt: now, lastProgress: now, automatic });
    }
    return selected.map((h) => ({
      hostId: h.hostId,
      command: {
        action: 'host_check_update', applyIfAvailable: true, force: Boolean(options.force),
        rollout: { version: hostTarget.version, buildId: hostTarget.buildId, sha256: hostTarget.sha256, automatic }
      }
    }));
  }

  /**
   * Optional fleet-wide Pi kernel auto-sync: when `policy.piAutoUpdate` is enabled,
   * idle Hosts that lag behind `policy.piTargetSpec` receive a `pi_update` command.
   */
  evaluatePiAutoSync(hosts: readonly HubHostView[]): HubDispatchIntent[] {
    // Attempts are inserted in time order, once per cooldown. Expire them
    // even when the Host disconnects or the policy is subsequently disabled.
    const now = performance.now();
    for (const [id, at] of this.piSyncAttemptedAt) {
      if (now - at < PI_AUTO_SYNC_COOLDOWN_MS) break;
      this.piSyncAttemptedAt.delete(id);
    }
    if (!this.policy.piAutoUpdate || !this.policy.piTargetSpec) return [];
    const targetSpec = this.policy.piTargetSpec;
    const pinnedVersion = extractPinnedPiVersion(targetSpec);
    const dispatches: HubDispatchIntent[] = [];

    for (const host of hosts) {
      if (!host.online || !host.telemetry) continue;
      const t = host.telemetry;
      if (t.piUpdating || t.activeWorkerCount > 0 || this.rollout?.inFlight.has(host.hostId)) continue;
      if (t.updateState === 'waiting_idle' || t.updateState === 'restarting') continue;

      if (this.piSyncAttemptedAt.has(host.hostId)) continue;

      let needsUpdate = false;
      if (pinnedVersion) {
        needsUpdate = !t.piInstalled || (t.piVersion ?? '').replace(/^v/i, '') !== pinnedVersion;
      } else {
        needsUpdate = Boolean(t.piUpdateAvailable);
      }

      if (needsUpdate) {
        this.piSyncAttemptedAt.set(host.hostId, now);
        dispatches.push({
          hostId: host.hostId,
          command: { action: 'pi_update', packageSpec: targetSpec }
        });
      }
    }

    return dispatches;
  }

  createCommandId(): string {
    return `hub-${bytesToBase64Url(randomBytes(9))}`;
  }

  registerPendingCommand(
    commandId: string,
    hostId: string,
    hostName: string,
    timeoutMs: number
  ): Promise<RelayHubCommandResult> {
    return new Promise<RelayHubCommandResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(commandId);
        resolve({
          commandId,
          hostId,
          hostName,
          ok: false,
          error: `宿主机 ${hostName} 响应超时 (${Math.round(timeoutMs / 1000)}s)`
        });
      }, timeoutMs);
      timer.unref();
      this.pendingCommands.set(commandId, { commandId, hostId, hostName, resolve, timer });
    });
  }

  resolveCommand(
    hostId: string,
    commandId: string,
    result: { ok: boolean; message?: string; error?: string; telemetry?: HostHubTelemetry }
  ): boolean {
    const pending = this.pendingCommands.get(commandId);
    if (!pending || pending.hostId !== hostId) return false;
    clearTimeout(pending.timer);
    this.pendingCommands.delete(commandId);
    pending.resolve({
      commandId,
      hostId,
      hostName: pending.hostName,
      ok: result.ok,
      ...(result.message ? { message: result.message } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.telemetry ? { telemetry: result.telemetry } : {})
    });
    return true;
  }

  failPendingCommandsForHost(hostId: string, reason: string): void {
    for (const [commandId, pending] of [...this.pendingCommands.entries()]) {
      if (pending.hostId !== hostId) continue;
      clearTimeout(pending.timer);
      this.pendingCommands.delete(commandId);
      pending.resolve({
        commandId,
        hostId,
        hostName: pending.hostName,
        ok: false,
        error: reason
      });
    }
  }

  clearAllPendingCommands(): void {
    for (const [commandId, pending] of [...this.pendingCommands.entries()]) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(commandId);
      pending.resolve({
        commandId,
        hostId: pending.hostId,
        hostName: pending.hostName,
        ok: false,
        error: 'Relay server stopping'
      });
    }
  }

  toHostInfos(hosts: readonly HubHostView[]): RelayHubHostInfo[] {
    return hosts.map((h) => ({
      hostId: h.hostId,
      hostName: h.hostName,
      hostSignPub: h.hostSignPub,
      online: h.online,
      connectedAt: h.connectedAt,
      lastSeenAt: h.lastSeenAt,
      allowedClientsCount: h.allowedClientsCount,
      ...(h.telemetry ? { telemetry: h.telemetry } : {})
    }));
  }
}
