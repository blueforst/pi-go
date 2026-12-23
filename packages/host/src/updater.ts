import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isNewerVersion,
  resolveRelayUpdateUrl,
  sanitizeUpdateReleaseId,
  sha256Hex,
  validateRelayTrustedManifest,
  verifyUpdateManifest,
  type HostUpdateState,
  type HostUpdateStatus,
  type HostUpdateTrustMode,
  type RelayHubPolicy,
  type UpdateManifestPayload
} from '@pi-go/protocol';
import { extractTarGzSafely } from './tarball.js';

export const HOST_UPDATE_EXIT_CODE = 42;
const MAX_HOST_BUNDLE_BYTES = 64 * 1024 * 1024;
const DEFAULT_UPDATE_POLL_MS = 15 * 60 * 1000;
const IDLE_WAIT_POLL_MS = 3_000;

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

export interface HostReleaseIdentity {
  version: string;
  buildId: string;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function sanitizeReleaseId(version: string, buildId: string): string {
  return sanitizeUpdateReleaseId(version, buildId);
}

export function readHostReleaseIdentity(): HostReleaseIdentity {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const releaseCandidates = [
    path.resolve(__dirname, '../../../release.json'),
    path.resolve(__dirname, '../release.json')
  ];
  for (const file of releaseCandidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: string; buildId?: string };
      if (parsed.version && parsed.buildId) {
        return { version: String(parsed.version), buildId: String(parsed.buildId) };
      }
    } catch {
      // ignore malformed release.json
    }
  }

  let version = '0.1.0';
  try {
    const pkgPath = path.resolve(__dirname, '../package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (pkg.version) version = pkg.version;
    }
  } catch {
    // fallback version
  }
  const buildId = process.env.PI_GO_HOST_BUILD_ID?.trim() || 'builtin';
  return { version, buildId };
}

export class ReleaseStateManager {
  readonly releasesDir: string;
  readonly statePath: string;

  constructor(configDir: string) {
    this.releasesDir = path.join(configDir, 'releases');
    this.statePath = path.join(this.releasesDir, 'state.json');
  }

  load(): HostReleaseState {
    try {
      if (fs.existsSync(this.statePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<HostReleaseState>;
        return {
          ...(parsed.active ? { active: parsed.active } : {}),
          ...(parsed.previous ? { previous: parsed.previous } : {}),
          ...(parsed.pending ? { pending: parsed.pending } : {}),
          bootAttempt: typeof parsed.bootAttempt === 'number' && Number.isFinite(parsed.bootAttempt) ? parsed.bootAttempt : 0,
          ...(parsed.rollbackFrom ? { rollbackFrom: parsed.rollbackFrom } : {}),
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
        };
      }
    } catch {
      // treat corrupted state as fresh fallback to builtin
    }
    return { bootAttempt: 0, updatedAt: new Date().toISOString() };
  }

  save(state: HostReleaseState): void {
    writeJsonAtomic(this.statePath, { ...state, updatedAt: new Date().toISOString() });
  }

  getSlotDir(releaseId: string): string {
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

  pruneOldReleases(keepIds: Set<string>): void {
    try {
      if (!fs.existsSync(this.releasesDir)) return;
      for (const entry of fs.readdirSync(this.releasesDir)) {
        if (entry === 'state.json' || entry.startsWith('.staging-')) continue;
        if (keepIds.has(entry)) continue;
        const full = path.join(this.releasesDir, entry);
        try {
          if (fs.statSync(full).isDirectory()) {
            fs.rmSync(full, { recursive: true, force: true });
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

export interface HostUpdaterOptions {
  configDir: string;
  getRelayUrl: () => string | undefined;
  getTrustedPublicKeys: () => string[];
  /**
   * Self-hosted mode: returns true when this Host authenticates to its configured Relay
   * via RELAY_SECRET and no offline Ed25519 signing keys are pinned, allowing SHA-256
   * verified Relay-trusted manifests.
   */
  isRelayTrusted?: () => boolean;
  getAutoUpdate: () => boolean;
  getActiveWorkerCount: () => number;
  isPiUpdating?: () => boolean;
  managedBySupervisor?: boolean;
  currentIdentity?: HostReleaseIdentity;
  pollIntervalMs?: number;
  idleWaitPollMs?: number;
  restartDelayMs?: number;
  onStatusChange?: (status: HostUpdateStatus) => void;
  onRequestRestart?: () => Promise<void> | void;
  fetchImpl?: typeof fetch;
}

export class HostUpdater {
  readonly releases: ReleaseStateManager;
  private readonly opts: HostUpdaterOptions;
  private readonly currentIdentity: HostReleaseIdentity;
  private readonly managedBySupervisor: boolean;
  private readonly fetchImpl: typeof fetch;

  private state: HostUpdateState = 'idle';
  private availableVersion?: string;
  private availableBuildId?: string;
  private availableNotes?: string;
  private stagedSlot: HostReleaseSlot | null = null;
  private lastCheckedAt?: string;
  private lastError?: string;
  private relayPolicy: RelayHubPolicy | null = null;

  private inFlightCheck: Promise<HostUpdateStatus> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(opts: HostUpdaterOptions) {
    this.opts = opts;
    this.releases = new ReleaseStateManager(opts.configDir);
    this.currentIdentity = opts.currentIdentity ?? readHostReleaseIdentity();
    this.managedBySupervisor = opts.managedBySupervisor ?? process.env.PI_GO_SUPERVISED === '1';
    this.fetchImpl = opts.fetchImpl ?? fetch;
    if (!this.canTrustUpdates()) {
      this.state = 'disabled';
    }
  }

  private getTrustMode(): HostUpdateTrustMode {
    return this.opts.getTrustedPublicKeys().length > 0 ? 'signed' : 'relay';
  }

  private canTrustUpdates(): boolean {
    if (this.opts.getTrustedPublicKeys().length > 0) return true;
    const requireSigned = (process.env.PI_GO_UPDATE_REQUIRE_SIGNED || '').trim().toLowerCase();
    if (requireSigned === '1' || requireSigned === 'true') return false;
    return Boolean(this.opts.isRelayTrusted?.());
  }

  private isEffectiveAutoUpdateEnabled(): boolean {
    if (this.relayPolicy) {
      return this.relayPolicy.hostUpdateMode === 'auto';
    }
    return this.opts.getAutoUpdate();
  }

  setRelayPolicy(policy: RelayHubPolicy | null): void {
    this.relayPolicy = policy ? { ...policy } : null;
    if (this.canTrustUpdates() && this.state === 'disabled') {
      this.state = 'idle';
    }
    this.emitStatus();
  }

  getRelayPolicy(): RelayHubPolicy | null {
    return this.relayPolicy ? { ...this.relayPolicy } : null;
  }

  getStatus(): HostUpdateStatus {
    const trustedKeys = this.opts.getTrustedPublicKeys();
    const trustMode = this.getTrustMode();
    const canTrust = this.canTrustUpdates();
    const releaseState = this.releases.load();
    const effectiveState: HostUpdateState =
      !canTrust && (this.state === 'idle' || this.state === 'disabled') ? 'disabled' : this.state;

    return {
      currentVersion: this.currentIdentity.version,
      currentBuildId: this.currentIdentity.buildId,
      autoUpdate: this.isEffectiveAutoUpdateEnabled(),
      managedBySupervisor: this.managedBySupervisor,
      trustedPublicKeysCount: trustedKeys.length,
      trustMode,
      relayManaged: Boolean(this.relayPolicy),
      ...(this.relayPolicy ? { relayPolicyMode: this.relayPolicy.hostUpdateMode } : {}),
      state: effectiveState,
      ...(this.availableVersion ? { availableVersion: this.availableVersion } : {}),
      ...(this.availableBuildId ? { availableBuildId: this.availableBuildId } : {}),
      ...(this.availableNotes ? { availableNotes: this.availableNotes } : {}),
      ...(this.stagedSlot ? { stagedVersion: this.stagedSlot.version, stagedBuildId: this.stagedSlot.buildId } : {}),
      ...(this.lastCheckedAt ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(releaseState.rollbackFrom ? { rollbackFrom: releaseState.rollbackFrom } : {}),
      activeWorkerCount: this.opts.getActiveWorkerCount()
    };
  }

  private emitStatus(): void {
    this.opts.onStatusChange?.(this.getStatus());
  }

  start(): void {
    this.stopped = false;
    const pollMs =
      this.opts.pollIntervalMs ??
      (Number(process.env.PI_GO_UPDATE_INTERVAL_MS) > 0 ? Number(process.env.PI_GO_UPDATE_INTERVAL_MS) : DEFAULT_UPDATE_POLL_MS);

    if (pollMs > 0) {
      this.pollTimer = setInterval(() => {
        if (this.stopped) return;
        if (!this.canTrustUpdates()) return;
        if (!this.opts.getRelayUrl()) return;
        // The Hub dispatches both rolling and parallel installs. A local
        // auto-apply loop would bypass a failed rollout or a circuit breaker.
        if (this.relayPolicy) {
          if (this.relayPolicy.hostUpdateMode === 'manual' && this.state !== 'waiting_idle') {
            void this.checkForUpdate({ applyIfAvailable: false });
          }
          return;
        }
        void this.checkForUpdate({ applyIfAvailable: this.opts.getAutoUpdate() });
      }, pollMs);
      this.pollTimer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  onConfigChanged(): void {
    const canTrust = this.canTrustUpdates();
    if (!canTrust && this.state === 'idle') {
      this.state = 'disabled';
    } else if (canTrust && this.state === 'disabled') {
      this.state = 'idle';
    }
    if (
      !this.relayPolicy &&
      this.opts.getAutoUpdate() &&
      this.stagedSlot &&
      this.state === 'staged' &&
      this.managedBySupervisor
    ) {
      void this.applyStagedUpdate({ force: false });
      return;
    }
    this.emitStatus();
  }

  onRelayUpdateHint(version: string, buildId: string): void {
    if (this.stopped) return;
    if (!this.canTrustUpdates()) return;
    if (!isNewerVersion(version, this.currentIdentity.version, buildId, this.currentIdentity.buildId)) {
      return;
    }

    if (this.relayPolicy) {
      if (this.relayPolicy.hostUpdateMode === 'manual') {
        void this.checkForUpdate({ applyIfAvailable: false });
      }
      return;
    }

    if (this.stagedSlot && this.stagedSlot.version === version && this.stagedSlot.buildId === buildId) {
      if (this.isEffectiveAutoUpdateEnabled() && this.managedBySupervisor && this.state === 'staged') {
        void this.applyStagedUpdate({ force: false });
      }
      return;
    }
    void this.checkForUpdate({ applyIfAvailable: this.isEffectiveAutoUpdateEnabled() });
  }

  checkForUpdate(options: { applyIfAvailable?: boolean; force?: boolean } = {}): Promise<HostUpdateStatus> {
    // Keep an outstanding idle wait tied to the exact build that was requested.
    const waiting = this.state === 'waiting_idle' ? this.stagedSlot : null;
    const apply = Boolean(waiting) || (options.applyIfAvailable ?? this.isEffectiveAutoUpdateEnabled());
    return this.checkRelease(apply, Boolean(options.force), waiting);
  }

  applyStagedUpdate(options: { force?: boolean } = {}): Promise<HostUpdateStatus> {
    // Revalidate the manifest before an explicit or deferred install. The
    // release could have been withdrawn or superseded during a long task.
    return this.checkRelease(true, Boolean(options.force), this.stagedSlot);
  }

  private async checkRelease(apply: boolean, force: boolean, expected: HostReleaseSlot | null): Promise<HostUpdateStatus> {
    if (this.stopped || this.state === 'restarting') return this.getStatus();
    if (!this.inFlightCheck) {
      this.inFlightCheck = this.runCheckForUpdate(force).finally(() => {
        this.inFlightCheck = null;
      });
    }
    await this.inFlightCheck;
    const slot = this.stagedSlot;
    if (!apply || !slot || this.state !== 'staged') return this.getStatus();
    if (expected && (expected.version !== slot.version || expected.buildId !== slot.buildId || expected.sha256 !== slot.sha256)) {
      this.lastError = '更新清单已变更，已取消原切换请求，请确认新版本';
      this.emitStatus();
      return this.getStatus();
    }
    return this.scheduleRestart(force);
  }

  private clearAvailable(): HostUpdateStatus {
    this.stagedSlot = null;
    this.availableVersion = undefined;
    this.availableBuildId = undefined;
    this.availableNotes = undefined;
    this.state = 'idle';
    this.lastError = undefined;
    this.emitStatus();
    return this.getStatus();
  }

  private async runCheckForUpdate(force: boolean): Promise<HostUpdateStatus> {
    const relayUrl = this.opts.getRelayUrl()?.trim();
    const trustedKeys = this.opts.getTrustedPublicKeys();
    const canTrust = this.canTrustUpdates();

    if (!relayUrl) {
      this.lastError = '未配置 Relay 地址，无法检查宿主机更新';
      this.state = !canTrust ? 'disabled' : 'idle';
      this.emitStatus();
      return this.getStatus();
    }
    if (!canTrust) {
      this.state = 'disabled';
      this.lastError = '未配置离线发布签名公钥（PI_GO_UPDATE_PUBLIC_KEYS），且未启用 Relay 信任连接';
      this.emitStatus();
      return this.getStatus();
    }

    this.state = 'checking';
    this.lastError = undefined;
    this.emitStatus();

    const manifestUrl = resolveRelayUpdateUrl(relayUrl, '/updates/host/manifest.json');
    let manifestJson: unknown;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await this.fetchImpl(manifestUrl, {
          headers: { 'cache-control': 'no-cache' },
          signal: controller.signal
        });
        this.lastCheckedAt = new Date().toISOString();
        if (res.status === 404) return this.clearAvailable();
        if (!res.ok) {
          throw new Error(`Relay 返回 HTTP ${res.status}`);
        }
        manifestJson = await res.json();
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      this.lastCheckedAt = new Date().toISOString();
      this.state = 'error';
      this.lastError = `检查更新失败: ${err instanceof Error ? err.message : String(err)}`;
      this.emitStatus();
      return this.getStatus();
    }

    let payload: UpdateManifestPayload;
    if (trustedKeys.length > 0) {
      const verified = verifyUpdateManifest(manifestJson, trustedKeys, 'host');
      if (!verified.ok) {
        this.state = 'error';
        this.lastError = `更新清单验签失败 (${verified.code}): ${verified.error}`;
        this.emitStatus();
        return this.getStatus();
      }
      payload = verified.manifest.payload;
    } else {
      const validated = validateRelayTrustedManifest(manifestJson, 'host');
      if (!validated.ok) {
        this.state = 'error';
        this.lastError = `更新清单格式校验失败 (${validated.code}): ${validated.error}`;
        this.emitStatus();
        return this.getStatus();
      }
      payload = validated.manifest.payload;
    }

    const newer = isNewerVersion(
      payload.version,
      this.currentIdentity.version,
      payload.buildId,
      this.currentIdentity.buildId
    );
    if (!newer) return this.clearAvailable();

    const releaseId = sanitizeReleaseId(payload.version, payload.buildId);
    if (this.stagedSlot && (this.stagedSlot.version !== payload.version ||
        this.stagedSlot.buildId !== payload.buildId || this.stagedSlot.sha256 !== payload.artifact?.sha256)) {
      this.stagedSlot = null;
    }
    const releaseState = this.releases.load();
    if (!force && releaseState.rollbackFrom === releaseId) {
      this.availableVersion = payload.version;
      this.availableBuildId = payload.buildId;
      this.availableNotes = payload.notes;
      this.state = 'error';
      this.lastError = `版本 ${payload.version} (${payload.buildId}) 此前启动失败并已自动回滚，已跳过自动重试（可手动触发）`;
      this.emitStatus();
      return this.getStatus();
    }

    this.availableVersion = payload.version;
    this.availableBuildId = payload.buildId;
    this.availableNotes = payload.notes;

    const artifact = payload.artifact;
    if (!artifact) {
      this.state = 'error';
      this.lastError = '更新清单缺少 host artifact 信息';
      this.emitStatus();
      return this.getStatus();
    }

    // Already staged this exact build?
    if (this.stagedSlot && fs.existsSync(this.releases.resolveEntryPath(this.stagedSlot))) {
      this.state = 'staged';
      this.emitStatus();
      return this.getStatus();
    }

    // Download & verify tarball
    this.state = 'downloading';
    this.emitStatus();

    const artifactUrl = resolveRelayUpdateUrl(relayUrl, artifact.url);
    let bytes: Uint8Array;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 120_000);
      try {
        const res = await this.fetchImpl(artifactUrl, {
          headers: { 'cache-control': 'no-cache' },
          signal: controller.signal
        });
        if (!res.ok) {
          throw new Error(`下载更新包失败: HTTP ${res.status}`);
        }
        const contentLen = Number(res.headers.get('content-length') || 0);
        if (contentLen > MAX_HOST_BUNDLE_BYTES) {
          throw new Error(`更新包体积超出限制 (${contentLen} bytes)`);
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > MAX_HOST_BUNDLE_BYTES) {
          throw new Error(`更新包体积超出限制 (${buf.byteLength} bytes)`);
        }
        bytes = buf;
      } finally {
        clearTimeout(timeout);
      }

      if (bytes.byteLength !== artifact.size) {
        throw new Error(`更新包大小不匹配: 预期 ${artifact.size} bytes，实际 ${bytes.byteLength} bytes`);
      }
      const actualHash = sha256Hex(bytes);
      if (actualHash !== artifact.sha256.toLowerCase()) {
        throw new Error(`更新包 SHA-256 校验失败: 预期 ${artifact.sha256}，实际 ${actualHash}`);
      }

      // Extract into staging directory and validate CLI entry
      const slot = this.stageExtractedRelease(releaseId, payload.version, payload.buildId, artifact.sha256, bytes);
      this.stagedSlot = slot;
      this.state = 'staged';
      this.lastError = undefined;
      this.emitStatus();
    } catch (err) {
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emitStatus();
      return this.getStatus();
    }

    return this.getStatus();
  }

  private stageExtractedRelease(
    releaseId: string,
    version: string,
    buildId: string,
    sha256: string,
    tarGzBytes: Uint8Array
  ): HostReleaseSlot {
    fs.mkdirSync(this.releases.releasesDir, { recursive: true, mode: 0o700 });
    const stagingDir = path.join(this.releases.releasesDir, `.staging-${releaseId}-${process.pid}-${Date.now()}`);
    const finalDir = this.releases.getSlotDir(releaseId);

    try {
      extractTarGzSafely(tarGzBytes, stagingDir, { maxTotalBytes: MAX_HOST_BUNDLE_BYTES });
      const entryCandidates = ['packages/host/dist/cli.js', 'dist/cli.js', 'entry.mjs'];
      const foundEntry = entryCandidates.find((rel) => fs.existsSync(path.join(stagingDir, rel)));
      if (!foundEntry) {
        throw new Error('更新包缺少可执行入口文件 (packages/host/dist/cli.js)');
      }

      const releaseMeta = {
        releaseId,
        version,
        buildId,
        entryPath: foundEntry,
        sha256,
        installedAt: new Date().toISOString()
      };
      fs.writeFileSync(path.join(stagingDir, 'release.json'), JSON.stringify(releaseMeta, null, 2) + '\n', { mode: 0o644 });

      if (fs.existsSync(finalDir)) {
        fs.rmSync(finalDir, { recursive: true, force: true });
      }
      fs.renameSync(stagingDir, finalDir);

      // Keep active, previous, pending, and newly staged release directories
      const st = this.releases.load();
      const keep = new Set<string>([releaseId]);
      if (st.active) keep.add(st.active.releaseId);
      if (st.previous) keep.add(st.previous.releaseId);
      if (st.pending) keep.add(st.pending.releaseId);
      this.releases.pruneOldReleases(keep);

      return releaseMeta;
    } catch (err) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  private busy(): boolean {
    return this.opts.getActiveWorkerCount() > 0 || Boolean(this.opts.isPiUpdating?.());
  }

  private canRestart(slot: HostReleaseSlot, force: boolean): boolean {
    if (this.stopped || this.stagedSlot !== slot) return false;
    if (!this.managedBySupervisor) {
      this.lastError = '单进程模式无法自动重启，请先以 supervisor 模式启动宿主机';
    } else if (!force && (this.relayPolicy?.pausedReleaseId === slot.releaseId ||
                          this.relayPolicy?.hostUpdateMode === 'paused')) {
      this.lastError = 'Relay 已暂停此版本的更新';
    } else if (!force && this.busy()) {
      this.state = 'waiting_idle';
      this.ensureIdleWaitTimer();
      this.emitStatus();
      return false;
    } else {
      return true;
    }
    this.state = 'staged';
    this.emitStatus();
    return false;
  }

  private scheduleRestart(force: boolean): HostUpdateStatus {
    const slot = this.stagedSlot;
    if (!slot || this.restartTimer || !this.canRestart(slot, force)) return this.getStatus();
    this.state = 'restarting';
    this.lastError = undefined;
    this.emitStatus();

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      // A new prompt may have arrived while the RPC acknowledgement was in flight.
      // Persist pending only at the last idle check, immediately before stopping.
      if (!this.canRestart(slot, force)) return;
      try {
        const prevState = this.releases.load();
        this.releases.save({
          ...(prevState.active ? { active: prevState.active, previous: prevState.active } : {}),
          pending: slot,
          bootAttempt: 0,
          updatedAt: new Date().toISOString()
        });
      } catch (error) {
        this.state = 'error';
        this.lastError = `写入更新状态失败: ${error instanceof Error ? error.message : String(error)}`;
        this.emitStatus();
        return;
      }
      void this.opts.onRequestRestart?.();
    }, this.opts.restartDelayMs ?? 250);
    this.restartTimer.unref();
    return this.getStatus();
  }

  private ensureIdleWaitTimer(): void {
    if (this.idleTimer) return;
    const interval = this.opts.idleWaitPollMs ?? IDLE_WAIT_POLL_MS;
    this.idleTimer = setInterval(() => {
      if (this.stopped || !this.stagedSlot || this.state !== 'waiting_idle') {
        if (this.idleTimer) {
          clearInterval(this.idleTimer);
          this.idleTimer = null;
        }
        return;
      }
      if (!this.busy()) {
        if (this.idleTimer) {
          clearInterval(this.idleTimer);
          this.idleTimer = null;
        }
        void this.applyStagedUpdate({ force: false });
      }
    }, interval);
    this.idleTimer.unref();
  }
}
