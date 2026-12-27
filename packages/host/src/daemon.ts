import { workerSpawnArgs } from './pi-worker-args.js';
import { measureStorage } from './disk-usage.js';
import { createUsageService, type UsageReader } from './usage/service.js';
import { AttachmentStore, attachmentTargetKey, type AttachmentMessage } from './attachments.js';
import { GitReads } from './workspace/git-command.js';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { closeSocketServer, monitorSocket } from '@pi-go/protocol/node';
import { PeerWriter } from './peer-writer.js';
import {
  acceptClientHello,
  affectsHostUsage,
  arePiRuntimeProfilesEqual,
  bytesToBase64Url,
  clonePiRuntimeProfile,
  createPairingLink,
  E2EEChannel,
  generateShortCode,
  hashShortCode,
  MAX_PAIR_TTL_SEC,
  MAX_WIRE_FRAME_BYTES,
  MIN_PAIR_TTL_SEC,
  normalizePiProfileEnvelope,
  normalizePiRuntimeProfile,
  PAIR_APPROVAL_TIMEOUT_MS,
  randomBytes,
  unwrapRelayBinary,
  type ClientRpcRequest,
  type HandshakeInitMessage,
  type HostDiskUsageResult,
  type HostHubTelemetry,
  type HostRpcMessage,
  type PiProfileEnvelope,
  type PiRuntimeInfo,
  type PiUpdateResult,
  type PiRuntimeProfile,
  type PiSettingsApplyResult,
  type PiSettingsState,
  type RelayFleetTrustedDevicesEnvelope,
  type RelayHubCommand,
  type RelayServerToHostMessage,
  type TrustedDeviceSummary
} from '@pi-go/protocol';
import {
  ReadOnlySessionIndexer,
  SessionConflictError,
  SessionNotFoundError,
  SessionReadError
} from './jsonl-indexer.js';
import { getMagicContextConfig, updateMagicContextConfig } from './magic-context.js';
import { PiConfigEdits } from './config-files.js';
import { createHostDirectory, listHostDirectory } from './workspace/directory-picker.js';
import { workspaceLookup } from './workspace/paths.js';
import { PiConfigManager, preloadPiBuiltinCatalog } from './pi-config.js';
import { OperationLog } from './operations.js';
import { SessionFileChangedError, SessionPool } from './session-pool.js';
import { HostStore, type HostConfig } from './store.js';
import {
  checkoutWorkspaceGitBranch,
  getWorkspaceGitBranches,
  getWorkspaceGitChanges,
  GitBranchCache,
  GitChangeCache,
  listWorkspaceFiles,
  readWorkspaceFile,
  WorkspaceDirectoryCache
} from './workspace-inspect.js';
import {
  HOST_UPDATE_EXIT_CODE,
  HostUpdater,
  type HostReleaseIdentity,
  type HostReleaseSlot
} from './updater.js';
import { PiRuntimeManager, type ExecRunner } from './pi-runtime.js';

export interface PendingPairRequest {
  pendingId: string;
  connId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  clientSignPub: string;
  clientIp: string;
  sasCode: string;
  via: 'relay' | 'direct';
  channel: E2EEChannel;
  directWs?: WebSocket;
}

export interface HostDaemonOptions {
  store?: HostStore;
  piConfig?: PiConfigManager;
  indexer?: ReadOnlySessionIndexer;
  forceMockPi?: boolean;
  /** Default false: a valid one-time pairing link auto-approves immediately and is consumed. */
  requireSasConfirm?: boolean;
  onPairRequest?: (req: PendingPairRequest) => void;
  updatePublicKeys?: string[];
  updatePollIntervalMs?: number;
  heartbeatMs?: number;
  managedBySupervisor?: boolean;
  currentReleaseIdentity?: HostReleaseIdentity;
  onUpdateExit?: () => void;
  fetchImpl?: typeof fetch;
  piExecRunner?: ExecRunner;
}

interface ActivePeer {
  connId: string;
  deviceId: string;
  clientPubKey: string;
  via: 'relay' | 'direct';
  channel: E2EEChannel;
  directWs?: WebSocket;
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data);
}

// These operations can yield before starting Pi or acquiring a worker
// reservation, for example while looking up a session on a slow disk.
const RESTART_SENSITIVE = new Set<ClientRpcRequest['method']>([
  'sessions.create', 'sessions.prompt', 'sessions.rename', 'sessions.fork', 'sessions.rewind',
  'sessions.delete', 'sessions.setModel', 'sessions.compact', 'workspaces.gitCheckout', 'attachments.begin'
]);

export class PiGoHostDaemon {
  readonly store: HostStore;
  readonly piConfig: PiConfigManager;
  readonly indexer: ReadOnlySessionIndexer;
  readonly piRuntime: PiRuntimeManager;
  private readonly attachments: AttachmentStore;
  private readonly usageIndex: UsageReader;
  private shutdown = new AbortController();
  private readonly directories = new WorkspaceDirectoryCache();
  private git = this.createGitListings();
  readonly pool: SessionPool;
  readonly updater: HostUpdater;
  config: HostConfig;

  private readonly httpServer: http.Server;
  private readonly directWss: WebSocketServer;
  private readonly heartbeatMs: number;
  private relayWs: WebSocket | null = null;
  private relayRegistered = false;
  private restartCheck?: { id: string; finish: (allowed?: boolean) => void };
  private relayFleetSyncEnabled = true;
  private readonly sentRevocations = new Map<string, string>();
  private relayFailures = 0;
  private relayReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private diskScan?: { signal: AbortSignal; read: Promise<HostDiskUsageResult> };
  private readonly startedAt = new Date().toISOString();
  private cachedPiInfo: PiRuntimeInfo | null = null;
  private piUpdating = false;
  private pendingWrites = 0;
  private piInfoSequence = 0;
  private lastReportedWorkerCount = -1;

  private readonly operations = new OperationLog();
  private readonly sessionMutations = new Set<string>();
  private readonly checkingAttachments = new Map<string, { cancelled: boolean }>();
  private readonly peers = new Map<string, ActivePeer>();
  private readonly writers = new WeakMap<WebSocket, PeerWriter>();
  private readonly pendingPairs = new Map<string, {
    request: PendingPairRequest;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private activePairLink: { codeHash: string; expiresAt: number } | null = null;
  private desktopPairCode: { codeHash: string; expiresAt: number } | null = null;
  private readonly requireSasConfirm: boolean;
  private readonly onPairRequest?: (req: PendingPairRequest) => void;
  private readonly extraUpdatePublicKeys: string[];
  private readonly onUpdateExit?: () => void;

  constructor(opts: HostDaemonOptions = {}) {
    this.heartbeatMs = opts.heartbeatMs ?? 15_000;
    this.store = opts.store ?? new HostStore();
    this.config = this.store.loadOrCreateConfig();
    this.attachments = new AttachmentStore(this.store.configDir);
    this.piConfig = opts.piConfig ?? new PiConfigManager();
    this.indexer = opts.indexer ?? new ReadOnlySessionIndexer(undefined, this.piConfig.agentDir);
    this.usageIndex = createUsageService(this.indexer.sessionsRoot);
    this.requireSasConfirm = opts.requireSasConfirm ?? false;
    this.onPairRequest = opts.onPairRequest;
    this.extraUpdatePublicKeys = opts.updatePublicKeys ?? [];
    this.onUpdateExit = opts.onUpdateExit;
    this.piRuntime = new PiRuntimeManager({
      configDir: this.store.configDir,
      execRunner: opts.piExecRunner,
      getShutdownSignal: () => this.shutdown.signal,
      canActivate: () => !this.stopping && this.pool.busyWorkerCount === 0,
      onActivated: () => this.pool.recycleIdleWorkers()
    });
    this.pool = new SessionPool({
      maxWorkers: this.config.maxConcurrentWorkers,
      piCommand: this.config.piCommand,
      resolvePiCommand: () => this.piRuntime.resolveExecutable(this.config.piCommand)?.path ?? null,
      getShutdownSignal: () => this.shutdown.signal,
      agentDir: this.piConfig.agentDir,
      getPiSpawnArgs: (cwd, restoresTools) => {
        const rec = this.store.getPiProfileRecord();
        const profile = this.getEffectivePiProfile(rec);
        const managed = Boolean(rec.globalDefaults || (rec.overrideEnabled && rec.hostOverride));
        return workerSpawnArgs(profile, cwd, restoresTools && managed);
      },
      indexer: this.indexer,
      forceMock: opts.forceMockPi,
      onPendingRpcChange: () => this.syncWorkerTelemetryIfChanged(),
      onEvent: (sessionId, buffered) => {
        if (affectsHostUsage(buffered.event)) this.usageIndex.invalidate();
        this.broadcastToPeers({
          type: 'session_event',
          sessionId,
          seq: buffered.seq,
          ...(buffered.streamId ? { streamId: buffered.streamId } : {}),
          event: buffered.event
        });
        this.syncWorkerTelemetryIfChanged();
      },
      onUiRequest: (req) => {
        this.broadcastToPeers({
          type: 'extension_ui_request',
          sessionId: req.sessionId,
          requestId: req.requestId,
          kind: req.kind,
          payload: req.payload
        });
        this.syncWorkerTelemetryIfChanged();
      },
      onUiRequestResolved: (info) => {
        this.broadcastToPeers({
          type: 'ui_request_resolved',
          sessionId: info.sessionId,
          requestId: info.requestId
        });
        this.syncWorkerTelemetryIfChanged();
      }
    });

    this.updater = new HostUpdater({
      configDir: this.store.configDir,
      getRelayUrl: () => this.config.relayUrl,
      getTrustedPublicKeys: () => this.getTrustedUpdatePublicKeys(),
      isRelayTrusted: () => Boolean(this.config.relayUrl && this.config.relaySecret),
      getAutoUpdate: () => this.isAutoUpdateEnabled(),
      getActiveWorkerCount: () => this.pool.busyWorkerCount,
      isPiUpdating: () => this.piUpdating,
      getRestartBlocker: () => {
        if (this.pendingWrites) return '正在保存会话或工作区变更';
        if (this.attachments.hasPendingUploads()) return '有附件尚未发送，发送、移除或过期后继续';
        return this.pool.restartBlocker();
      },
      managedBySupervisor: opts.managedBySupervisor,
      currentIdentity: opts.currentReleaseIdentity,
      pollIntervalMs: opts.updatePollIntervalMs,
      fetchImpl: opts.fetchImpl,
      onStatusChange: (status) => {
        this.broadcastToPeers({ type: 'host_update_status', status });
        this.sendRelayTelemetry();
      },
      confirmRelayRestart: (slot, signal) => this.confirmRelayRestart(slot, signal),
      onRequestRestart: async () => {
        await this.stop();
        if (this.onUpdateExit) {
          this.onUpdateExit();
        } else {
          process.exit(HOST_UPDATE_EXIT_CODE);
        }
      }
    });

    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.directWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME_BYTES + 1024 });
    this.httpServer.on('upgrade', (req, socket, head) => {
      if (!this.httpServer.listening) return socket.destroy();
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/ws/direct') {
        this.directWss.handleUpgrade(req, socket, head, (ws) => this.onDirectSocket(ws, req));
      } else {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
      }
    });
  }

  private getTrustedUpdatePublicKeys(): string[] {
    const envKeys = (process.env.PI_GO_UPDATE_PUBLIC_KEYS || '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const cfgKeys = (this.config.updatePublicKeys || []).map((s) => s.trim()).filter(Boolean);
    return [...new Set([...this.extraUpdatePublicKeys, ...envKeys, ...cfgKeys])];
  }

  private isAutoUpdateEnabled(): boolean {
    if (typeof this.config.autoUpdate === 'boolean') return this.config.autoUpdate;
    const raw = (process.env.PI_GO_AUTO_UPDATE || '').trim().toLowerCase();
    if (raw === '0' || raw === 'false' || raw === 'off') return false;
    return true;
  }

  async start(): Promise<{ listenPort: number; listenHost: string; hostId: string }> {
    this.stopping = false;
    if (this.shutdown.signal.aborted) {
      this.shutdown = new AbortController();
      this.git = this.createGitListings();
    }
    const resolvedPi = this.piRuntime.resolveExecutable(this.config.piCommand);
    await preloadPiBuiltinCatalog({ piExecutablePath: resolvedPi?.path });
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.config.listenPort, this.config.listenHost, () => {
        this.httpServer.off('error', reject);
        resolve();
      });
    });
    const addr = this.httpServer.address();
    const listenPort = typeof addr === 'object' && addr ? addr.port : this.config.listenPort;
    if (this.config.relayUrl && this.config.relaySecret) {
      this.connectRelay();
    }
    this.attachments.start();
    fs.watchFile(this.store.devicesPath, { persistent: false, interval: 500 }, this.onDevicesChanged);
    this.updater.start();
    if (process.env.PI_GO_SUPERVISED === '1' && typeof process.send === 'function') {
      const st = this.updater.getStatus();
      process.send({
        type: 'pigo_host_healthy',
        version: st.currentVersion,
        buildId: st.currentBuildId
      });
    }
    return { listenPort, listenHost: this.config.listenHost, hostId: this.config.identity.id };
  }

  private createGitListings() {
    const reads = new GitReads(this.shutdown.signal);
    return { reads, changes: new GitChangeCache(undefined, reads), branches: new GitBranchCache(reads) };
  }

  private clearWorkspaceListings() {
    this.directories.clear();
    this.git.changes.clear();
    this.git.branches.clear();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.shutdown.abort();
    fs.unwatchFile(this.store.devicesPath, this.onDevicesChanged);
    this.activePairLink = null;
    this.desktopPairCode = null;
    this.attachments.stop();
    this.clearWorkspaceListings();
    this.updater.stop();
    if (this.relayReconnectTimer) {
      clearTimeout(this.relayReconnectTimer);
      this.relayReconnectTimer = null;
    }
    this.relayRegistered = false;
    const sockets = [...this.directWss.clients];
    if (this.relayWs) sockets.push(this.relayWs);
    this.relayWs = null;
    this.peers.clear();
    for (const id of this.pendingPairs.keys()) this.forgetPendingPair(id);
    await Promise.all([
      this.pool.stopAll(),
      this.git.reads.drain(),
      closeSocketServer(this.httpServer, sockets),
      this.piRuntime.drain(),
      this.usageIndex.close?.()
    ]);
  }

  startPairWindow(ttlSec = 60): { expiresAt: number; pairLink: string } {
    if (!Number.isInteger(ttlSec) || ttlSec < MIN_PAIR_TTL_SEC || ttlSec > MAX_PAIR_TTL_SEC) {
      throw new Error('Invalid pairing link lifetime');
    }
    const { pairLink, credentialHash: codeHash } = createPairingLink({
      hostId: this.config.identity.id,
      hostName: this.config.hostName,
      hostSignPub: this.config.identity.publicKey,
      relayUrl: process.env.PI_GO_PUBLIC_RELAY_URL?.trim() || this.config.relayUrl,
      localPort: this.getBoundPort()
    });
    const expiresAt = Date.now() + ttlSec * 1000;
    this.activePairLink = { codeHash, expiresAt };
    if (this.relayWs?.readyState === WebSocket.OPEN) {
      this.relayWs.send(JSON.stringify({ type: 'host_pair_code_register', linkVersion: 2, codeHash, ttlSec }));
    }
    return { pairLink, expiresAt };
  }

  listPendingPairs(): PendingPairRequest[] {
    return [...this.pendingPairs.values()].map(p => p.request);
  }

  private forgetPendingPair(id: string): void {
    const entry = this.pendingPairs.get(id);
    if (entry) clearTimeout(entry.timer);
    this.pendingPairs.delete(id);
  }

  private expirePendingPair(id: string): void {
    const entry = this.pendingPairs.get(id);
    if (entry) this.rejectPendingPair(entry.request, '等待宿主机批准超时，请重新配对');
  }

  decidePair(pendingId: string, approve: boolean): boolean {
    const entry = this.pendingPairs.get(pendingId);
    if (!entry) return false;
    // A sleeping machine can resume before the timeout callback is dispatched.
    if (Date.now() >= entry.expiresAt) {
      this.expirePendingPair(pendingId);
      return false;
    }
    const req = entry.request;
    const socket = req.via === 'relay' ? this.relayWs : req.directWs;
    if (socket?.readyState !== WebSocket.OPEN) {
      this.forgetPendingPair(pendingId);
      return false;
    }
    if (approve) {
      const addedDevice = this.store.addOrUpdateDevice({
        id: req.deviceId,
        name: req.deviceName,
        platform: req.platform,
        publicKey: req.clientSignPub
      });
      this.forgetPendingPair(pendingId);
      this.peers.set(req.connId, {
        connId: req.connId,
        deviceId: req.deviceId,
        clientPubKey: req.clientSignPub,
        via: req.via,
        channel: req.channel,
        directWs: req.directWs
      });
      if (req.via === 'relay' && this.relayWs?.readyState === WebSocket.OPEN) {
        this.relayWs.send(
          JSON.stringify({ type: 'relay_signal', connId: req.connId, payload: { type: 'pair_approved' } })
        );
        this.syncWhitelistToRelay();
      } else if (req.via === 'direct' && req.directWs?.readyState === WebSocket.OPEN) {
        req.directWs.send(JSON.stringify({ type: 'pair_approved' }));
        this.syncWhitelistToRelay();
      }
      this.pushTrustedDeviceToRelay(addedDevice);
      this.broadcastDevicesUpdated();
      return true;
    }

    this.rejectPendingPair(req, '宿主机拒绝了此设备的绑定请求');
    return true;
  }

  private rejectPendingPair(req: PendingPairRequest, reason: string): void {
    this.forgetPendingPair(req.pendingId);
    const payload = { type: 'pair_rejected', reason };
    if (req.via === 'relay' && this.relayWs?.readyState === WebSocket.OPEN) {
      this.relayWs.send(JSON.stringify({ type: 'relay_signal', connId: req.connId, payload }));
    } else if (req.via === 'direct' && req.directWs?.readyState === WebSocket.OPEN) {
      req.directWs.send(JSON.stringify(payload));
      req.directWs.close();
    }
  }

  private relayWhitelist(ws: WebSocket): string[] | null {
    try {
      return this.store.listDevices().map(d => d.publicKey);
    } catch (err) {
      // Retry registration after a transient disk failure. An empty whitelist
      // would cause the Relay to kick every trusted client as revoked.
      console.error('[pi-go] Cannot read device registry', err);
      ws.terminate();
      return null;
    }
  }

  syncWhitelistToRelay(): void {
    if (!this.relayWs || this.relayWs.readyState !== WebSocket.OPEN) return;
    const allowedClientPubKeys = this.relayWhitelist(this.relayWs);
    if (!allowedClientPubKeys) return;
    this.relayWs.send(JSON.stringify({ type: 'host_whitelist_sync', allowedClientPubKeys }));
  }

  private latestHostConfig(): HostConfig {
    const nextConfig = this.store.readConfig();
    if (!nextConfig || nextConfig.identity.id !== this.config.identity.id) {
      throw new Error('HOST_CONFIG_CHANGED: 宿主机配置已移除或身份已变更，请检查配置并重启');
    }
    return nextConfig;
  }

  private isFleetDeviceSyncEnabled(): boolean {
    return this.config.fleetDeviceSync !== false;
  }

  private evictPeersByPublicKey(publicKey: string): void {
    for (const [connId, peer] of [...this.peers.entries()]) {
      if (peer.clientPubKey !== publicKey) continue;
      this.peers.delete(connId);
      if (peer.via === 'direct' && peer.directWs) {
        try {
          peer.directWs.close(4003, 'Revoked');
        } catch {
          // ignore already closed socket
        }
      }
    }
  }

  // The CLI can remove a device in a separate process, including on a
  // direct-only Host. Poll the path because config edits replace the file.
  private readonly onDevicesChanged = (stat: fs.Stats) => {
    if (this.stopping || !stat.isFile()) return;
    let allowed: Set<string>;
    try {
      allowed = new Set(this.store.listDevices().map(d => d.publicKey));
    } catch (error) {
      // A transient registry error is not an instruction to revoke everyone.
      console.warn('[pi-go] Cannot reload device registry', String(error));
      return;
    }
    for (const peer of this.peers.values()) {
      if (!allowed.has(peer.clientPubKey)) this.evictPeersByPublicKey(peer.clientPubKey);
    }
    this.syncWhitelistToRelay();
    this.flushPendingRevocations();
    this.broadcastDevicesUpdated();
  };

  private pushTrustedDeviceToRelay(device: TrustedDeviceSummary): void {
    if (!this.isFleetDeviceSyncEnabled() || !this.relayFleetSyncEnabled) return;
    if (!this.relayWs || this.relayWs.readyState !== WebSocket.OPEN) return;
    this.relayWs.send(
      JSON.stringify({
        type: 'host_trusted_devices_push',
        op: 'upsert',
        device
      })
    );
  }

  private flushPendingRevocations(): void {
    const { relayUrl } = this.config;
    if (!relayUrl || !this.isFleetDeviceSyncEnabled() || !this.relayFleetSyncEnabled) return;
    if (!this.relayRegistered || this.relayWs?.readyState !== WebSocket.OPEN) return;
    try {
      const pending = this.store.pendingRevocations(relayUrl);
      let sent = false;
      for (const { publicKey, revokedAt } of pending) {
        // Older Relays only return a snapshot on the next registration.
        if (this.sentRevocations.get(publicKey) === revokedAt) continue;
        this.evictPeersByPublicKey(publicKey);
        this.relayWs.send(JSON.stringify({ type: 'host_trusted_devices_push', op: 'revoke', publicKey, revokedAt }));
        this.sentRevocations.set(publicKey, revokedAt);
        sent = true;
      }
      if (sent) this.syncWhitelistToRelay();
      if (!pending.length) this.sentRevocations.clear();
    } catch (err) {
      console.error('[pi-go] Cannot sync pending device removals', err);
    }
  }

  private broadcastDevicesUpdated(): void {
    try {
      this.broadcastToPeers({
        type: 'devices_updated',
        devices: this.store.listDevices(),
        fleetDeviceSync: this.isFleetDeviceSyncEnabled(),
        relayFleetSyncEnabled: this.relayFleetSyncEnabled
      });
    } catch {
      // ignore transient device store read failure
    }
  }

  private handleHubTrustedDevices(fleet: RelayFleetTrustedDevicesEnvelope): void {
    if (!this.isFleetDeviceSyncEnabled()) return;
    try {
      const merged = this.store.mergeFleetTrustedDevices(fleet, this.config.relayUrl);
      for (const pk of merged.revokedPubKeys) {
        this.evictPeersByPublicKey(pk);
      }
      if (merged.changed) {
        this.syncWhitelistToRelay();
        this.broadcastDevicesUpdated();
      }
    } catch (err) {
      console.error('[pi-go] Failed to merge Relay fleet trusted devices', err);
    }
  }

  private getBoundPort(): number {
    const addr = this.httpServer.address();
    return typeof addr === 'object' && addr ? addr.port : this.config.listenPort;
  }

  buildHubTelemetry(): HostHubTelemetry {
    const st = this.updater.getStatus();
    this.lastReportedWorkerCount = st.activeWorkerCount;
    return {
      hostVersion: st.currentVersion,
      hostBuildId: st.currentBuildId,
      managedBySupervisor: st.managedBySupervisor,
      trustMode: st.trustMode ?? (this.getTrustedUpdatePublicKeys().length > 0 ? 'signed' : 'relay'),
      updateState: st.state,
      autoUpdate: st.autoUpdate,
      ...(st.availableVersion ? { availableVersion: st.availableVersion } : {}),
      ...(st.availableBuildId ? { availableBuildId: st.availableBuildId } : {}),
      ...(st.stagedVersion ? { stagedVersion: st.stagedVersion } : {}),
      ...(st.stagedBuildId ? { stagedBuildId: st.stagedBuildId } : {}),
      ...(st.rollbackFrom ? { rollbackFrom: st.rollbackFrom } : {}),
      ...(st.lastError ? { lastError: st.lastError } : {}),
      ...(st.lastCheckedAt ? { lastCheckedAt: st.lastCheckedAt } : {}),
      activeWorkerCount: st.activeWorkerCount,
      ...(this.cachedPiInfo
        ? {
            piInstalled: this.cachedPiInfo.installed,
            piPackage: this.cachedPiInfo.packageName,
            ...(this.cachedPiInfo.currentVersion ? { piVersion: this.cachedPiInfo.currentVersion } : {}),
            ...(this.cachedPiInfo.latestVersion ? { piLatestVersion: this.cachedPiInfo.latestVersion } : {}),
            ...(typeof this.cachedPiInfo.updateAvailable === 'boolean'
              ? { piUpdateAvailable: this.cachedPiInfo.updateAvailable }
              : {}),
            ...(this.cachedPiInfo.error ? { piError: this.cachedPiInfo.error } : {})
          }
        : {}),
      ...(this.piUpdating ? { piUpdating: true } : {}),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      startedAt: this.startedAt
    };
  }

  private confirmRelayRestart(slot: HostReleaseSlot, signal: AbortSignal): Promise<boolean | undefined> {
    const ws = this.relayWs;
    if (!this.relayRegistered || ws?.readyState !== WebSocket.OPEN || signal.aborted) return Promise.resolve(undefined);
    this.restartCheck?.finish();
    const id = bytesToBase64Url(randomBytes(16));
    return new Promise(resolve => {
      const abort = () => finish();
      const timeout = setTimeout(abort, 10_000).unref();
      const finish = (allowed?: boolean) => {
        if (this.restartCheck?.id !== id) return;
        this.restartCheck = undefined;
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
        resolve(allowed);
      };
      this.restartCheck = { id, finish };
      signal.addEventListener('abort', abort, { once: true });
      const { version, buildId, sha256 } = slot;
      try {
        ws.send(JSON.stringify({ type: 'host_confirm_restart', id, version, buildId, sha256 }), err => {
          if (err) abort();
        });
      } catch {
        abort();
      }
    });
  }

  private sendRelayTelemetry(): void {
    if (!this.relayRegistered || !this.relayWs || this.relayWs.readyState !== WebSocket.OPEN) return;
    this.relayWs.send(
      JSON.stringify({
        type: 'host_telemetry',
        telemetry: this.buildHubTelemetry()
      })
    );
  }

  private syncWorkerTelemetryIfChanged(): void {
    const current = this.pool.busyWorkerCount;
    if (current !== this.lastReportedWorkerCount) {
      this.sendRelayTelemetry();
    }
  }

  private async refreshPiInfoForTelemetry(options: { checkLatest?: boolean; packageName?: string } = {}): Promise<PiRuntimeInfo> {
    const request = ++this.piInfoSequence;
    const info = await this.piRuntime.inspect(this.config.piCommand, options);
    if (request === this.piInfoSequence) {
      this.cachedPiInfo = info;
      this.sendRelayTelemetry();
    }
    return info;
  }

  /** The Hub and authenticated clients operate on the same installed Pi. */
  private async updatePiRuntime(packageSpec?: string): Promise<PiUpdateResult> {
    if (this.piUpdating) {
      return { ok: false, packageSpec: packageSpec ?? '', output: '', error: 'Pi 内核正在更新，请稍后重试' };
    }
    this.piUpdating = true;
    this.sendRelayTelemetry();
    try {
      const result = await this.piRuntime.installOrUpdate(this.config.piCommand, { packageSpec });
      if (result.ok) {
        const info = await this.refreshPiInfoForTelemetry();
        await preloadPiBuiltinCatalog({ force: true, piExecutablePath: info.binaryPath });
      }
      return result;
    } finally {
      this.piUpdating = false;
      this.sendRelayTelemetry();
    }
  }

  private async handleRelayHubCommand(commandId: string, command: RelayHubCommand, ws: WebSocket): Promise<void> {
    const sendResult = (payload: { ok: boolean; message?: string; error?: string }) => {
      if (this.relayWs !== ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: 'hub_command_result',
          commandId,
          ok: payload.ok,
          ...(payload.message ? { message: payload.message } : {}),
          ...(payload.error ? { error: payload.error } : {}),
          telemetry: this.buildHubTelemetry()
        })
      );
    };

    try {
      switch (command.action) {
        case 'host_check_update': {
          const st = await this.updater.checkForUpdate({
            applyIfAvailable: Boolean(command.applyIfAvailable),
            rollout: command.rollout,
            force: Boolean(command.force)
          });
          if (st.state === 'error' || st.state === 'disabled' || st.lastError) {
            sendResult({ ok: false, error: st.lastError || 'Host 更新检查失败' });
          } else {
            const msg =
              st.state === 'restarting'
                ? `正在重启切换至 v${st.stagedVersion} (${st.stagedBuildId})`
                : st.state === 'waiting_idle'
                  ? `已就绪 v${st.stagedVersion}，${st.waitingReason || '等待宿主机空闲后重启'}`
                  : st.state === 'staged'
                    ? `新版本 v${st.stagedVersion} 已下载并暂存`
                    : `已是最新 v${st.currentVersion} (${st.currentBuildId})`;
            sendResult({ ok: true, message: msg });
          }
          return;
        }
        case 'host_apply_update': {
          const st = await this.updater.applyStagedUpdate({ force: Boolean(command.force) });
          if (st.state === 'error' || st.state === 'disabled' || st.lastError) {
            sendResult({ ok: false, error: st.lastError || '应用宿主机更新失败' });
          } else {
            sendResult({
              ok: true,
              message:
                st.state === 'restarting'
                  ? `正在切换至 v${st.stagedVersion} 并重启`
                  : st.state === 'waiting_idle'
                    ? st.waitingReason || '等待宿主机空闲后自动切换'
                    : `当前状态: ${st.state}`
            });
          }
          return;
        }
        case 'pi_inspect': {
          const info = await this.refreshPiInfoForTelemetry({
            checkLatest: Boolean(command.checkLatest),
            packageName: command.packageName
          });
          sendResult({
            ok: !info.error,
            message: info.installed
              ? `Pi ${info.currentVersion ?? 'installed'}${info.latestVersion ? ` (latest ${info.latestVersion})` : ''}`
              : 'Pi 未安装',
            error: info.error
          });
          return;
        }
        case 'pi_update': {
          const res = await this.updatePiRuntime(command.packageSpec);
          sendResult({
            ok: res.ok,
            message: res.ok ? `Pi 已更新: ${res.previousVersion || '未安装'} -> ${res.currentVersion || '已安装'}` : undefined,
            error: res.error
          });
          return;
        }
      }
    } catch (err) {
      sendResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private connectRelay(): void {
    if (this.stopping || !this.config.relayUrl || !this.config.relaySecret) return;
    // The Hub treats registration with the target version as a successful
    // rollout. Don't advance the next Host during this candidate's probation.
    const releaseId = process.env.PI_GO_RELEASE_ID;
    if (releaseId && this.updater.releases.load().pending?.releaseId === releaseId) {
      this.relayReconnectTimer = setTimeout(() => {
        this.relayReconnectTimer = null;
        this.connectRelay();
      }, 250);
      return;
    }
    const wsBase = this.config.relayUrl.replace(/^http(s?):/, 'ws$1:').replace(/\/+$/, '');
    const wsUrl = wsBase.endsWith('/ws/host') ? wsBase : `${wsBase}/ws/host`;
    const ws = new WebSocket(wsUrl, { handshakeTimeout: 15_000 });
    this.relayWs = ws;
    this.relayRegistered = false;
    this.sentRevocations.clear();
    monitorSocket(ws, this.heartbeatMs, () => this.relayWs === ws && this.relayRegistered);
    ws.on('pong', data => {
      // Check for CLI removals on the periodic heartbeat, not on every
      // progress pong during a large history transfer.
      if (!data.length && this.relayWs === ws) this.flushPendingRevocations();
    });

    ws.on('open', () => {
      if (this.relayWs !== ws) return ws.terminate();
      const allowedClientPubKeys = this.relayWhitelist(ws);
      if (!allowedClientPubKeys) return;
      const fleetDeviceSync = this.isFleetDeviceSyncEnabled();
      let trustedDevices: TrustedDeviceSummary[] | undefined;
      if (fleetDeviceSync) {
        try {
          trustedDevices = this.store.listDevices();
        } catch {
          trustedDevices = undefined;
        }
      }
      ws.send(
        JSON.stringify({
          type: 'host_register',
          hostId: this.config.identity.id,
          hostName: this.config.hostName,
          hostSignPub: this.config.identity.publicKey,
          relaySecret: this.config.relaySecret,
          allowedClientPubKeys,
          fleetDeviceSync,
          ...(trustedDevices ? { trustedDevices } : {}),
          telemetry: this.buildHubTelemetry()
        })
      );
      if (this.activePairLink && Date.now() < this.activePairLink.expiresAt) {
        const remSec = Math.ceil((this.activePairLink.expiresAt - Date.now()) / 1000);
        ws.send(
          JSON.stringify({
            type: 'host_pair_code_register',
            linkVersion: 2,
            codeHash: this.activePairLink.codeHash,
            ttlSec: remSec
          })
        );
      }
    });

    ws.on('message', (raw, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (this.relayWs !== ws) return;
      if (isBinary) {
        try {
          const { connId, e2eeFrame } = unwrapRelayBinary(rawDataToUint8Array(raw));
          void this.handlePeerBinaryFrame(connId, e2eeFrame);
        } catch {
          // ignore malformed frame
        }
        return;
      }

      let msg: RelayServerToHostMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as RelayServerToHostMessage;
      } catch {
        return;
      }

      if (msg.type === 'host_registered' && msg.hostId === this.config.identity.id) {
        this.relayRegistered = true;
        this.relayFailures = 0;
        // Populate Pi version telemetry asynchronously without blocking registration
        void this.refreshPiInfoForTelemetry({ checkLatest: false }).catch(() => {
          // ignore local pi probe error
        });
      } else if (msg.type === 'hub_restart_confirmation') {
        if (this.restartCheck && this.restartCheck.id === msg.id) this.restartCheck.finish(msg.allowed === true);
      } else if (msg.type === 'hub_policy') {
        this.updater.setRelayPolicy(msg.policy);
        const nextRelayFleetSync = msg.policy.fleetDeviceSync !== false;
        if (nextRelayFleetSync !== this.relayFleetSyncEnabled) {
          this.relayFleetSyncEnabled = nextRelayFleetSync;
          this.broadcastDevicesUpdated();
        }
        this.flushPendingRevocations();
      } else if (msg.type === 'host_error') {
        // Retry unacknowledged removals on the next heartbeat.
        this.sentRevocations.clear();
      } else if (msg.type === 'hub_pi_defaults') {
        try {
          this.handleHubPiDefaults(msg.defaults);
        } catch (err) {
          // A damaged local file must not end the Relay connection or the Host.
          console.error('[pi-go] Cannot apply Relay Pi settings', err instanceof Error ? err.message : 'unknown error');
        }
      } else if (msg.type === 'hub_trusted_devices') {
        this.handleHubTrustedDevices(msg.fleet);
      } else if (msg.type === 'hub_command') {
        void this.handleRelayHubCommand(msg.commandId, msg.command, ws);
      } else if (msg.type === 'update_available' && msg.target === 'host') {
        this.updater.onRelayUpdateHint(msg.version, msg.buildId);
      } else if (msg.type === 'client_connected') {
        this.handleIncomingHello({
          connId: msg.connId,
          clientIp: msg.clientIp,
          hello: msg.hello,
          via: 'relay',
          viaPairCode: Boolean(msg.viaPairCode)
        });
      } else if (msg.type === 'client_disconnected') {
        this.peers.delete(msg.connId);
        for (const [pid, pending] of this.pendingPairs) {
          if (pending.request.via === 'relay' && pending.request.connId === msg.connId) this.forgetPendingPair(pid);
        }
      }
    });

    ws.on('close', () => {
      if (this.relayWs !== ws) return;
      this.relayWs = null;
      this.relayRegistered = false;
      this.restartCheck?.finish();
      // Relay routes are scoped to this socket. Direct clients survive its loss.
      for (const [id, peer] of this.peers) if (peer.via === 'relay') this.peers.delete(id);
      for (const [id, { request }] of this.pendingPairs) if (request.via === 'relay') this.forgetPendingPair(id);
      if (!this.stopping) {
        const delay = Math.min(30_000, 2000 * 2 ** Math.min(this.relayFailures++, 4));
        this.relayReconnectTimer = setTimeout(() => {
          this.relayReconnectTimer = null;
          this.connectRelay();
        }, delay * (0.75 + Math.random() * 0.25));
      }
    });
  }

  private isLoopback(req: IncomingMessage): boolean {
    const ip = req.socket.remoteAddress || '';
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size <= 16_384) chunks.push(chunk);
      }
      if (size > 16_384) return;
      const value = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // Interrupted and malformed requests must never open a pairing window.
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz') {
      try {
        const status = {
          ok: true,
          hostId: this.config.identity.id,
          hostName: this.config.hostName,
          relayConnected: this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN,
          trustedDevices: this.store.listDevices().length,
          workspaces: this.store.listWorkspaces().length
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status));
      } catch (err) {
        console.error('[pi-go] Cannot read Host registry', err);
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Host registry unavailable' }));
      }
      return;
    }

    if (url.pathname.startsWith('/__local/pair/')) {
      if (!this.isLoopback(req) || req.headers.origin !== undefined) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Loopback only' }));
        return;
      }
      // The native shell uses a separate endpoint so an older Host cannot
      // accidentally register a desktop code with the Relay as a CLI code.
      if (req.method === 'POST' && url.pathname === '/__local/pair/desktop') {
        if (req.headers.host !== '127.0.0.1:' + this.getBoundPort()) {
          res.writeHead(403).end();
          return;
        }
        const code = generateShortCode();
        this.desktopPairCode = { codeHash: hashShortCode(code), expiresAt: Date.now() + 60_000 };
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ code, hostSignPub: this.config.identity.publicKey }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/__local/pair/start') {
        void this.readJsonBody(req).then((body) => {
          if (!body || (body.ttlSec !== undefined && typeof body.ttlSec !== 'number')) {
            res.writeHead(400).end();
            return;
          }
          if (body.hostId !== undefined && body.hostId !== this.config.identity.id) {
            res.writeHead(409).end();
            return;
          }
          const win = this.startPairWindow(body.ttlSec);
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify(win));
        }).catch(() => res.writeHead(400).end());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/__local/pair/pending') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            pending: this.listPendingPairs().map((p) => ({
              pendingId: p.pendingId,
              deviceName: p.deviceName,
              platform: p.platform,
              clientIp: p.clientIp,
              sasCode: p.sasCode
            }))
          })
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/__local/pair/decide') {
        void this.readJsonBody(req).then((body) => {
          if (typeof body?.pendingId !== 'string' || typeof body.approve !== 'boolean') {
            res.writeHead(400).end();
            return;
          }
          const handled = this.decidePair(body.pendingId, body.approve);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ handled }));
        }).catch(err => {
          console.error('[pi-go] Cannot save pairing decision', err);
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ handled: false, error: 'Cannot save pairing decision' }));
        });
        return;
      }
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  }

  private onDirectSocket(ws: WebSocket, req: IncomingMessage): void {
    const clientIp = req.socket.remoteAddress || '127.0.0.1';
    let boundConnId: string | null = null;
    monitorSocket(ws, this.heartbeatMs, () => boundConnId !== null);

    ws.on('message', (raw, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (isBinary) {
        if (!boundConnId) return;
        void this.handlePeerBinaryFrame(boundConnId, rawDataToUint8Array(raw));
        return;
      }

      let msg: HandshakeInitMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as HandshakeInitMessage;
      } catch {
        return;
      }
      if (msg?.type === 'e2ee_hello' && !boundConnId) {
        boundConnId = msg.connId;
        this.handleIncomingHello({
          connId: msg.connId,
          clientIp,
          hello: msg,
          via: 'direct',
          loopback: this.isLoopback(req),
          viaPairCode: Boolean(msg.pairCodeHash),
          directWs: ws
        });
      }
    });

    ws.on('close', () => {
      if (boundConnId && this.peers.get(boundConnId)?.directWs === ws) this.peers.delete(boundConnId);
      for (const [id, { request }] of this.pendingPairs) {
        if (request.directWs === ws) this.forgetPendingPair(id);
      }
    });
  }

  private handleIncomingHello(params: {
    connId: string;
    clientIp: string;
    hello: HandshakeInitMessage;
    via: 'relay' | 'direct';
    viaPairCode: boolean;
    loopback?: boolean;
    directWs?: WebSocket;
  }): void {
    const rejectStorageFailure = (error: unknown) => {
      console.error('[pi-go] Cannot access device registry', error);
      if (params.via === 'relay' && this.relayWs?.readyState === WebSocket.OPEN) {
        this.relayWs.send(JSON.stringify({
          type: 'relay_signal', connId: params.connId,
          payload: { type: 'pair_rejected', retryable: true, reason: '无法读写设备列表，请检查宿主机存储后重试' }
        }));
      } else {
        params.directWs?.close(1011, 'Device registry unavailable');
      }
    };
    let trusted: boolean;
    try {
      trusted = this.store.isDeviceTrusted(params.hello.clientSignPub);
    } catch (error) {
      return rejectStorageFailure(error);
    }
    const localPair = params.via === 'direct' && params.loopback && this.desktopPairCode &&
      params.hello.pairCodeHash === this.desktopPairCode.codeHash;
    const pairCode = localPair ? this.desktopPairCode : this.activePairLink;
    const pairValid = params.viaPairCode && pairCode && Date.now() < pairCode.expiresAt &&
      params.hello.pairCodeHash === pairCode.codeHash;

    // A trusted reconnect carries no pairing credential. A new pairing attempt
    // must still consume a valid link even when the client is already trusted.
    if ((!trusted || params.viaPairCode) && !pairValid) {
      if (params.via === 'relay' && this.relayWs?.readyState === WebSocket.OPEN) {
        this.relayWs.send(
          JSON.stringify({
            type: 'relay_signal',
            connId: params.connId,
            payload: { type: 'pair_rejected', reason: '设备未授权或配对链接已过期' }
          })
        );
      } else {
        params.directWs?.close(4003, 'Unauthorized');
      }
      return;
    }

    const autoApprovePair = Boolean(!trusted && pairValid && !this.requireSasConfirm);
    const shouldPairPending = !trusted && !autoApprovePair;

    let ack;
    let channel: E2EEChannel;
    try {
      ({ ack, channel } = acceptClientHello({
        hello: params.hello,
        hostIdentity: this.config.identity,
        pairingPending: shouldPairPending
      }));
    } catch {
      params.directWs?.close(4003, 'Bad signature');
      return;
    }

    const consumeCredential = () => {
      if (!pairValid) return;
      if (localPair) {
        this.desktopPairCode = null;
      } else {
        this.activePairLink = null;
        if (this.relayWs?.readyState === WebSocket.OPEN) {
          this.relayWs.send(JSON.stringify({ type: 'host_pair_code_clear' }));
        }
      }
    };
    if (autoApprovePair) {
      let addedDevice: TrustedDeviceSummary;
      try {
        addedDevice = this.store.addOrUpdateDevice({
          id: params.hello.deviceId,
          name: params.hello.deviceName || '新设备',
          platform: params.hello.platform || 'web',
          publicKey: params.hello.clientSignPub
        });
      } catch (error) {
        return rejectStorageFailure(error);
      }
      consumeCredential();
      this.peers.set(params.connId, {
        connId: params.connId,
        deviceId: params.hello.deviceId,
        clientPubKey: params.hello.clientSignPub,
        via: params.via,
        channel,
        directWs: params.directWs
      });
      if (params.via === 'relay' && this.relayWs?.readyState === WebSocket.OPEN) {
        this.relayWs.send(JSON.stringify({ type: 'relay_signal', connId: params.connId, payload: ack }));
        this.relayWs.send(
          JSON.stringify({ type: 'relay_signal', connId: params.connId, payload: { type: 'pair_approved' } })
        );
        this.syncWhitelistToRelay();
      } else if (params.directWs?.readyState === WebSocket.OPEN) {
        params.directWs.send(JSON.stringify(ack));
        this.syncWhitelistToRelay();
      }
      this.pushTrustedDeviceToRelay(addedDevice);
      this.broadcastDevicesUpdated();
      console.log(
        `[pi-go] Paired & trusted "${params.hello.deviceName || '新设备'}" (${params.hello.platform || 'web'}, IP ${params.clientIp}) via one-time pairing`
      );
      return;
    }

    // A manual confirmation belongs to one request. A newer link can be
    // issued before it is approved, so reserve this link at handshake time.
    consumeCredential();
    if (params.via === 'relay' && this.relayWs?.readyState === WebSocket.OPEN) {
      this.relayWs.send(JSON.stringify({ type: 'relay_signal', connId: params.connId, payload: ack }));
    } else if (params.directWs?.readyState === WebSocket.OPEN) {
      params.directWs.send(JSON.stringify(ack));
    }

    if (trusted) {
      this.peers.set(params.connId, {
        connId: params.connId,
        deviceId: params.hello.deviceId,
        clientPubKey: params.hello.clientSignPub,
        via: params.via,
        channel,
        directWs: params.directWs
      });
      return;
    }

    const pendingId = `pair-${bytesToBase64Url(randomBytes(6))}`;
    const pendingReq: PendingPairRequest = {
      pendingId,
      connId: params.connId,
      deviceId: params.hello.deviceId,
      deviceName: params.hello.deviceName || '新设备',
      platform: params.hello.platform || 'web',
      clientSignPub: params.hello.clientSignPub,
      clientIp: params.clientIp,
      sasCode: channel.sasCode,
      via: params.via,
      channel,
      directWs: params.directWs
    };
    const timer = setTimeout(() => this.expirePendingPair(pendingId), PAIR_APPROVAL_TIMEOUT_MS);
    timer.unref();
    this.pendingPairs.set(pendingId, { request: pendingReq, expiresAt: Date.now() + PAIR_APPROVAL_TIMEOUT_MS, timer });

    // Notify existing already-trusted devices so the owner can approve remotely too!
    this.broadcastToPeers({
      type: 'pair_request_incoming',
      pendingId,
      deviceName: pendingReq.deviceName,
      platform: pendingReq.platform,
      clientIp: pendingReq.clientIp,
      sasCode: pendingReq.sasCode
    });
    this.onPairRequest?.(pendingReq);
  }

  private writerFor(peer: ActivePeer): PeerWriter | undefined {
    // A long-running RPC may finish after the peer was revoked or replaced.
    if (this.peers.get(peer.connId) !== peer) return;
    const relay = peer.via === 'relay';
    const ws = relay ? this.relayWs : peer.directWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    let writer = this.writers.get(ws);
    if (!writer) {
      writer = new PeerWriter(ws, relay ? 'shared' : 'client',
        channel => this.peers.get(channel.connId)?.channel === channel);
      this.writers.set(ws, writer);
    }
    return writer;
  }

  private sendToPeer(peer: ActivePeer, msg: HostRpcMessage): void {
    this.writerFor(peer)?.send(peer.channel, msg);
  }

  private broadcastToPeers(msg: HostRpcMessage): void {
    for (const peer of this.peers.values()) {
      this.sendToPeer(peer, msg);
    }
  }

  private async handlePeerBinaryFrame(connId: string, e2eeFrame: Uint8Array): Promise<void> {
    const peer = this.peers.get(connId);
    if (!peer) return;
    let req: ClientRpcRequest | null;
    try {
      req = peer.channel.decryptJson<ClientRpcRequest>(e2eeFrame);
    } catch {
      return;
    }
    if (!req) return; // partial chunk, waiting for remaining chunks

    const respond = async () => {
      const data = await this.dispatchRpc(req, peer.clientPubKey);
      this.sendToPeer(peer, { type: 'rpc_response', id: req.id, ok: true, data });
    };
    try {
      if (req.method === 'sessions.get') await this.writerFor(peer)?.readPage(peer.channel, respond);
      else await respond();
    } catch (err) {
      this.sendToPeer(peer, {
        type: 'rpc_response',
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private async dispatchRpc(req: ClientRpcRequest, device = 'local'): Promise<unknown> {
    if (req.method === 'sessions.operation') return this.operations.status(device, req.params.operationId);
    const writing = RESTART_SENSITIVE.has(req.method);
    if (writing) this.pendingWrites++;
    try {
      if (req.method === 'sessions.create' || req.method === 'sessions.prompt') {
        return await this.operations.execute(device, req, () => this.runRpc(req, device));
      }
      return await this.runRpc(req, device);
    } finally {
      if (writing) this.pendingWrites--;
    }
  }

  private async runRpc(req: ClientRpcRequest, device: string): Promise<unknown> {
    // JSON from another client does not inherit our TypeScript guarantees.
    // Reject malformed input before spawning Pi, claiming files or creating a
    // session. An empty string is valid for attachment-only messages.
    if (req.method === 'sessions.create' || req.method === 'sessions.prompt') {
      const text = req.method === 'sessions.create' ? req.params?.prompt : req.params?.text;
      if (typeof text !== 'string') throw new Error('INVALID_PROMPT: 消息内容必须是文本');
    }
    const sid = req.method === 'attachments.begin' ? req.params?.target?.sessionId :
      'params' in req && req.params && 'sessionId' in req.params ? req.params.sessionId : undefined;
    // A setup or fork may itself be waiting for an extension dialog.
    const dialog = req.method === 'extensionUi.respond' || req.method === 'extensionUi.list';
    const mutating = req.method === 'sessions.delete' || req.method === 'sessions.rewind' || req.method === 'sessions.fork';
    const writingPrompt = mutating || req.method === 'sessions.prompt';
    const checkAvailable = () => {
      if (sid && ((!dialog && this.sessionMutations.has(sid)) || this.pool.isStoppingForFileChange(sid) ||
          (writingPrompt && this.checkingAttachments.has(sid)))) {
        throw new Error('SESSION_BUSY: 会话正在变更，请稍后重试');
      }
    };
    checkAvailable();
    // Retire a previous profile before deciding whether this request needs
    // a disk lookup. Upload verification checks again at submission time.
    if (sid && (req.method === 'sessions.prompt' || req.method === 'sessions.fork' ||
        req.method === 'sessions.compact' || req.method === 'sessions.setModel')) {
      this.pool.releaseForPendingReload(sid);
    }
    const apply = () => this.applyRpc(req, device);
    if (sid && mutating) {
      // Reserve before the first yield so a new prompt cannot be accepted
      // into a session that is about to be removed or rewritten.
      this.sessionMutations.add(sid);
      try {
        if (req.method === 'sessions.fork' && this.pool.hasWorker(sid)) return await apply();
        return await this.indexer.withSessionLookup(sid, apply, this.shutdown.signal);
      } finally {
        this.usageIndex.invalidate();
        // A refresh after a delete/rewind must not join an older measurement.
        this.diskScan = undefined;
        this.sessionMutations.delete(sid);
      }
    }
    if (req.method === 'sessions.prompt' && req.params.attachmentIds !== undefined) return apply();
    if (sid && req.method === 'sessions.abort') {
      const check = this.checkingAttachments.get(sid);
      if (check) {
        check.cancelled = true;
        if (!this.pool.hasWorker(sid)) return { ok: true, aborted: true };
      }
    }
    const needsFile = req.method === 'sessions.prompt' || req.method === 'sessions.setModel' ||
      req.method === 'sessions.compact' || req.method === 'sessions.rename' ||
      req.method === 'sessions.abort' || req.method === 'attachments.begin';
    if (!sid || !needsFile || this.pool.hasWorker(sid)) return apply();
    return this.indexer.withSessionLookup(sid, () => {
      // Another device may have started an operation while scanning.
      checkAvailable();
      return apply();
    }, this.shutdown.signal);
  }

  private async startSession(
    req: Extract<ClientRpcRequest, { method: 'sessions.create' }>, sessionId: string, publish?: () => AttachmentMessage
  ) {
    const cwd = this.resolveWorkspaceDirForCreate(req.params.workspaceId);
    const rawModel = typeof req.params.model === 'string' ? req.params.model.trim() : '';
    const rawThinking = typeof req.params.thinkingLevel === 'string' ? req.params.thinkingLevel.trim() : '';
    if (rawModel && !rawModel.includes('/')) {
      throw new Error(`MODEL_CONFIG_INVALID: 模型格式无效 (${rawModel})，应为 provider/modelId`);
    }

    const worker = this.pool.ensureWorker(sessionId, cwd, { create: true });

    // The file is already visible to other clients while settings are
    // applied. Don't accept a second writer into a session we may roll back.
    this.sessionMutations.add(sessionId);
    let stage: 'model' | 'thinking' | 'attachments' = 'model';
    let prompt;
    try {
      if (rawModel) {
        const [provider, ...rest] = rawModel.split('/');
        await this.pool.sendRpc(sessionId, cwd, { type: 'set_model', provider, modelId: rest.join('/') });
      }
      if (rawThinking) {
        stage = 'thinking';
        await this.pool.sendRpc(sessionId, cwd, { type: 'set_thinking_level', level: rawThinking });
      }
      stage = 'attachments';
      this.shutdown.signal.throwIfAborted();
      if (worker.terminated) throw new Error('PI_WORKER_STOPPED: 启动会话时 Pi 已退出');
      if (publish) this.pool.ensureWorker(sessionId, cwd, { write: true });
      prompt = publish ? publish() : { message: req.params.prompt };
    } catch (err) {
      // The file may no longer belong to this attempt. Never roll it back.
      if (err instanceof SessionFileChangedError) throw err;
      const reason = stage === 'attachments' ? '无法提交附件' : stage === 'model'
        ? `MODEL_SET_FAILED: 无法切换到指定模型 ${rawModel}`
        : `THINKING_LEVEL_SET_FAILED: 无法设置推理等级 ${rawThinking}`;
      let cleanup = '';
      try {
        await this.pool.stopWorkerAndWait(sessionId);
        const page = this.indexer.readSessionPage(sessionId, { rangesOnly: true, tailTurns: 1 });
        if (page.totalTurns === 0) {
          const result = this.indexer.deleteSessionFileDetailed(sessionId);
          if (result.status === 'io_error') throw new Error(result.error);
          if (result.status === 'conflict') throw new Error('SESSION_CONFLICT');
        }
      } catch (stopError) {
        cleanup = `，会话保留待检查 (${stopError instanceof Error ? stopError.message : String(stopError)})`;
      }
      throw new Error(`${reason} (${err instanceof Error ? err.message : String(err)})${cleanup}`);
    } finally {
      this.sessionMutations.delete(sessionId);
    }

    // Submit in the same turn as publication, then release the upload
    // reservation while Pi is processing the message.
    const response = this.pool.sendRpc(sessionId, cwd, { type: 'prompt', ...prompt }).then(result => {
      void this.maybeAutoSummarizeTitle(sessionId, cwd, req.params.prompt);
      return { sessionId, result };
    });
    return { response };
  }

  private async applyRpc(req: ClientRpcRequest, device: string): Promise<unknown> {
    switch (req.method) {
      case 'attachments.begin': {
        const target = req.params.target;
        attachmentTargetKey(target);
        if (target.sessionId) this.resolveSessionCwd(target.sessionId);
        else this.resolveWorkspaceDirForCreate(target.workspaceId);
        return this.attachments.begin(device, req.params);
      }
      case 'attachments.write':
        return this.attachments.write(device, req.params.uploadId, req.params.offset, req.params.data);
      case 'attachments.finish':
        return this.attachments.finish(device, req.params.uploadId);
      case 'attachments.cancel':
        return this.attachments.cancel(device, req.params.uploadId);

      case 'host.info': {
        const updateStatus = this.updater.getStatus();
        return {
          hostId: this.config.identity.id,
          hostName: this.config.hostName,
          hostSignPub: this.config.identity.publicKey,
          attachmentsVersion: 1,
          attachmentRecall: true,
          platform: process.platform,
          relayUrl: this.config.relayUrl,
          relayConnected: this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN,
          titleSummaryModel: this.config.titleSummaryModel || '',
          version: updateStatus.currentVersion,
          buildId: updateStatus.currentBuildId,
          autoUpdate: updateStatus.autoUpdate,
          updateStatus
        };
      }

      case 'host.updateSettings': {
        // Merge only the requested fields into the latest disk config. The CLI
        // can change relay settings and update keys while this daemon runs.
        const nextConfig = this.latestHostConfig();
        if (req.params.titleSummaryModel !== undefined) {
          const nextModel = req.params.titleSummaryModel.trim();
          if (nextModel) {
            nextConfig.titleSummaryModel = nextModel;
          } else {
            delete nextConfig.titleSummaryModel;
          }
        }
        if (typeof req.params.autoUpdate === 'boolean') {
          nextConfig.autoUpdate = req.params.autoUpdate;
        }
        this.store.saveConfig(nextConfig);
        const autoUpdateChanged = nextConfig.autoUpdate !== this.config.autoUpdate;
        this.config = {
          ...this.config,
          titleSummaryModel: nextConfig.titleSummaryModel,
          autoUpdate: nextConfig.autoUpdate
        };
        if (autoUpdateChanged) {
          this.updater.onConfigChanged();
        }
        return {
          titleSummaryModel: this.config.titleSummaryModel || '',
          autoUpdate: this.isAutoUpdateEnabled(),
          updateStatus: this.updater.getStatus()
        };
      }

      case 'host.updateStatus':
        return this.updater.getStatus();

      case 'host.checkUpdate':
        return this.updater.checkForUpdate({
          applyIfAvailable: req.params?.applyIfAvailable
        });

      case 'host.applyUpdate':
        return this.updater.applyStagedUpdate({
          force: Boolean(req.params?.force)
        });

      case 'host.piInfo':
        return this.refreshPiInfoForTelemetry({
          checkLatest: Boolean(req.params?.checkLatest),
          packageName: req.params?.packageName
        });

      case 'host.updatePi':
        return this.updatePiRuntime(req.params?.packageSpec);

      case 'workspaces.list':
        return { workspaces: this.store.listWorkspaces() };

      case 'workspaces.add':
        return this.store.addWorkspaceDetailed(req.params.path, req.params.name);

      case 'workspaces.rename':
        return { workspace: this.store.renameWorkspace(req.params.id, req.params.name) };

      case 'workspaces.remove': {
        this.clearWorkspaceListings();
        const removed = this.store.removeWorkspace(req.params.id);
        if (removed) this.attachments.discardTarget({ workspaceId: req.params.id });
        return { removed };
      }

      case 'workspaces.files': {
        const ws = this.store.listWorkspaces().find((w) => w.id === req.params.workspaceId);
        if (!ws) throw new Error(`Workspace not found: ${req.params.workspaceId}`);
        return listWorkspaceFiles(ws.path, req.params.subPath, req.params, this.directories);
      }

      case 'workspaces.readFile': {
        const ws = this.store.listWorkspaces().find((w) => w.id === req.params.workspaceId);
        if (!ws) throw new Error(`Workspace not found: ${req.params.workspaceId}`);
        return readWorkspaceFile(ws.path, req.params.relativePath);
      }

      case 'workspaces.gitChanges': {
        const ws = this.store.listWorkspaces().find((w) => w.id === req.params.workspaceId);
        if (!ws) throw new Error(`Workspace not found: ${req.params.workspaceId}`);
        return getWorkspaceGitChanges(ws.path, req.params, this.git.changes);
      }

      case 'workspaces.gitBranches': {
        const ws = this.store.listWorkspaces().find((w) => w.id === req.params.workspaceId);
        if (!ws) throw new Error(`Workspace not found: ${req.params.workspaceId}`);
        return getWorkspaceGitBranches(ws.path, req.params.page, this.git.branches);
      }

      case 'workspaces.gitCheckout': {
        const ws = this.store.listWorkspaces().find((w) => w.id === req.params.workspaceId);
        if (!ws) throw new Error(`Workspace not found: ${req.params.workspaceId}`);
        return checkoutWorkspaceGitBranch(ws.path, req.params.branch, Boolean(req.params.create),
          (root, change) => this.pool.withWorktreeChange(root, change), req.params.refreshSeparately === true)
          .finally(() => this.clearWorkspaceListings());
      }

      case 'directoryPicker.list':
        return listHostDirectory(req.params.path, req.params, this.directories);

      case 'directoryPicker.createDirectory':
        return createHostDirectory(req.params.parentPath, req.params.name);

      case 'sessions.list': {
        const signal = this.shutdown.signal;
        const listings = await this.indexer.prepareSessionList(signal);
        signal.throwIfAborted();
        const metaMap = this.store.getSessionMetaMap();
        const workspaces = this.store.listWorkspaces();
        const diskSessions = this.indexer.sessionSummaries(listings, workspaces, this.pool.getRunningSessionIds());
        const byId = new Map(diskSessions.map((s) => [s.id, s]));
        for (const live of this.pool.listLiveWorkerSessions(workspaces)) {
          if (!byId.has(live.id)) {
            byId.set(live.id, live);
          }
        }
        const all = [...byId.values()]
          .map((s) => {
            const meta = metaMap[s.id];
            return meta ? { ...s, pinned: Boolean(meta.pinned), archived: Boolean(meta.archived) } : s;
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const sessions = req.params?.workspaceId
          ? all.filter((s) => s.workspaceId === req.params?.workspaceId)
          : all;
        return { sessions };
      }

      case 'sessions.get': {
        const { sessionId, lastSeq, streamId, beforeEntryIndex, afterEntryIndex, firstTurn } = req.params;
        const backfill = typeof beforeEntryIndex === 'number' || typeof afterEntryIndex === 'number' ||
          typeof firstTurn === 'number';
        const resume = !backfill && typeof lastSeq === 'number';
        if (resume) {
          const replay = this.pool.replay(sessionId, lastSeq, streamId);
          if (replay.mode === 'delta') {
            return {
              mode: 'delta', events: replay.events, maxSeq: replay.maxSeq,
              ...(replay.streamId ? { streamId: replay.streamId } : {}),
              running: this.pool.getRunningSessionIds().has(sessionId)
            };
          }
        }

        const page = await this.indexer.readSessionPageAsync(sessionId, req.params, this.shutdown.signal);
        // A worker may finish or restart during the directory scan. Pair the
        // resulting snapshot with its current stream, not the previous one.
        const active = this.pool.getActiveWorkerInfo(sessionId);
        const cursor = active || resume ? this.pool.replay(sessionId, Number.MAX_SAFE_INTEGER) : undefined;
        return {
          mode: 'snapshot', ...page, maxSeq: cursor?.maxSeq ?? 0,
          ...(cursor?.streamId ? { streamId: cursor.streamId } : {}),
          running: active?.running ?? false
        };
      }

      case 'sessions.tree':
        return this.indexer.buildSessionTreeAsync(req.params.sessionId, this.shutdown.signal, req.params.summaryOnly === true);

      case 'sessions.ctxStatus': {
        const sid = req.params?.sessionId;
        let cwd: string | (() => string);
        if (sid) {
          cwd = () => this.resolveSessionCwd(sid);
        } else if (req.params?.workspaceId) {
          cwd = this.resolveWorkspaceDirForCreate(req.params.workspaceId);
        } else {
          const firstWs = this.store.listWorkspaces().find((w) => {
            try {
              return fs.statSync(path.resolve(w.path)).isDirectory();
            } catch {
              return false;
            }
          });
          cwd = firstWs ? path.resolve(firstWs.path) : os.homedir();
        }
        return this.pool.queryCtxStatus(sid, cwd, { refresh: req.params?.refresh });
      }

      case 'sessions.create': {
        const sessionId = `sess-${bytesToBase64Url(randomBytes(8))}`;
        const { workspaceId, prompt, attachmentIds } = req.params;
        const start = (publish?: () => AttachmentMessage) => this.indexer.withSessionLookup(
          sessionId, () => this.startSession(req, sessionId, publish), this.shutdown.signal
        );
        // A slow or invalid upload must not occupy a Pi slot, evict an idle
        // conversation or leave a provisional session in another client.
        const submitted = attachmentIds === undefined ? await start() : await this.attachments.withVerified(
          device, { workspaceId }, prompt, attachmentIds, () => this.getEffectivePiProfile().blockImages, start
        );
        return submitted.response;
      }

      case 'sessions.prompt': {
        const { sessionId, text, attachmentIds, streamingBehavior } = req.params;
        const send = (cwd: string, prompt: AttachmentMessage) => this.pool.sendRpc(sessionId, cwd, {
          type: 'prompt', ...prompt, ...(streamingBehavior ? { streamingBehavior } : {})
        });
        if (attachmentIds === undefined) return send(this.resolveSessionCwd(sessionId), { message: text });

        // Reserve before either the first file read or the directory walk.
        // Readers and aborts stay available while the uploads are checked.
        const check = { cancelled: false };
        const { signal } = this.shutdown;
        this.checkingAttachments.set(sessionId, check);
        try {
          const submitted = await this.attachments.withVerified(
            device, { sessionId }, text, attachmentIds, () => this.getEffectivePiProfile().blockImages, publish => {
              const submit = () => {
                signal.throwIfAborted();
                if (check.cancelled) throw new Error('ATTACHMENTS_ABORTED: 已中止发送附件');
                const cwd = this.resolveSessionCwd(sessionId);
                // Capacity, the selected worktree and Pi availability must
                // be confirmed before consuming the one-use upload IDs.
                this.pool.ensureWorker(sessionId, cwd, { write: true });
                // Release the reservation after submission, before Pi replies.
                return { response: send(cwd, publish()) };
              };
              this.pool.releaseForPendingReload(sessionId);
              return this.pool.hasWorker(sessionId) ? submit() :
                this.indexer.withSessionLookup(sessionId, submit, signal);
            }
          );
          return submitted.response;
        } finally {
          this.checkingAttachments.delete(sessionId);
        }
      }

      case 'sessions.abort': {
        const cwd = this.resolveSessionCwd(req.params.sessionId, {
          requireExistingDir: !this.pool.hasWorker(req.params.sessionId)
        });
        // A second device may already have stopped this turn. Starting a
        // process just to abort it can evict an unrelated session.
        if (!this.pool.hasWorker(req.params.sessionId)) {
          return { ok: true, alreadyStopped: true };
        }
        return this.pool.sendRpc(req.params.sessionId, cwd, { type: 'abort' });
      }

      case 'sessions.compact': {
        const cwd = this.resolveSessionCwd(req.params.sessionId);
        return this.pool.sendRpc(req.params.sessionId, cwd, { type: 'compact' });
      }

      case 'sessions.rename': {
        const title = String(req.params.title || '').trim();
        if (!title) throw new Error('Session title cannot be empty');
        const cwd = this.resolveSessionCwd(req.params.sessionId, { requireExistingDir: false });
        const res = await this.saveSessionTitle(req.params.sessionId, cwd, title);
        this.broadcastToPeers({
          type: 'session_event',
          sessionId: req.params.sessionId,
          seq: 0,
          event: { type: 'session_renamed', title }
        });
        return res;
      }

      case 'sessions.setMeta': {
        const meta = this.store.setSessionMeta(req.params.sessionId, {
          ...(req.params.pinned !== undefined ? { pinned: req.params.pinned } : {}),
          ...(req.params.archived !== undefined ? { archived: req.params.archived } : {})
        });
        this.broadcastToPeers({
          type: 'session_event',
          sessionId: req.params.sessionId,
          seq: 0,
          event: {
            type: 'session_meta_updated',
            pinned: Boolean(meta.pinned),
            archived: Boolean(meta.archived)
          }
        });
        return { ok: true, sessionId: req.params.sessionId, meta };
      }

      case 'sessions.delete': {
        const sid = req.params.sessionId;
        const preLookup = this.indexer.resolveSessionFile(sid);
        if (preLookup.status === 'conflict') {
          throw new SessionConflictError(
            sid,
            preLookup.matches.map((m) => m.filePath)
          );
        }
        if (preLookup.status === 'unreadable') {
          throw new SessionReadError(sid, preLookup.unreadablePaths, preLookup.error);
        }
        // Fail before stopping a live worker or deleting its file if the
        // associated metadata cannot be read for cleanup.
        const hadMeta = Boolean(this.store.getSessionMetaMap()[sid]);
        const hadLiveWorker = Boolean(this.pool.getActiveWorkerInfo(sid));
        await this.pool.stopWorkerAndWait(sid, 2000, { discardUnmaterialized: true });
        const delResult = await this.indexer.withSessionLookup(
          sid, () => this.indexer.deleteSessionFileDetailed(sid), this.shutdown.signal
        );
        if (delResult.status === 'conflict') {
          throw new SessionConflictError(sid, delResult.paths);
        }
        if (delResult.status === 'io_error') {
          if (delResult.unreadablePaths?.length) {
            throw new SessionReadError(sid, delResult.unreadablePaths, delResult.error);
          }
          throw new Error(`SESSION_DELETE_FAILED: 无法删除会话文件 (${delResult.error})`);
        }
        this.attachments.discardTarget({ sessionId: sid });
        const deleted = delResult.status === 'deleted' || hadLiveWorker;
        if (deleted || hadMeta) {
          this.store.deleteSessionMeta(sid);
          this.broadcastToPeers({
            type: 'session_event',
            sessionId: sid,
            seq: 0,
            event: { type: 'session_deleted' }
          });
        }
        return deleted ? { ok: true, deleted: true, status: 'deleted' } :
          { ok: true, deleted: false, status: 'not_found', alreadyGone: true };
      }

      case 'host.usage':
        return this.usageIndex.report(req.params?.range, req.params?.refresh === true);

      case 'host.diskUsage':
        return this.measureHostDiskUsage();

      case 'sessions.fork': {
        const oldSid = req.params.sessionId;
        const cwd = this.resolveSessionCwd(oldSid);
        let entryId = typeof req.params.entryId === 'string' ? req.params.entryId.trim() : '';
        const hasIndexFromEnd =
          typeof req.params.userIndexFromEnd === 'number' &&
          Number.isInteger(req.params.userIndexFromEnd) &&
          req.params.userIndexFromEnd >= 0;
        const expectedText = typeof req.params.expectedText === 'string' ? req.params.expectedText.trim() : '';

        if (!entryId) {
          const fmRes = (await this.pool.sendRpc(oldSid, cwd, { type: 'get_fork_messages' })) as
            | { messages?: Array<{ entryId?: string; text?: string }> }
            | undefined;
          const msgs = (Array.isArray(fmRes?.messages) ? fmRes.messages : []).filter(
            (m): m is { entryId: string; text?: string } => typeof m?.entryId === 'string' && Boolean(m.entryId.trim())
          );

          if (hasIndexFromEnd) {
            const idx = msgs.length - 1 - req.params.userIndexFromEnd!;
            const picked = idx >= 0 && idx < msgs.length ? msgs[idx] : undefined;
            if (picked && (!expectedText || picked.text?.trim() === expectedText)) {
              entryId = picked.entryId.trim();
            } else {
              const diskMatch = this.indexer.findUserMessageEntry(oldSid, {
                userIndexFromEnd: req.params.userIndexFromEnd,
                expectedText: req.params.expectedText
              });
              if (!diskMatch?.entryId) throw new Error('FORK_ENTRY_NOT_FOUND: 未找到要分叉的消息，请刷新后重试');
              entryId = diskMatch.entryId;
            }
          }

          if (!entryId) {
            const latest = msgs[msgs.length - 1];
            if (!latest?.entryId) {
              throw new Error('FORK_NO_MESSAGES: 当前会话没有可供分叉的历史消息');
            }
            entryId = latest.entryId.trim();
          }
        }

        const forkRes = await this.pool.forkSession(oldSid, cwd, entryId);
        if (forkRes.cancelled) return { ok: true, ...forkRes, oldSessionId: oldSid, entryId };
        const matchedWs = workspaceLookup(this.store.listWorkspaces())(cwd);

        return {
          ok: true,
          ...forkRes,
          oldSessionId: oldSid,
          workspaceId: matchedWs?.id,
          entryId,
          attachments: forkRes.text ? await this.attachments.retained.restore(device, forkRes.sessionId, forkRes.text, false) : undefined
        };
      }

      case 'sessions.rewind': {
        const sid = req.params.sessionId;
        this.resolveSessionCwd(sid);
        let storedText = '';
        const rewind = this.indexer.prepareRewind(sid, req.params, text => { storedText = text; });
        const attachments = await this.attachments.retained.restore(device, sid, storedText, !!req.params.requireAttachments);
        if (req.params.requireAttachments && !attachments?.length) {
          throw new Error('未找到原附件，已保留原对话。请重新选择文件');
        }
        if (req.params.requireAttachments && attachments) {
          this.attachments.validate(device, { sessionId: sid }, attachments.map(f => f.uploadId),
            this.getEffectivePiProfile().blockImages);
        }
        await this.pool.stopWorkerAndWait(sid);
        const res = rewind();
        this.broadcastToPeers({
          type: 'session_event', sessionId: sid, seq: 0,
          event: { type: 'session_rewound', remainingTurns: res.remainingTurns }
        });
        return {
          ok: true,
          sessionId: sid,
          ...res,
          attachments
        };
      }

      case 'sessions.setModel': {
        const sid = req.params.sessionId;
        const cwd = this.resolveSessionCwd(sid);
        const requestedModel = `${req.params.providerId}/${req.params.modelId}`;
        try {
          await this.pool.sendRpc(sid, cwd, {
            type: 'set_model',
            provider: req.params.providerId,
            modelId: req.params.modelId
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`MODEL_SET_FAILED: 无法切换到模型 ${requestedModel} (${msg})`);
        }

        const queryEffective = async (): Promise<{ model?: string; thinkingLevel?: string }> => {
          try {
            const st = (await this.pool.sendRpc(sid, cwd, { type: 'get_state' })) as
              | { model?: { provider?: string; id?: string }; thinkingLevel?: string }
              | undefined;
            const actualModel =
              st?.model?.provider && st?.model?.id ? `${st.model.provider}/${st.model.id}` : undefined;
            const actualThinking = typeof st?.thinkingLevel === 'string' ? st.thinkingLevel : undefined;
            return { model: actualModel, thinkingLevel: actualThinking };
          } catch {
            return {};
          }
        };

        if (req.params.thinkingLevel) {
          try {
            await this.pool.sendRpc(sid, cwd, {
              type: 'set_thinking_level',
              level: req.params.thinkingLevel
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const eff = await queryEffective();
            return {
              ok: true,
              partial: true,
              modelApplied: true,
              thinkingApplied: false,
              model: eff.model ?? requestedModel,
              thinkingLevel: eff.thinkingLevel,
              warning: `模型已切换为 ${eff.model ?? requestedModel}，但推理等级 ${req.params.thinkingLevel} 设置失败（${msg}）`
            };
          }
        }

        const eff = await queryEffective();
        return {
          ok: true,
          partial: false,
          modelApplied: true,
          thinkingApplied: true,
          model: eff.model ?? requestedModel,
          thinkingLevel: eff.thinkingLevel ?? req.params.thinkingLevel
        };
      }

      case 'commands.list': {
        const ws = req.params.workspaceId
          ? this.store.listWorkspaces().find((w) => w.id === req.params.workspaceId)
          : undefined;
        return { commands: this.pool.getCachedCommands(ws?.path) };
      }

      case 'providers.list':
        return this.piConfig.listProviders();

      case 'providers.upsert':
        this.piConfig.upsertProvider(req.params.provider);
        return this.piConfig.listProviders();

      case 'providers.test':
        return this.piConfig.testProvider(req.params);

      case 'providers.delete':
        this.piConfig.deleteCustomProvider(req.params.providerId);
        return this.piConfig.listProviders();

      case 'models.addCustom':
        this.piConfig.addCustomModel(req.params.providerId, req.params.model);
        return this.piConfig.listProviders();

      case 'models.update':
        this.piConfig.updateModel(req.params.providerId, req.params.modelId, req.params.patch);
        return this.piConfig.listProviders();

      case 'models.deleteCustom':
        this.piConfig.deleteCustomModel(req.params.providerId, req.params.modelId);
        return this.piConfig.listProviders();

      case 'models.setEnabled':
        this.piConfig.setEnabledModels(req.params.enabledModels, req.params.defaultModel);
        return this.piConfig.listProviders();

      case 'devices.list':
        return {
          devices: this.store.listDevices(),
          fleetDeviceSync: this.isFleetDeviceSyncEnabled(),
          relayFleetSyncEnabled: this.relayFleetSyncEnabled,
          relayConnected: Boolean(this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN)
        };

      case 'devices.revoke': {
        const target = this.store.getDevice(req.params.deviceId);
        const relayUrl = this.isFleetDeviceSyncEnabled() && this.relayFleetSyncEnabled ? this.config.relayUrl : undefined;
        const revoked = this.store.revokeDevice(req.params.deviceId, relayUrl);
        if (revoked) {
          if (target?.publicKey) {
            this.evictPeersByPublicKey(target.publicKey);
          }
          if (relayUrl) this.flushPendingRevocations();
          else this.syncWhitelistToRelay();
          this.broadcastDevicesUpdated();
        }
        return {
          revoked,
          devices: this.store.listDevices(),
          fleetDeviceSync: this.isFleetDeviceSyncEnabled(),
          relayFleetSyncEnabled: this.relayFleetSyncEnabled,
          relayConnected: Boolean(this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN)
        };
      }

      case 'devices.setFleetSync': {
        const enabled = Boolean(req.params.enabled);
        const devices = this.store.listDevices();
        this.store.saveConfig({ ...this.latestHostConfig(), fleetDeviceSync: enabled });
        this.config = { ...this.config, fleetDeviceSync: enabled };
        if (this.relayWs?.readyState === WebSocket.OPEN) {
          this.relayWs.send(
            JSON.stringify({
              type: 'host_fleet_sync_mode',
              fleetDeviceSync: enabled,
              ...(enabled ? { trustedDevices: devices } : {})
            })
          );
          if (enabled) this.flushPendingRevocations();
        }
        this.broadcastDevicesUpdated();
        return {
          devices,
          fleetDeviceSync: enabled,
          relayFleetSyncEnabled: this.relayFleetSyncEnabled,
          relayConnected: Boolean(this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN)
        };
      }

      case 'pair.startWindow':
        return this.startPairWindow(req.params?.ttlSec ?? 60);

      case 'pair.decide':
        return { handled: this.decidePair(req.params.pendingId, req.params.approve) };

      case 'plugins.magicContext.getConfig':
        return getMagicContextConfig(this.piConfig.agentDir);

      case 'plugins.magicContext.updateConfig':
        return updateMagicContextConfig(req.params, this.piConfig.agentDir);

      case 'piSettings.get':
        return this.getPiSettingsState();

      case 'piSettings.updateGlobal':
        return this.updateGlobalPiSettings(req.params.profile);

      case 'piSettings.updateHostOverride':
        return this.updateHostPiOverride(req.params.overrideEnabled, req.params.profile);

      case 'extensionUi.list': {
        return {
          requests: this.pool.listPendingUiRequests(req.params?.sessionId)
        };
      }

      case 'extensionUi.respond': {
        return this.pool.respondExtensionUi(req.params.sessionId, req.params.requestId, {
          value: req.params.value,
          confirmed: req.params.confirmed,
          cancelled: Boolean(req.params.cancelled)
        });
      }
    }
  }

  private getEffectivePiProfile(rec = this.store.getPiProfileRecord()): PiRuntimeProfile {
    if (rec.overrideEnabled && rec.hostOverride) {
      return normalizePiRuntimeProfile(rec.hostOverride);
    }
    if (rec.globalDefaults) {
      return normalizePiRuntimeProfile(rec.globalDefaults.profile);
    }
    return this.piConfig.readRuntimeProfile();
  }

  private getPiSettingsState(): PiSettingsState {
    const rec = this.store.getPiProfileRecord();
    const diskBaseline = this.piConfig.readRuntimeProfile();
    const globalConfigured = Boolean(rec.globalDefaults);
    const globalDefaults: PiProfileEnvelope = rec.globalDefaults
      ? {
          ...rec.globalDefaults,
          profile: normalizePiRuntimeProfile(rec.globalDefaults.profile)
        }
      : {
          profile: diskBaseline,
          revision: 0,
          updatedAt: ''
        };
    const hostOverride = rec.hostOverride ? normalizePiRuntimeProfile(rec.hostOverride) : null;
    const effective =
      rec.overrideEnabled && hostOverride
        ? clonePiRuntimeProfile(hostOverride)
        : clonePiRuntimeProfile(globalDefaults.profile);
    const relaySynced = Boolean(this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN);
    let magicContextInstalled = false;
    try {
      magicContextInstalled = getMagicContextConfig(this.piConfig.agentDir).installed;
    } catch {
      magicContextInstalled = false;
    }
    return {
      hostId: this.config.identity.id,
      hostName: this.config.hostName,
      platform: process.platform,
      relaySynced,
      globalConfigured,
      globalDefaults,
      overrideEnabled: rec.overrideEnabled,
      hostOverride,
      effective,
      magicContextInstalled
    };
  }

  private handleHubPiDefaults(incoming: PiProfileEnvelope): void {
    const normalized = normalizePiProfileEnvelope(incoming);
    if (!normalized) return;
    const prevRec = this.store.getPiProfileRecord();
    const prevEffective = this.getEffectivePiProfile();
    const hadGlobal = Boolean(prevRec.globalDefaults);
    const prevRev = prevRec.globalDefaults?.revision ?? 0;

    const edits = new PiConfigEdits();
    const apply = !prevRec.overrideEnabled && (!hadGlobal || !arePiRuntimeProfilesEqual(prevEffective, normalized.profile));
    if (apply) this.piConfig.stageRuntimeProfile(edits, normalized.profile);
    this.store.savePiProfileRecord({ ...prevRec, globalDefaults: normalized }, edits);
    if (apply) this.pool.recycleIdleWorkers();

    if (prevRev !== normalized.revision || !arePiRuntimeProfilesEqual(prevEffective, normalized.profile)) {
      this.broadcastToPeers({
        type: 'pi_settings_updated',
        state: this.getPiSettingsState()
      });
    }
  }

  private updateGlobalPiSettings(profileInput: PiRuntimeProfile): PiSettingsApplyResult {
    const normalized = normalizePiRuntimeProfile(profileInput);
    const prevRec = this.store.getPiProfileRecord();
    const nextEnvelope: PiProfileEnvelope = {
      profile: normalized,
      revision: (prevRec.globalDefaults?.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      updatedByHostId: this.config.identity.id,
      updatedByHostName: this.config.hostName
    };

    // Only publish a revision after both local files have been saved.
    const edits = new PiConfigEdits();
    if (!prevRec.overrideEnabled) this.piConfig.stageRuntimeProfile(edits, normalized);
    this.store.savePiProfileRecord({ ...prevRec, globalDefaults: nextEnvelope }, edits);

    let syncedToRelay = false;
    if (this.relayRegistered && this.relayWs?.readyState === WebSocket.OPEN) {
      this.relayWs.send(
        JSON.stringify({
          type: 'host_pi_defaults_update',
          profile: normalized,
          baseRevision: prevRec.globalDefaults?.revision ?? 0
        })
      );
      syncedToRelay = true;
    }

    let recycledIdleWorkers = 0;
    let activeRunningWorkers = this.pool.busyWorkerCount;
    if (!prevRec.overrideEnabled) {
      const res = this.pool.recycleIdleWorkers();
      recycledIdleWorkers = res.recycled;
      activeRunningWorkers = res.activeRunning;
    }

    const state = this.getPiSettingsState();
    this.broadcastToPeers({ type: 'pi_settings_updated', state });
    return { state, recycledIdleWorkers, activeRunningWorkers, syncedToRelay };
  }

  private updateHostPiOverride(
    overrideEnabled: boolean,
    profileInput?: PiRuntimeProfile | null
  ): PiSettingsApplyResult {
    const prevRec = this.store.getPiProfileRecord();
    const nextOverrideEnabled = Boolean(overrideEnabled);
    let nextHostOverride: PiRuntimeProfile | null = prevRec.hostOverride;

    if (profileInput !== undefined) {
      nextHostOverride = profileInput ? normalizePiRuntimeProfile(profileInput) : null;
    }
    if (nextOverrideEnabled && !nextHostOverride) {
      const base = prevRec.globalDefaults?.profile ?? this.piConfig.readRuntimeProfile();
      nextHostOverride = clonePiRuntimeProfile(base);
    }

    const effective = nextOverrideEnabled && nextHostOverride
      ? nextHostOverride : prevRec.globalDefaults?.profile ?? this.piConfig.readRuntimeProfile();
    const edits = new PiConfigEdits();
    this.piConfig.stageRuntimeProfile(edits, effective);
    this.store.savePiProfileRecord({
      ...prevRec,
      overrideEnabled: nextOverrideEnabled,
      hostOverride: nextHostOverride
    }, edits);
    const { recycled, activeRunning } = this.pool.recycleIdleWorkers();

    const state = this.getPiSettingsState();
    this.broadcastToPeers({ type: 'pi_settings_updated', state });
    return {
      state,
      recycledIdleWorkers: recycled,
      activeRunningWorkers: activeRunning,
      syncedToRelay: false
    };
  }

  private async saveSessionTitle(sessionId: string, cwd: string, title: string): Promise<unknown> {
    let result: unknown = { ok: true };
    if (this.pool.hasWorker(sessionId)) {
      try {
        result = await this.pool.sendRpc(sessionId, cwd, { type: 'set_session_name', name: title });
      } catch (err) {
        if (err instanceof SessionFileChangedError || this.sessionMutations.has(sessionId) ||
            this.pool.isStoppingForFileChange(sessionId)) throw err;
        this.indexer.appendSessionName(sessionId, title, cwd);
      }
      this.pool.setWorkerTitle(sessionId, title);
    } else {
      this.indexer.appendSessionName(sessionId, title, cwd);
    }
    return result;
  }

  private async maybeAutoSummarizeTitle(sessionId: string, cwd: string, prompt: string): Promise<void> {
    try {
      const modelKey = this.config.titleSummaryModel?.trim();
      const cleanPrompt = prompt.trim();
      if (!modelKey || !cleanPrompt || cleanPrompt.startsWith('/')) return;
      const worker = this.pool.getActiveWorkerInfo(sessionId);
      if (!worker || worker.title) return;
      const title = await this.piConfig.generateSessionTitle(modelKey, cleanPrompt);
      // Summarization may finish after the user has renamed, deleted,
      // forked or reopened the session. Do not respawn it or replace their name.
      const current = this.pool.getActiveWorkerInfo(sessionId);
      if (!title || current?.streamId !== worker.streamId || current.title) return;
      if (this.sessionMutations.has(sessionId)) return;
      await this.saveSessionTitle(sessionId, cwd, title);
      this.broadcastToPeers({
        type: 'session_event',
        sessionId,
        seq: 0,
        event: { type: 'session_renamed', title }
      });
    } catch {
      // background summarization is best-effort and must never fail session creation
    }
  }

  private assertDirectoryExists(dirPath: string, code: string, label: string): string {
    const resolved = path.resolve(dirPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`${code}: ${label}目录已不存在 (${resolved})`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`${code}: ${label}路径不是有效目录 (${resolved})`);
    }
    return resolved;
  }

  private resolveWorkspaceDirForCreate(workspaceId?: string): string {
    const id = String(workspaceId ?? '').trim();
    if (!id) {
      throw new Error('WORKSPACE_REQUIRED: 未指定工作区，请先选择或添加有效的工作区目录');
    }
    const ws = this.store.listWorkspaces().find((w) => w.id === id);
    if (!ws) {
      throw new Error(`WORKSPACE_NOT_FOUND: 工作区不存在或已被移除 (${id})`);
    }
    return this.assertDirectoryExists(ws.path, 'WORKSPACE_DIR_MISSING', `工作区 "${ws.name}"`);
  }

  private resolveSessionCwd(sessionId: string, opts: { requireExistingDir?: boolean } = {}): string {
    const requireExistingDir = opts.requireExistingDir ?? true;
    const activeWorker = this.pool.getActiveWorkerInfo(sessionId);
    if (activeWorker) {
      const workerCwd = activeWorker.cwd?.trim();
      if (!workerCwd) {
        throw new Error(`SESSION_CWD_MISSING: 会话缺少工作目录记录 (${sessionId})`);
      }
      if (requireExistingDir) {
        return this.assertDirectoryExists(workerCwd, 'SESSION_DIR_MISSING', `会话 "${sessionId}" 对应的工作`);
      }
      return path.resolve(workerCwd);
    }

    const lookup = this.indexer.resolveSessionFile(sessionId);
    if (lookup.status === 'conflict') {
      throw new SessionConflictError(
        sessionId,
        lookup.matches.map((m) => m.filePath)
      );
    }
    if (lookup.status === 'unreadable') {
      throw new SessionReadError(sessionId, lookup.unreadablePaths, lookup.error);
    }
    if (lookup.status === 'not_found') {
      throw new SessionNotFoundError(sessionId);
    }
    const cwd = lookup.match.cwd?.trim();
    if (!cwd) {
      throw new Error(`SESSION_CWD_MISSING: 会话缺少工作目录记录 (${sessionId})`);
    }
    if (requireExistingDir) {
      return this.assertDirectoryExists(cwd, 'SESSION_DIR_MISSING', `会话 "${sessionId}" 对应的工作`);
    }
    return path.resolve(cwd);
  }

  private measureHostDiskUsage(): Promise<HostDiskUsageResult> {
    const { signal } = this.shutdown;
    if (this.diskScan?.signal === signal) return this.diskScan.read;
    const read = this.readDiskUsage(signal).finally(() => {
      if (this.diskScan?.read === read) this.diskScan = undefined;
    });
    this.diskScan = { signal, read };
    return read;
  }

  private async readDiskUsage(signal: AbortSignal): Promise<HostDiskUsageResult> {
    const categories = await measureStorage({
      sessions: this.indexer.sessionsRoot, agent: this.piConfig.agentDir, config: this.store.configDir
    }, signal);
    const listings = await this.indexer.prepareSessionList(signal);
    signal.throwIfAborted();
    const meta = this.store.getSessionMetaMap();
    const visible = listings.filter(item => item.totalEntries && !item.isSubagent);
    return {
      totalBytes: categories.reduce((sum, category) => sum + category.bytes, 0),
      sessionCount: visible.length,
      archivedCount: visible.filter(item => meta[item.id]?.archived).length,
      categories,
      measuredAt: new Date().toISOString()
    };
  }
}
