import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { closeSocketServer, monitorSocket, sendSocketFrame } from '@pi-go/protocol/node';
import {
  bytesToBase64Url,
  constantTimeEqual,
  isUpdateTarget,
  isValidPiPackageSpec,
  MAX_WIRE_FRAME_BYTES,
  HOST_UPDATE_TIMEOUT_MS,
  PI_UPDATE_TIMEOUT_MS,
  PI_INSPECT_TIMEOUT_MS,
  randomBytes,
  unwrapRelayBinary,
  utf8ToBytes,
  verifyB64,
  type DiscoveredRelayHost,
  type HostHubTelemetry,
  type RelayClientToServerMessage,
  type RelayHostToServerMessage,
  type RelayHubCommand,
  type RelayHubCommandResult,
  type RelayHubSnapshot,
  type RelayServerToClientMessage,
  type RelayServerToHostMessage,
  type TrustedDeviceSummary
} from '@pi-go/protocol';
import { ShortCodeGuard } from './short-code.js';
import { sendFile } from './send-file.js';
import { HttpPayloadTooLargeError, MAX_UPLOAD_ARTIFACT_BYTES } from './artifact-storage.js';
import { RelayUpdateStore, type UpdateChangeEvent } from './updates.js';
import { RelayHostHub, type HubDispatchIntent, type HubHostView, type RelayHubPolicyPatch } from './hub.js';

export interface RelayServerOptions {
  port?: number;
  host?: string;
  relaySecret: string;
  webDistDir?: string;
  updatesDir?: string;
  dataDir?: string;
  updatePollMs?: number;
  heartbeatMs?: number;
  shortCodeGuard?: ShortCodeGuard;
}

interface HostSession {
  hostId: string;
  hostName: string;
  hostSignPub: string;
  ws: WebSocket;
  allowedClientPubKeys: Set<string>;
  fleetDeviceSync: boolean;
  connectedAt: string;
  lastSeenAt: string;
  telemetry?: HostHubTelemetry;
}

interface ClientSession {
  ws: WebSocket;
  ip: string;
  clientPubKey?: string;
  authenticated: boolean;
  discover: boolean;
  challengeNonce?: string;
  watchedHostIds: Set<string>;
  /** Host IDs currently reported as online to this authenticated client */
  knownOnlineHostIds: Set<string>;
  /** Active E2EE connection IDs owned by this client WS -> target hostId */
  conns: Map<string, string>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2'
};

const MAX_HUB_JSON_BYTES = 1024 * 1024;

function sendHostJson(ws: WebSocket, msg: RelayServerToHostMessage): void {
  if (ws.readyState === WebSocket.OPEN) sendSocketFrame(ws, JSON.stringify(msg), 'shared');
}

function sendJson(ws: WebSocket, msg: RelayServerToClientMessage): void {
  if (ws.readyState === WebSocket.OPEN) sendSocketFrame(ws, JSON.stringify(msg));
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data);
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (Number(req.headers['content-length']) > maxBytes) throw new HttpPayloadTooLargeError(maxBytes);
  const chunks: Buffer[] = [];
  let total = 0;
  // Leave the response socket open long enough to return a 413.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HttpPayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

function writeHubJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-relay-secret, x-sha256',
    'content-length': Buffer.byteLength(text)
  });
  res.end(text);
}

function parseHostIds(value: unknown): string[] | undefined {
  // Only an omitted filter means all hosts. Never widen an invalid selection.
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('hostIds must be a non-empty list of Host IDs');
  }
  return value.map(id => id.trim());
}

function isValidHubCommand(raw: unknown): raw is RelayHubCommand {
  if (!raw || typeof raw !== 'object') return false;
  const cmd = raw as Record<string, unknown>;
  for (const key of ['force', 'applyIfAvailable', 'checkLatest']) {
    if (cmd[key] !== undefined && typeof cmd[key] !== 'boolean') return false;
  }
  switch (cmd.action) {
    case 'host_check_update':
      // Rollout metadata belongs to evaluateRollout, never to a direct command.
      return cmd.rollout === undefined;
    case 'host_apply_update':
    case 'pi_inspect':
      return true;
    case 'pi_update':
      if (cmd.packageSpec !== undefined) {
        return typeof cmd.packageSpec === 'string' && isValidPiPackageSpec(cmd.packageSpec);
      }
      return true;
    default:
      return false;
  }
}

export class PiGoRelayServer {
  private readonly opts: RelayServerOptions;
  private readonly httpServer: http.Server;
  private readonly hostWss: WebSocketServer;
  private readonly clientWss: WebSocketServer;
  private readonly hosts = new Map<string, HostSession>();
  private readonly clients = new Set<ClientSession>();
  private readonly publications = new Set<Promise<unknown>>();
  /** connId -> { client, hostId, clientPubKey, viaPairCode } */
  private readonly routes = new Map<
    string,
    { client: ClientSession; hostId: string; clientPubKey: string; viaPairCode: boolean }
  >();
  private updatePollTimer: ReturnType<typeof setInterval> | null = null;
  readonly shortCodes: ShortCodeGuard;
  readonly updates: RelayUpdateStore;
  readonly hub: RelayHostHub;

  constructor(opts: RelayServerOptions) {
    this.opts = opts;
    this.shortCodes = opts.shortCodeGuard ?? new ShortCodeGuard();
    this.updates = new RelayUpdateStore({
      updatesDir: opts.updatesDir,
      webDistDir: opts.webDistDir
    });
    this.hub = new RelayHostHub({
      dataDir: opts.dataDir,
      updatesDir: opts.updatesDir
    });
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.hostWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME_BYTES + 1024 });
    this.clientWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME_BYTES + 1024 });

    this.httpServer.on('upgrade', (req, socket, head) => {
      if (!this.httpServer.listening) return socket.destroy();
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/ws/host') {
        this.hostWss.handleUpgrade(req, socket, head, (ws) => this.onHostSocket(ws));
      } else if (url.pathname === '/ws/client') {
        this.clientWss.handleUpgrade(req, socket, head, (ws) => this.onClientSocket(ws, req));
      } else {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
      }
    });
  }

  async start(): Promise<{ port: number; host: string }> {
    const port = this.opts.port ?? 8787;
    const host = this.opts.host ?? '0.0.0.0';
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(port, host, () => {
        this.httpServer.off('error', reject);
        resolve();
      });
    });
    const pollMs = this.opts.updatePollMs ?? 15_000;
    if (pollMs > 0) {
      this.updatePollTimer = setInterval(() => {
        this.refreshUpdates();
      }, pollMs);
      this.updatePollTimer.unref();
    }
    const addr = this.httpServer.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    return { port: boundPort, host };
  }

  async stop(): Promise<void> {
    if (this.updatePollTimer) {
      clearInterval(this.updatePollTimer);
      this.updatePollTimer = null;
    }
    this.hub.clearAllPendingCommands();
    for (const id of this.hosts.keys()) this.shortCodes.clearHost(id);
    this.hosts.clear();
    this.clients.clear();
    this.routes.clear();
    await closeSocketServer(this.httpServer, [...this.hostWss.clients, ...this.clientWss.clients]);
    await Promise.allSettled(this.publications);
  }

  private getHubHostViews(): HubHostView[] {
    return [...this.hosts.values()].map((h) => ({
      hostId: h.hostId,
      hostName: h.hostName,
      hostSignPub: h.hostSignPub,
      online: h.ws.readyState === WebSocket.OPEN,
      connectedAt: h.connectedAt,
      lastSeenAt: h.lastSeenAt,
      allowedClientsCount: h.allowedClientPubKeys.size,
      telemetry: h.telemetry
    }));
  }

  getHubSnapshot(): RelayHubSnapshot {
    const views = this.getHubHostViews();
    return {
      relayTime: new Date().toISOString(),
      policy: this.hub.getPolicy(),
      piDefaults: this.hub.getPiDefaults(),
      catalog: this.updates.getIndex(),
      hosts: this.hub.toHostInfos(views),
      activeRollout: this.hub.getActiveRollout()
    };
  }

  private broadcastHubPolicy(): void {
    const policy = this.hub.getPolicy();
    for (const host of this.hosts.values()) {
      sendHostJson(host.ws, { type: 'hub_policy', policy });
    }
  }

  private broadcastPiDefaults(): void {
    const defaults = this.hub.getPiDefaults();
    if (!defaults) return;
    for (const host of this.hosts.values()) {
      sendHostJson(host.ws, { type: 'hub_pi_defaults', defaults });
    }
  }

  private syncHostDevices(session: HostSession, devices?: TrustedDeviceSummary[]): void {
    if (!session.fleetDeviceSync || this.hub.getPolicy().fleetDeviceSync === false) return;
    try {
      const changed = Array.isArray(devices) && devices.length > 0 && this.hub.mergeHostTrustedDevices({
        devices, hostId: session.hostId, hostName: session.hostName
      }).changed;
      if (this.hub.hasFleetTrustedData()) {
        sendHostJson(session.ws, { type: 'hub_trusted_devices', fleet: this.hub.getFleetTrustedDevices() });
        if (changed) this.broadcastFleetTrustedDevices(session.hostId);
      }
    } catch (err) {
      console.error('[pi-go-relay] Failed to sync fleet trusted devices', err);
      sendHostJson(session.ws, { type: 'host_error', error: 'Failed to sync fleet trusted devices' });
    }
  }

  private broadcastFleetTrustedDevices(excludeHostId?: string): void {
    if (this.hub.getPolicy().fleetDeviceSync === false) return;
    if (!this.hub.hasFleetTrustedData()) return;
    const fleet = this.hub.getFleetTrustedDevices();
    for (const host of this.hosts.values()) {
      if (excludeHostId && host.hostId === excludeHostId) continue;
      if (!host.fleetDeviceSync) continue;
      sendHostJson(host.ws, { type: 'hub_trusted_devices', fleet });
    }
  }

  private dispatchHubIntents(intents: HubDispatchIntent[]): string[] {
    const dispatched: string[] = [];
    for (const intent of intents) {
      const host = this.hosts.get(intent.hostId);
      if (!host || host.ws.readyState !== WebSocket.OPEN) continue;
      const commandId = this.hub.createCommandId();
      sendHostJson(host.ws, {
        type: 'hub_command',
        commandId,
        command: intent.command
      });
      dispatched.push(intent.hostId);
    }
    return dispatched;
  }

  private scheduleHubActions(options?: {
    manualTrigger?: boolean;
    targetHostIds?: readonly string[];
    force?: boolean;
  }): string[] {
    const views = this.getHubHostViews();
    const hostTarget = this.updates.getTargetSummary('host');
    const previousPause = this.hub.getPolicy().pausedReleaseId;
    const rolloutIntents = this.hub.evaluateRollout(views, hostTarget, options);
    if (previousPause !== this.hub.getPolicy().pausedReleaseId) this.broadcastHubPolicy();
    const dispatched = this.dispatchHubIntents(rolloutIntents);
    if (!options?.manualTrigger) {
      const piIntents = this.hub.evaluatePiAutoSync(views);
      this.dispatchHubIntents(piIntents);
    }
    return dispatched;
  }

  async sendHubCommand(
    command: RelayHubCommand,
    options: { hostIds?: readonly string[]; timeoutMs?: number } = {}
  ): Promise<RelayHubCommandResult[]> {
    const filter = options.hostIds ? new Set(options.hostIds) : null;
    const targets = [...this.hosts.values()].filter((h) => !filter || filter.has(h.hostId));
    const defaultTimeout = command.action === 'pi_update' ? PI_UPDATE_TIMEOUT_MS
      : command.action === 'pi_inspect' ? PI_INSPECT_TIMEOUT_MS : HOST_UPDATE_TIMEOUT_MS;
    const timeoutMs = Math.max(2_000, Math.min(300_000, options.timeoutMs ?? defaultTimeout));

    const promises: Promise<RelayHubCommandResult>[] = [];
    for (const host of targets) {
      const commandId = this.hub.createCommandId();
      const promise = this.hub.registerPendingCommand(commandId, host.hostId, host.hostName, timeoutMs);
      sendHostJson(host.ws, { type: 'hub_command', commandId, command });
      promises.push(promise);
    }

    if (filter) {
      for (const requestedId of filter) {
        if (!this.hosts.has(requestedId)) {
          promises.push(
            Promise.resolve({
              commandId: this.hub.createCommandId(),
              hostId: requestedId,
              ok: false,
              error: '宿主机当前离线'
            })
          );
        }
      }
    }

    return Promise.all(promises);
  }

  /** Scans updatesDir / webDistDir for newer manifests and pushes WS update_available events */
  refreshUpdates(): UpdateChangeEvent[] {
    this.shortCodes.pruneExpired();
    const changes = this.updates.scanChanges();
    for (const change of changes) {
      if (change.target === 'host') {
        for (const host of this.hosts.values()) {
          sendHostJson(host.ws, {
            type: 'update_available',
            target: 'host',
            version: change.version,
            buildId: change.buildId
          });
        }
      }
      for (const client of this.clients) {
        sendJson(client.ws, {
          type: 'update_available',
          target: change.target,
          version: change.version,
          buildId: change.buildId
        });
      }
    }
    // A lost Host may never send another telemetry event to unblock its slot.
    this.scheduleHubActions();
    return changes;
  }

  private isHubAuthorized(req: IncomingMessage): boolean {
    const authHeader = req.headers.authorization?.toString().trim() || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const custom = req.headers['x-relay-secret']?.toString().trim() || '';
    const provided = bearer || custom;
    if (!provided) return false;
    return constantTimeEqual(utf8ToBytes(this.opts.relaySecret), utf8ToBytes(provided));
  }

  private async trackPublication<T>(res: ServerResponse, publish: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (res.destroyed) throw new Error('Publication cancelled');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    const task = publish(controller.signal);
    this.publications.add(task);
    try {
      return await task;
    } finally {
      res.off('close', cancel);
      this.publications.delete(task);
    }
  }

  private async handleHubHttp(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, x-relay-secret, x-sha256',
        'access-control-max-age': '86400'
      });
      res.end();
      return;
    }

    if (!this.isHubAuthorized(req)) {
      writeHubJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing RELAY_SECRET' });
      return;
    }

    try {
      if ((pathname === '/api/hub' || pathname === '/api/hub/status') && method === 'GET') {
        writeHubJson(res, 200, this.getHubSnapshot());
        return;
      }

      if (pathname === '/api/hub/policy' && (method === 'PATCH' || method === 'PUT')) {
        const raw = await readRequestBody(req, MAX_HUB_JSON_BYTES);
        const body = raw.byteLength > 0 ? (JSON.parse(raw.toString('utf8')) as RelayHubPolicyPatch) : {};
        const prevFleetSync = this.hub.getPolicy().fleetDeviceSync !== false;
        const policy = this.hub.updatePolicy(body);
        this.broadcastHubPolicy();
        if (!prevFleetSync && policy.fleetDeviceSync !== false) {
          this.broadcastFleetTrustedDevices();
        }
        this.scheduleHubActions();
        writeHubJson(res, 200, { ok: true, policy, snapshot: this.getHubSnapshot() });
        return;
      }

      if (pathname === '/api/hub/pi-defaults' && method === 'GET') {
        writeHubJson(res, 200, { ok: true, piDefaults: this.hub.getPiDefaults() });
        return;
      }

      if (pathname === '/api/hub/pi-defaults' && (method === 'PATCH' || method === 'PUT')) {
        const raw = await readRequestBody(req, MAX_HUB_JSON_BYTES);
        const body = raw.byteLength > 0 ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
        const profileInput =
          body && typeof body.profile === 'object' && body.profile !== null ? body.profile : body;
        const piDefaults = this.hub.updatePiDefaults({
          profile: profileInput as Parameters<RelayHostHub['updatePiDefaults']>[0]['profile'],
          updatedByHostName: 'Relay Hub Admin'
        });
        this.broadcastPiDefaults();
        writeHubJson(res, 200, { ok: true, piDefaults, snapshot: this.getHubSnapshot() });
        return;
      }

      if (pathname === '/api/hub/hosts/command' && method === 'POST') {
        const raw = await readRequestBody(req, MAX_HUB_JSON_BYTES);
        const body = (raw.byteLength > 0 ? JSON.parse(raw.toString('utf8')) : {}) as {
          hostIds?: string[];
          command?: unknown;
          timeoutMs?: number;
        };
        if (!isValidHubCommand(body.command)) {
          writeHubJson(res, 400, { ok: false, error: 'Invalid or unsupported hub command' });
          return;
        }
        const results = await this.sendHubCommand(body.command, {
          hostIds: parseHostIds(body.hostIds),
          timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined
        });
        writeHubJson(res, 200, { ok: true, results, snapshot: this.getHubSnapshot() });
        return;
      }

      if (pathname === '/api/hub/rollout' && method === 'POST') {
        const raw = await readRequestBody(req, MAX_HUB_JSON_BYTES);
        const body = (raw.byteLength > 0 ? JSON.parse(raw.toString('utf8')) : {}) as {
          hostIds?: string[];
          force?: boolean;
          clearCircuitBreaker?: boolean;
        };
        const hostIds = parseHostIds(body.hostIds);
        if ((body.force !== undefined && typeof body.force !== 'boolean') ||
            (body.clearCircuitBreaker !== undefined && typeof body.clearCircuitBreaker !== 'boolean')) {
          throw new Error('force and clearCircuitBreaker must be booleans');
        }
        if (body.clearCircuitBreaker) {
          this.hub.updatePolicy({ clearCircuitBreaker: true });
          this.broadcastHubPolicy();
        }
        const dispatchedHostIds = this.scheduleHubActions({
          manualTrigger: true,
          targetHostIds: hostIds,
          force: Boolean(body.force)
        });
        writeHubJson(res, 200, { ok: true, dispatchedHostIds, snapshot: this.getHubSnapshot() });
        return;
      }

      if (pathname.startsWith('/api/hub/publish/')) {
        const segments = pathname.slice('/api/hub/publish/'.length).split('/').filter(Boolean);
        if (segments.length !== 2) {
          writeHubJson(res, 404, { ok: false, error: 'Not Found' });
          return;
        }
        const [rawTarget, rawName] = segments as [string, string];
        if (!isUpdateTarget(rawTarget)) {
          writeHubJson(res, 404, { ok: false, error: `Unknown update target: ${rawTarget}` });
          return;
        }

        if (rawName === 'rollback' && method === 'POST') {
          const restored = await this.trackPublication(res, signal =>
            this.updates.publishManifest(rawTarget, { rollback: true }, signal));
          if (rawTarget === 'host') {
            this.hub.clearCircuitBreaker();
            this.broadcastHubPolicy();
          }
          this.refreshUpdates();
          writeHubJson(res, 200, {
            ok: true,
            target: rawTarget,
            version: restored.manifest.payload.version,
            buildId: restored.manifest.payload.buildId,
            signed: restored.signed,
            snapshot: this.getHubSnapshot()
          });
          return;
        }

        if (method !== 'PUT') {
          writeHubJson(res, 405, { ok: false, error: 'Method Not Allowed' });
          return;
        }

        let filename: string;
        try {
          filename = decodeURIComponent(rawName);
        } catch {
          writeHubJson(res, 400, { ok: false, error: 'Invalid filename encoding' });
          return;
        }

        if (filename === 'manifest.json') {
          const raw = await readRequestBody(req, MAX_HUB_JSON_BYTES);
          const parsed = JSON.parse(raw.toString('utf8')) as unknown;
          const published = await this.trackPublication(res, signal =>
            this.updates.publishManifest(rawTarget, { raw: parsed }, signal));
          this.refreshUpdates();
          writeHubJson(res, 200, {
            ok: true,
            target: rawTarget,
            version: published.manifest.payload.version,
            buildId: published.manifest.payload.buildId,
            signed: published.signed,
            previousBackedUp: published.previousBackedUp,
            snapshot: this.getHubSnapshot()
          });
          return;
        }

        const expectedSha = req.headers['x-sha256']?.toString().trim() || undefined;
        if (Number(req.headers['content-length']) > MAX_UPLOAD_ARTIFACT_BYTES) {
          throw new HttpPayloadTooLargeError(MAX_UPLOAD_ARTIFACT_BYTES);
        }
        const result = await this.trackPublication(res, signal =>
          this.updates.writeArtifactStream(rawTarget, filename, req.iterator({ destroyOnReturn: false }), expectedSha, signal));
        writeHubJson(res, 200, { ok: true, ...result });
        return;
      }

      writeHubJson(res, 404, { ok: false, error: 'Hub endpoint not found' });
    } catch (err) {
      if (res.destroyed) return;
      if (!req.complete) res.shouldKeepAlive = false;
      if (err instanceof HttpPayloadTooLargeError) {
        writeHubJson(res, 413, { ok: false, error: err.message });
        return;
      }
      writeHubJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hostsOnline: this.hosts.size }));
      return;
    }

    if (url.pathname === '/api/hub' || url.pathname.startsWith('/api/hub/')) {
      void this.handleHubHttp(req, res, url.pathname);
      return;
    }

    if (this.updates.handleHttp(req, res, url.pathname)) {
      return;
    }

    const distDir = this.opts.webDistDir;
    if (!distDir || !fs.existsSync(distDir)) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Pi-Go Relay is running. Build @pi-go/web to serve the Web UI from this origin.');
      return;
    }

    const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const resolved = path.resolve(distDir, '.' + reqPath);
    if (!resolved.startsWith(path.resolve(distDir))) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    const index = path.resolve(distDir, 'index.html');
    const serve = (filename: string): void => {
      const ext = path.extname(filename);
      void sendFile(req, res, filename, ({ length }) => {
        res.writeHead(200, {
          'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'content-length': length,
          'cache-control': reqPath.startsWith('/assets/') && ext !== '.html'
            ? 'public, max-age=31536000, immutable' : 'no-cache'
        });
      }, status => {
        // Keep SPA deep links working, but never return HTML as a missing JS chunk.
        if (status === 404 && filename !== index && !reqPath.startsWith('/assets/') &&
            (!ext || req.headers.accept?.includes('text/html'))) {
          return serve(index);
        }
        res.writeHead(status, { 'cache-control': 'no-store' });
        res.end(status === 404 ? 'Not Found' : 'Web asset temporarily unavailable');
      });
    };
    serve(resolved);
  }

  private onHostSocket(ws: WebSocket): void {
    let session: HostSession | null = null;
    monitorSocket(ws, this.opts.heartbeatMs, () => session !== null);

    ws.on('message', (raw, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (isBinary) {
        if (!session) return;
        this.forwardHostBinaryToClient(session.hostId, rawDataToUint8Array(raw));
        return;
      }

      let msg: RelayHostToServerMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as RelayHostToServerMessage;
      } catch {
        return;
      }

      if (msg.type === 'host_register') {
        const expected = utf8ToBytes(this.opts.relaySecret);
        const provided = utf8ToBytes(msg.relaySecret ?? '');
        if (!constantTimeEqual(expected, provided)) {
          sendHostJson(ws, { type: 'host_error', error: 'Invalid RELAY_SECRET' });
          ws.close(4001, 'Unauthorized');
          return;
        }
        const prev = this.hosts.get(msg.hostId);
        const reconnect = new Set<ClientSession>();
        if (prev && prev.ws !== ws) {
          this.hub.failPendingCommandsForHost(msg.hostId, '宿主机已重新连接');
          this.shortCodes.clearHost(msg.hostId);
          for (const [connId, route] of [...this.routes.entries()]) {
            if (route.hostId === msg.hostId) {
              sendJson(route.client.ws, { type: 'peer_disconnected', connId, reason: 'host_replaced' });
              reconnect.add(route.client);
              route.client.conns.delete(connId);
              this.routes.delete(connId);
            }
          }
          prev.ws.close(4002, 'Replaced by newer host session');
        }
        const nowIso = new Date().toISOString();
        session = {
          hostId: msg.hostId,
          hostName: msg.hostName,
          hostSignPub: msg.hostSignPub,
          ws,
          allowedClientPubKeys: new Set(msg.allowedClientPubKeys),
          fleetDeviceSync: msg.fleetDeviceSync !== false,
          connectedAt: nowIso,
          lastSeenAt: nowIso,
          ...(msg.telemetry ? { telemetry: msg.telemetry } : {})
        };
        this.hosts.set(msg.hostId, session);
        sendHostJson(ws, { type: 'host_registered', hostId: msg.hostId });
        const hubPolicy = this.hub.getPolicy();
        sendHostJson(ws, { type: 'hub_policy', policy: hubPolicy });
        const piDefaults = this.hub.getPiDefaults();
        if (piDefaults) {
          sendHostJson(ws, { type: 'hub_pi_defaults', defaults: piDefaults });
        }
        this.syncHostDevices(session, msg.trustedDevices);
        const hostUpdate = this.updates.getTargetSummary('host');
        if (hostUpdate) {
          sendHostJson(ws, {
            type: 'update_available',
            target: 'host',
            version: hostUpdate.version,
            buildId: hostUpdate.buildId
          });
        }
        this.broadcastHostPresence(msg.hostId, true, reconnect);
        if (msg.telemetry) {
          this.scheduleHubActions();
        }
        return;
      }

      if (!session) {
        sendHostJson(ws, { type: 'host_error', error: 'Host not registered' });
        return;
      }

      session.lastSeenAt = new Date().toISOString();

      if (msg.type === 'host_telemetry') {
        session.telemetry = msg.telemetry;
        this.scheduleHubActions();
        return;
      }

      if (msg.type === 'host_confirm_restart') {
        if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 100) return;
        const allowed = this.hosts.get(session.hostId) === session &&
          this.hub.confirmAutomaticRestart(session.hostId, this.updates.getTargetSummary('host'), msg);
        sendHostJson(ws, { type: 'hub_restart_confirmation', id: msg.id, allowed });
        return;
      }

      if (msg.type === 'host_pi_defaults_update') {
        try {
          this.hub.updatePiDefaults({
            profile: msg.profile,
            updatedByHostId: session.hostId,
            updatedByHostName: session.hostName
          });
          this.broadcastPiDefaults();
        } catch (err) {
          sendHostJson(ws, {
            type: 'host_error',
            error: err instanceof Error ? err.message : 'Failed to update global Pi defaults'
          });
        }
        return;
      }

      if (msg.type === 'host_trusted_devices_push') {
        if (this.hub.getPolicy().fleetDeviceSync === false || !session.fleetDeviceSync) {
          return;
        }
        try {
          if (msg.op === 'upsert') {
            this.hub.upsertFleetTrustedDevice({
              device: msg.device,
              hostId: session.hostId,
              hostName: session.hostName
            });
            this.broadcastFleetTrustedDevices(session.hostId);
          } else if (msg.op === 'revoke') {
            this.hub.revokeFleetTrustedDevice({
              publicKey: msg.publicKey,
              revokedAt: msg.revokedAt,
              hostId: session.hostId,
              hostName: session.hostName
            });
            // Echo the durable snapshot to the sender as its acknowledgement.
            this.broadcastFleetTrustedDevices();
          }
        } catch (err) {
          sendHostJson(ws, {
            type: 'host_error',
            error: err instanceof Error ? err.message : 'Failed to sync fleet trusted devices'
          });
        }
        return;
      }

      if (msg.type === 'host_fleet_sync_mode') {
        session.fleetDeviceSync = Boolean(msg.fleetDeviceSync);
        this.syncHostDevices(session, msg.trustedDevices);
        return;
      }

      if (msg.type === 'hub_command_result') {
        if (msg.telemetry) {
          session.telemetry = msg.telemetry;
        }
        this.hub.resolveCommand(session.hostId, msg.commandId, msg);
        this.scheduleHubActions();
        return;
      }

      if (msg.type === 'host_whitelist_sync') {
        session.allowedClientPubKeys = new Set(msg.allowedClientPubKeys);
        // Immediately kick any non-pairing active connections whose pubkey was revoked
        for (const [connId, route] of [...this.routes.entries()]) {
          if (
            route.hostId === session.hostId &&
            !route.viaPairCode &&
            !session.allowedClientPubKeys.has(route.clientPubKey)
          ) {
            sendJson(route.client.ws, { type: 'peer_disconnected', connId, reason: 'revoked' });
            route.client.conns.delete(connId);
            this.routes.delete(connId);
          }
        }
        this.broadcastHostPresence(session.hostId, true);
        return;
      }

      if (msg.type === 'host_pair_code_register') {
        this.shortCodes.register(session.hostId, msg.codeHash, msg.ttlSec, msg.linkVersion);
        return;
      }

      if (msg.type === 'host_pair_code_clear') {
        this.shortCodes.clearHost(session.hostId);
        return;
      }

      if (msg.type === 'relay_signal') {
        const route = this.routes.get(msg.connId);
        if (!route || route.hostId !== session.hostId) return;
        sendJson(route.client.ws, {
          type: 'relay_signal',
          connId: msg.connId,
          payload: msg.payload
        });
        if (msg.payload.type === 'pair_approved') {
          route.viaPairCode = false;
          session.allowedClientPubKeys.add(route.clientPubKey);
        } else if (msg.payload.type === 'pair_rejected') {
          route.client.conns.delete(msg.connId);
          this.routes.delete(msg.connId);
        }
      }
    });

    ws.on('close', () => {
      if (!session) return;
      if (this.hosts.get(session.hostId)?.ws === ws) {
        this.hosts.delete(session.hostId);
        this.shortCodes.clearHost(session.hostId);
        this.hub.failPendingCommandsForHost(session.hostId, '宿主机已断开连接');
        this.broadcastHostPresence(session.hostId, false);
        for (const [connId, route] of [...this.routes.entries()]) {
          if (route.hostId === session.hostId) {
            sendJson(route.client.ws, { type: 'peer_disconnected', connId, reason: 'host_offline' });
            route.client.conns.delete(connId);
            this.routes.delete(connId);
          }
        }
      }
    });
  }

  private onClientSocket(ws: WebSocket, req: IncomingMessage): void {
    const ip =
      (req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim()) ||
      req.socket.remoteAddress ||
      'unknown';
    const client: ClientSession = {
      ws,
      ip,
      authenticated: false,
      discover: false,
      watchedHostIds: new Set(),
      knownOnlineHostIds: new Set(),
      conns: new Map()
    };
    this.clients.add(client);
    // Browsers answer pings even when the tab stalled before the handshake.
    // Allow one heartbeat for setup. A pending pairing has a live route,
    // and an authenticated watcher can wait for an offline Host indefinitely.
    let incompleteChecks = 0;
    monitorSocket(ws, this.opts.heartbeatMs, () => {
      incompleteChecks = client.authenticated || client.conns.size ? 0 : incompleteChecks + 1;
      return incompleteChecks < 2;
    });

    ws.on('message', (raw, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (isBinary) {
        this.forwardClientBinaryToHost(client, rawDataToUint8Array(raw));
        return;
      }

      let msg: RelayClientToServerMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as RelayClientToServerMessage;
      } catch {
        return;
      }

      if (msg.type === 'client_presence_init') {
        client.clientPubKey = msg.clientPubKey;
        client.watchedHostIds = new Set(msg.hostIds);
        client.knownOnlineHostIds = new Set();
        client.discover = Boolean(msg.discover);
        client.authenticated = false;
        client.challengeNonce = bytesToBase64Url(randomBytes(32));
        sendJson(ws, { type: 'presence_challenge', nonce: client.challengeNonce });
        return;
      }

      if (msg.type === 'client_presence_auth') {
        if (!client.clientPubKey || !client.challengeNonce) {
          sendJson(ws, { type: 'relay_error', code: 'NO_CHALLENGE', message: 'Missing challenge' });
          return;
        }
        const payload = utf8ToBytes(`pigo-presence-v1|${client.challengeNonce}|${client.clientPubKey}`);
        if (!verifyB64(msg.signature, payload, client.clientPubKey)) {
          sendJson(ws, { type: 'relay_error', code: 'AUTH_FAILED', message: 'Ed25519 signature verification failed' });
          ws.close(4003, 'Invalid signature');
          return;
        }
        client.authenticated = true;
        client.challengeNonce = undefined;
        if (client.discover) {
          const onlineHostIds: string[] = [];
          const hosts: DiscoveredRelayHost[] = [];
          for (const host of this.hosts.values()) {
            if (host.allowedClientPubKeys.has(client.clientPubKey)) {
              onlineHostIds.push(host.hostId);
              client.watchedHostIds.add(host.hostId);
              hosts.push(this.toDiscoveredHost(host));
            }
          }
          client.knownOnlineHostIds = new Set(onlineHostIds);
          sendJson(ws, { type: 'presence_snapshot', onlineHostIds, hosts });
          return;
        }
        const onlineHostIds: string[] = [];
        for (const hostId of client.watchedHostIds) {
          const host = this.hosts.get(hostId);
          if (host && host.allowedClientPubKeys.has(client.clientPubKey)) {
            onlineHostIds.push(hostId);
          }
        }
        client.knownOnlineHostIds = new Set(onlineHostIds);
        sendJson(ws, { type: 'presence_snapshot', onlineHostIds });
        return;
      }

      if (msg.type === 'client_connect_host') {
        const host = this.hosts.get(msg.hostId);
        // Zero-info-leak: offline host and unauthorized client return identical HOST_UNAVAILABLE
        if (
          !client.authenticated ||
          !client.clientPubKey ||
          !host ||
          !host.allowedClientPubKeys.has(client.clientPubKey)
        ) {
          sendJson(ws, {
            type: 'relay_error',
            connId: msg.connId,
            code: 'HOST_UNAVAILABLE',
            message: '主机离线或尚未授权此设备'
          });
          return;
        }
        client.conns.set(msg.connId, msg.hostId);
        this.routes.set(msg.connId, {
          client,
          hostId: msg.hostId,
          clientPubKey: client.clientPubKey,
          viaPairCode: false
        });
        sendHostJson(host.ws, {
          type: 'client_connected',
          connId: msg.connId,
          clientIp: client.ip,
          hello: msg.hello
        });
        return;
      }

      if (msg.type === 'client_pair_lookup') {
        const result = this.shortCodes.lookup(msg.codeHash, client.ip);
        if (!result.ok) {
          sendJson(ws, {
            type: 'relay_error',
            connId: msg.connId,
            code: result.code,
            message: result.message
          });
          return;
        }
        const host = this.hosts.get(result.hostId);
        if (!host) {
          sendJson(ws, {
            type: 'relay_error',
            connId: msg.connId,
            code: 'HOST_UNAVAILABLE',
            message: '目标宿主机当前离线'
          });
          return;
        }
        client.clientPubKey = msg.hello.clientSignPub;
        client.conns.set(msg.connId, host.hostId);
        this.routes.set(msg.connId, {
          client,
          hostId: host.hostId,
          clientPubKey: msg.hello.clientSignPub,
          viaPairCode: true
        });
        sendHostJson(host.ws, {
          type: 'client_connected',
          connId: msg.connId,
          clientIp: client.ip,
          hello: msg.hello,
          viaPairCode: true
        });
      }
    });

    ws.on('close', () => {
      this.clients.delete(client);
      for (const [connId, hostId] of client.conns) {
        this.routes.delete(connId);
        const host = this.hosts.get(hostId);
        if (host) {
          sendHostJson(host.ws, { type: 'client_disconnected', connId });
        }
      }
      client.conns.clear();
    });
  }

  private forwardClientBinaryToHost(client: ClientSession, raw: Uint8Array): void {
    let connId: string;
    try {
      connId = unwrapRelayBinary(raw).connId;
    } catch {
      return;
    }
    const route = this.routes.get(connId);
    if (!route || route.client !== client) return;
    const host = this.hosts.get(route.hostId);
    // The validated envelope already carries the destination connection ID.
    if (host) sendSocketFrame(host.ws, raw, 'shared');
  }

  private forwardHostBinaryToClient(hostId: string, raw: Uint8Array): void {
    let connId: string;
    try {
      connId = unwrapRelayBinary(raw).connId;
    } catch {
      return;
    }
    const route = this.routes.get(connId);
    if (!route || route.hostId !== hostId) return;
    sendSocketFrame(route.client.ws, raw);
  }

  private toDiscoveredHost(host: HostSession): DiscoveredRelayHost {
    return {
      hostId: host.hostId,
      hostName: host.hostName,
      hostSignPub: host.hostSignPub,
      ...(host.telemetry?.platform ? { platform: host.telemetry.platform } : {})
    };
  }

  private broadcastHostPresence(hostId: string, online: boolean, reconnect?: ReadonlySet<ClientSession>): void {
    const host = this.hosts.get(hostId);
    for (const client of this.clients) {
      if (!client.authenticated || !client.clientPubKey) continue;
      const trustedOnline = online && Boolean(host && host.allowedClientPubKeys.has(client.clientPubKey));
      const wasKnownOnline = client.knownOnlineHostIds.has(hostId);
      if (trustedOnline && host) {
        if (client.discover) client.watchedHostIds.add(hostId);
        if (!client.watchedHostIds.has(hostId)) continue;
        // A replacement invalidated active routes without an offline edge.
        // Older clients wait for an online signal to start a new handshake.
        if (wasKnownOnline && !reconnect?.has(client)) continue;
        client.knownOnlineHostIds.add(hostId);
        sendJson(client.ws, {
          type: 'host_presence', hostId, online: true,
          ...(client.discover ? { host: this.toDiscoveredHost(host) } : {})
        });
        continue;
      }
      if (!wasKnownOnline) continue;
      client.knownOnlineHostIds.delete(hostId);
      sendJson(client.ws, { type: 'host_presence', hostId, online: false });
    }
  }
}
