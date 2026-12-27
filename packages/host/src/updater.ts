import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchHostBundle,
  fetchUpdateManifest,
  isNewerVersion,
  MAX_HOST_BUNDLE_BYTES,
  resolveRelayUpdateUrl,
  sha256Hex,
  validateRelayTrustedManifest,
  verifyUpdateManifest,
  type HostUpdateState,
  type HostUpdateStatus,
  type HostUpdateTrustMode,
  type RelayHostRolloutRequest,
  type RelayHubPolicy,
  type UpdateManifestPayload
} from '@pi-go/protocol';
import { extractTarGzSafely } from './tarball.js';
import { ReleaseStateManager, sanitizeReleaseId, type HostReleaseSlot } from './release-state.js';
export { ReleaseStateManager, sanitizeReleaseId, type HostReleaseSlot, type HostReleaseState } from './release-state.js';

export const HOST_UPDATE_EXIT_CODE = 42;
const DEFAULT_UPDATE_POLL_MS = 15 * 60 * 1000;
const IDLE_WAIT_POLL_MS = 3_000;

export interface HostReleaseIdentity {
  version: string;
  buildId: string;
}

type ExpectedRelease = HostReleaseIdentity & { sha256?: string };

function matchesRelease(slot: HostReleaseSlot, expected: ExpectedRelease): boolean {
  return expected.version === slot.version && expected.buildId === slot.buildId &&
    (expected.sha256 === undefined || expected.sha256 === slot.sha256);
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
  getRestartBlocker?: () => string | undefined;
  managedBySupervisor?: boolean;
  currentIdentity?: HostReleaseIdentity;
  pollIntervalMs?: number;
  idleWaitPollMs?: number;
  restartDelayMs?: number;
  onStatusChange?: (status: HostUpdateStatus) => void;
  confirmRelayRestart?: (slot: HostReleaseSlot, signal: AbortSignal) => Promise<boolean | undefined>;
  onRequestRestart?: () => Promise<void> | void;
  fetchImpl?: typeof fetch;
}

type RestartIntent = 'local-auto' | 'relay-auto' | 'explicit' | 'forced';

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
  private waitingReason?: string;
  private pendingRestart?: RestartIntent;
  private restartCheck?: AbortController;
  private relayPolicy: RelayHubPolicy | null = null;

  private inFlightCheck: Promise<HostUpdateStatus> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private lifetime = new AbortController();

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
    this.cancelDisallowedRestart();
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
    const lastError = releaseState.readError ?? this.lastError;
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
      state: releaseState.readError ? 'error' : effectiveState,
      ...(this.availableVersion ? { availableVersion: this.availableVersion } : {}),
      ...(this.availableBuildId ? { availableBuildId: this.availableBuildId } : {}),
      ...(this.availableNotes ? { availableNotes: this.availableNotes } : {}),
      ...(this.stagedSlot ? { stagedVersion: this.stagedSlot.version, stagedBuildId: this.stagedSlot.buildId } : {}),
      ...(effectiveState === 'waiting_idle' && this.waitingReason ? { waitingReason: this.waitingReason } : {}),
      ...(this.lastCheckedAt ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(lastError ? { lastError } : {}),
      ...(releaseState.rollbackFrom ? { rollbackFrom: releaseState.rollbackFrom } : {}),
      activeWorkerCount: this.opts.getActiveWorkerCount()
    };
  }

  private emitStatus(): void {
    this.opts.onStatusChange?.(this.getStatus());
  }

  start(): void {
    if (this.pollTimer) return;
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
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
        void this.checkForUpdate();
      }, pollMs);
      this.pollTimer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    this.lifetime.abort();
    this.inFlightCheck = null;
    this.resetAvailable();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  onConfigChanged(): void {
    this.cancelDisallowedRestart();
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
      void this.checkRelease('local-auto', this.stagedSlot);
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
        void this.checkRelease('local-auto', this.stagedSlot);
      }
      return;
    }
    void this.checkForUpdate();
  }

  async checkForUpdate(options: {
    applyIfAvailable?: boolean; force?: boolean; rollout?: RelayHostRolloutRequest
  } = {}): Promise<HostUpdateStatus> {
    if (options.rollout && options.applyIfAvailable) {
      // Relay may have seen our "staged" telemetry just before a different
      // rollout entered its restart delay. Give the new dispatch a fresh
      // manifest check instead of acknowledging the old one as its result.
      const { signal } = this.lifetime;
      if (this.inFlightCheck) await this.inFlightCheck;
      if (signal.aborted || this.stopped) return this.getStatus();
      if (this.pendingRestart === 'relay-auto' && (this.restartTimer || this.restartCheck) &&
          this.stagedSlot && !matchesRelease(this.stagedSlot, options.rollout)) {
        this.clearRestart();
        this.state = 'staged';
      }
    }
    // Keep outstanding waits tied to their original build and authority.
    // Relay-managed Hosts may check locally but only install on request.
    const waiting = this.state === 'waiting_idle' ? this.stagedSlot : null;
    let intent = waiting ? this.pendingRestart : undefined;
    if (options.applyIfAvailable) {
      intent = options.force ? 'forced' : options.rollout?.automatic ? 'relay-auto' : 'explicit';
    } else if (!waiting && options.applyIfAvailable === undefined && !this.relayPolicy && this.opts.getAutoUpdate()) {
      intent = 'local-auto';
    }
    return this.checkRelease(intent, options.rollout ?? waiting, options.force);
  }

  applyStagedUpdate(options: { force?: boolean } = {}): Promise<HostUpdateStatus> {
    // Revalidate the manifest before an explicit or deferred install. The
    // release could have been withdrawn or superseded during a long task.
    return this.checkRelease(options.force ? 'forced' : 'explicit', this.stagedSlot);
  }

  private async checkRelease(
    intent: RestartIntent | undefined, expected: ExpectedRelease | null, forceCheck = false
  ): Promise<HostUpdateStatus> {
    if (this.stopped || this.state === 'restarting' || this.releases.load().readError) return this.getStatus();
    const { signal } = this.lifetime;
    if (!this.inFlightCheck) {
      this.inFlightCheck = this.runCheckForUpdate(forceCheck || intent === 'forced', signal).finally(() => {
        if (!signal.aborted) this.inFlightCheck = null;
      });
    }
    await this.inFlightCheck;
    if (signal.aborted) return this.getStatus();
    const slot = this.stagedSlot;
    if (!intent || !slot || this.state !== 'staged') return this.getStatus();
    if (expected && !matchesRelease(slot, expected)) {
      this.clearRestart();
      this.lastError = '更新清单已变更，已取消原切换请求，请确认新版本';
      this.emitStatus();
      return this.getStatus();
    }
    return this.scheduleRestart(intent);
  }

  private resetAvailable(): void {
    this.clearRestart();
    this.stagedSlot = null;
    this.availableVersion = undefined;
    this.availableBuildId = undefined;
    this.availableNotes = undefined;
    this.state = 'idle';
    this.lastError = undefined;
  }

  private clearAvailable(): HostUpdateStatus {
    this.resetAvailable();
    this.emitStatus();
    return this.getStatus();
  }

  private async runCheckForUpdate(force: boolean, signal: AbortSignal): Promise<HostUpdateStatus> {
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
      manifestJson = await fetchUpdateManifest(manifestUrl, { fetchImpl: this.fetchImpl, signal });
      if (signal.aborted) return this.getStatus();
      this.lastCheckedAt = new Date().toISOString();
      if (manifestJson === undefined) return this.clearAvailable();
    } catch (err) {
      if (signal.aborted) return this.getStatus();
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
    if (this.stagedSlot && this.releases.isInstalled(this.stagedSlot)) {
      this.state = 'staged';
      this.emitStatus();
      return this.getStatus();
    }

    // Download & verify tarball
    this.state = 'downloading';
    this.emitStatus();

    const artifactUrl = resolveRelayUpdateUrl(relayUrl, artifact.url);
    try {
      const bytes = await fetchHostBundle(artifactUrl, artifact.size, { fetchImpl: this.fetchImpl, signal });
      if (signal.aborted) return this.getStatus();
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
      if (signal.aborted) return this.getStatus();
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
    const stagingRoot = fs.mkdtempSync(path.join(this.releases.releasesDir, '.staging-'));
    const stagingDir = path.join(stagingRoot, 'next');
    const backup = path.join(stagingRoot, 'previous');
    let retainBackup = false;
    try {
      extractTarGzSafely(tarGzBytes, stagingDir, { maxTotalBytes: MAX_HOST_BUNDLE_BYTES });
      const entryCandidates = ['packages/host/dist/cli.js', 'dist/cli.js', 'entry.mjs'];
      const foundEntry = entryCandidates.find(rel =>
        fs.lstatSync(path.join(stagingDir, rel), { throwIfNoEntry: false })?.isFile());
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

      const current = sanitizeReleaseId(this.currentIdentity.version, this.currentIdentity.buildId);
      const state = this.releases.loadForUpdate();
      const finalDir = this.releases.getSlotDir(releaseId);
      const replace = fs.lstatSync(finalDir, { throwIfNoEntry: false });
      if (replace) {
        const old = this.releases.installed(releaseId);
        if (!old || old.buildId !== buildId || old.version !== version ||
            releaseId === current || releaseId === state.active?.releaseId || releaseId === state.pending?.releaseId ||
            (releaseId === state.previous?.releaseId && old.sha256 !== sha256)) {
          throw new Error('Host 更新目录已被占用，已保留原文件，请检查构建号');
        }
        fs.renameSync(finalDir, backup);
      }
      try {
        fs.renameSync(stagingDir, finalDir);
      } catch (error) {
        if (replace) {
          try {
            fs.renameSync(backup, finalDir);
          } catch {
            retainBackup = true;
            throw new Error(`无法恢复旧版 Host，原文件保留在 ${backup}`, { cause: error });
          }
        }
        throw error;
      }
      this.releases.pruneOldReleases(new Set([current, releaseId]));
      return releaseMeta;
    } finally {
      if (!retainBackup) {
        try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  }

  private restartBlocker(): string | undefined {
    if (this.opts.isPiUpdating?.()) return '正在更新 Pi 内核';
    if (this.opts.getActiveWorkerCount() > 0) return '正在处理会话或等待扩展确认';
    return this.opts.getRestartBlocker?.();
  }

  private restartAllowed(slot: HostReleaseSlot, intent: RestartIntent): boolean {
    if (intent === 'forced') return true;
    if (intent === 'local-auto' && (this.relayPolicy || !this.opts.getAutoUpdate())) return false;
    if (intent === 'relay-auto' && this.relayPolicy?.hostUpdateMode !== 'auto') return false;
    return this.relayPolicy?.pausedReleaseId !== slot.releaseId && this.relayPolicy?.hostUpdateMode !== 'paused';
  }

  private cancelDisallowedRestart(): void {
    if (!this.stagedSlot || !this.pendingRestart || this.restartAllowed(this.stagedSlot, this.pendingRestart)) return;
    if (this.state !== 'waiting_idle' && !this.restartTimer && !this.restartCheck) return;
    this.clearRestart();
    this.state = 'staged';
  }

  private clearRestart(): void {
    this.restartCheck?.abort();
    this.restartCheck = undefined;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.restartTimer = null;
    this.idleTimer = null;
    this.pendingRestart = undefined;
    this.waitingReason = undefined;
  }

  private canRestart(slot: HostReleaseSlot, intent: RestartIntent): boolean {
    if (this.stopped || this.stagedSlot !== slot) return false;
    if (!this.managedBySupervisor) {
      this.lastError = '单进程模式无法自动重启，请先以 supervisor 模式启动宿主机';
    } else if (!this.restartAllowed(slot, intent)) {
      this.lastError = intent === 'local-auto' ? undefined : 'Relay 当前策略已停止本次更新';
    } else {
      this.pendingRestart = intent;
      this.waitingReason = intent === 'forced' ? undefined : this.restartBlocker();
      if (!this.waitingReason) return true;
      this.state = 'waiting_idle';
      this.ensureIdleWaitTimer();
      this.emitStatus();
      return false;
    }
    this.clearRestart();
    this.state = 'staged';
    this.emitStatus();
    return false;
  }

  private scheduleRestart(intent: RestartIntent): HostUpdateStatus {
    const slot = this.stagedSlot;
    if (!slot || this.restartTimer || !this.canRestart(slot, intent)) return this.getStatus();
    this.state = 'restarting';
    this.lastError = undefined;
    this.emitStatus();

    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null;
      if (intent === 'relay-auto') {
        if (!this.canRestart(slot, intent)) return;
        // Do not infer permission from the absence of a policy broadcast.
        // A pause or rollback may still be in transit on a slow connection.
        const check = this.restartCheck = new AbortController();
        let allowed: boolean | undefined;
        try {
          allowed = await this.opts.confirmRelayRestart?.(slot, check.signal);
        } catch { /* Missing confirmation keeps the current version running. */ }
        if (check.signal.aborted) return;
        this.restartCheck = undefined;
        if (!allowed) {
          this.clearRestart();
          this.state = allowed === false ? 'staged' : 'error';
          this.lastError = allowed === false ? 'Relay 已取消本次自动切换' : '未收到 Relay 确认，已保留当前版本';
          this.emitStatus();
          return;
        }
      }
      // A new prompt may have arrived while the RPC acknowledgement was in flight.
      // Persist pending only at the last idle check, immediately before stopping.
      if (!this.canRestart(slot, intent)) return;
      try {
        const prevState = this.releases.loadForUpdate();
        if (prevState.pending) throw new Error('另一版本正在等待启动确认，请稍后重试');
        if (!this.releases.isInstalled(slot)) throw new Error('已下载的版本发生变化，请重新检查更新');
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
      const reason = this.restartBlocker();
      if (!reason) {
        if (this.idleTimer) {
          clearInterval(this.idleTimer);
          this.idleTimer = null;
        }
        void this.checkRelease(this.pendingRestart, this.stagedSlot);
      } else if (reason !== this.waitingReason) {
        this.waitingReason = reason;
        this.emitStatus();
      }
    }, interval);
    this.idleTimer.unref();
  }
}
