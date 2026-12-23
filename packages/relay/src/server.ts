import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  bytesToBase64Url,
  constantTimeEqual,
  MAX_WIRE_FRAME_BYTES,
  randomBytes,
  unwrapRelayBinary,
  utf8ToBytes,
  verifyB64,
  wrapRelayBinary,
  type RelayClientToServerMessage,
  type RelayHostToServerMessage,
  type RelayServerToClientMessage,
  type RelayServerToHostMessage
} from '@pi-go/protocol';
import { ShortCodeGuard } from './short-code.js';
import { RelayUpdateStore, type UpdateChangeEvent } from './updates.js';

export interface RelayServerOptions {
  port?: number;
  host?: string;
  relaySecret: string;
  webDistDir?: string;
  updatesDir?: string;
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
}

interface ClientSession {
  ws: WebSocket;
  ip: string;
  clientPubKey?: string;
  authenticated: boolean;
  challengeNonce?: string;
  watchedHostIds: Set<string>;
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

function sendJson(ws: WebSocket, msg: RelayServerToHostMessage | RelayServerToClientMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data);
}

export class PiGoRelayServer {
  private readonly opts: RelayServerOptions;
  private readonly httpServer: http.Server;
  private readonly hostWss: WebSocketServer;
  private readonly clientWss: WebSocketServer;
  private readonly hosts = new Map<string, HostSession>();
  private readonly clients = new Set<ClientSession>();
  /** connId -> { client, hostId, clientPubKey, viaPairCode } */
  private readonly routes = new Map<
    string,
    { client: ClientSession; hostId: string; clientPubKey: string; viaPairCode: boolean }
  >();
  private updatePollTimer: ReturnType<typeof setInterval> | null = null;
  readonly shortCodes: ShortCodeGuard;
  readonly updates: RelayUpdateStore;

  constructor(opts: RelayServerOptions) {
    this.opts = opts;
    this.shortCodes = opts.shortCodeGuard ?? new ShortCodeGuard();
    this.updates = new RelayUpdateStore({
      updatesDir: opts.updatesDir,
      webDistDir: opts.webDistDir
    });
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.hostWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME_BYTES + 1024 });
    this.clientWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WIRE_FRAME_BYTES + 1024 });

    this.httpServer.on('upgrade', (req, socket, head) => {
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
    for (const h of this.hosts.values()) h.ws.close();
    for (const c of this.clients) c.ws.close();
    this.hosts.clear();
    this.clients.clear();
    this.routes.clear();
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  /** Scans updatesDir / webDistDir for newer manifests and pushes WS update_available events */
  refreshUpdates(): UpdateChangeEvent[] {
    const changes = this.updates.scanChanges();
    for (const change of changes) {
      if (change.target === 'host') {
        for (const host of this.hosts.values()) {
          sendJson(host.ws, {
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
    return changes;
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hostsOnline: this.hosts.size }));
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

    const targetFile = fs.existsSync(resolved) && fs.statSync(resolved).isFile()
      ? resolved
      : path.join(distDir, 'index.html');

    if (!fs.existsSync(targetFile)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const ext = path.extname(targetFile);
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable'
    });
    fs.createReadStream(targetFile).pipe(res);
  }

  // TCP may stay OPEN after a NAT timeout or a suspended phone loses its route.
  private monitor(ws: WebSocket): void {
    let waiting = false;
    const timer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (waiting) return ws.terminate();
      waiting = true;
      ws.ping();
    }, this.opts.heartbeatMs ?? 15_000);
    timer.unref();
    ws.on('pong', () => { waiting = false; });
    ws.on('error', () => ws.terminate());
    ws.once('close', () => clearInterval(timer));
  }

  private onHostSocket(ws: WebSocket): void {
    this.monitor(ws);
    let session: HostSession | null = null;

    ws.on('message', (raw, isBinary) => {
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
          sendJson(ws, { type: 'host_error', error: 'Invalid RELAY_SECRET' });
          ws.close(4001, 'Unauthorized');
          return;
        }
        const prev = this.hosts.get(msg.hostId);
        if (prev && prev.ws !== ws) {
          for (const [connId, route] of [...this.routes.entries()]) {
            if (route.hostId === msg.hostId) {
              sendJson(route.client.ws, { type: 'peer_disconnected', connId, reason: 'host_replaced' });
              route.client.conns.delete(connId);
              this.routes.delete(connId);
            }
          }
          prev.ws.close(4002, 'Replaced by newer host session');
        }
        session = {
          hostId: msg.hostId,
          hostName: msg.hostName,
          hostSignPub: msg.hostSignPub,
          ws,
          allowedClientPubKeys: new Set(msg.allowedClientPubKeys)
        };
        this.hosts.set(msg.hostId, session);
        sendJson(ws, { type: 'host_registered', hostId: msg.hostId });
        const hostUpdate = this.updates.getTargetSummary('host');
        if (hostUpdate) {
          sendJson(ws, {
            type: 'update_available',
            target: 'host',
            version: hostUpdate.version,
            buildId: hostUpdate.buildId
          });
        }
        this.broadcastHostPresence(msg.hostId, true);
        return;
      }

      if (!session) {
        sendJson(ws, { type: 'host_error', error: 'Host not registered' });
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
        this.shortCodes.register(session.hostId, msg.codeHash, msg.ttlSec);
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
    this.monitor(ws);
    const ip =
      (req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim()) ||
      req.socket.remoteAddress ||
      'unknown';
    const client: ClientSession = {
      ws,
      ip,
      authenticated: false,
      watchedHostIds: new Set(),
      conns: new Map()
    };
    this.clients.add(client);

    ws.on('message', (raw, isBinary) => {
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
        const onlineHostIds: string[] = [];
        for (const hostId of client.watchedHostIds) {
          const host = this.hosts.get(hostId);
          if (host && host.allowedClientPubKeys.has(client.clientPubKey)) {
            onlineHostIds.push(hostId);
          }
        }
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
        sendJson(host.ws, {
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
        sendJson(host.ws, {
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
          sendJson(host.ws, { type: 'client_disconnected', connId });
        }
      }
      client.conns.clear();
    });
  }

  private forwardClientBinaryToHost(client: ClientSession, raw: Uint8Array): void {
    let connId: string;
    let e2eeFrame: Uint8Array;
    try {
      ({ connId, e2eeFrame } = unwrapRelayBinary(raw));
    } catch {
      return;
    }
    const route = this.routes.get(connId);
    if (!route || route.client !== client) return;
    const host = this.hosts.get(route.hostId);
    if (!host || host.ws.readyState !== WebSocket.OPEN) return;
    host.ws.send(wrapRelayBinary(connId, e2eeFrame), { binary: true });
  }

  private forwardHostBinaryToClient(hostId: string, raw: Uint8Array): void {
    let connId: string;
    let e2eeFrame: Uint8Array;
    try {
      ({ connId, e2eeFrame } = unwrapRelayBinary(raw));
    } catch {
      return;
    }
    const route = this.routes.get(connId);
    if (!route || route.hostId !== hostId) return;
    if (route.client.ws.readyState !== WebSocket.OPEN) return;
    route.client.ws.send(wrapRelayBinary(connId, e2eeFrame), { binary: true });
  }

  private broadcastHostPresence(hostId: string, online: boolean): void {
    const host = this.hosts.get(hostId);
    for (const client of this.clients) {
      if (!client.authenticated || !client.clientPubKey) continue;
      if (!client.watchedHostIds.has(hostId)) continue;
      const visibleOnline = online && Boolean(host && host.allowedClientPubKeys.has(client.clientPubKey));
      sendJson(client.ws, { type: 'host_presence', hostId, online: visibleOnline });
    }
  }
}
