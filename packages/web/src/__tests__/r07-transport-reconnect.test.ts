import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptClientHello,
  E2EEChannel,
  generateIdentityKeyPair,
  unwrapRelayBinary,
  wrapRelayBinary,
  type ClientRpcRequest,
  type HandshakeInitMessage,
  type IdentityKeyPair
} from '@pi-go/protocol';
import { PiGoTransport } from '../lib/transport';

interface MockHostActor {
  identity: IdentityKeyPair;
  online: boolean;
  channels: Map<string, E2EEChannel>;
  rpcHandler: (req: ClientRpcRequest) => { ok: true; data: unknown } | { ok: false; error: string } | 'hang';
}

class FakeRelaySocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeRelaySocket[] = [];
  static hosts = new Map<string, MockHostActor>();

  readyState = FakeRelaySocket.OPEN;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  onclose: ((ev?: { code?: number; reason?: string }) => void) | null = null;

  watchedHostIds = new Set<string>();
  routes = new Map<string, string>(); // connId -> hostId
  connectHostCalls: Array<{ connId: string; hostId: string }> = [];

  constructor(public readonly url: string) {
    FakeRelaySocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === FakeRelaySocket.OPEN) {
        this.onopen?.();
      }
    });
  }

  emitJson(obj: unknown): void {
    if (this.readyState !== FakeRelaySocket.OPEN) return;
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  emitBinary(bytes: Uint8Array): void {
    if (this.readyState !== FakeRelaySocket.OPEN) return;
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: ab });
  }

  serverClose(code = 1006, reason = 'Relay closed'): void {
    if (this.readyState === FakeRelaySocket.CLOSED) return;
    this.readyState = FakeRelaySocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  close(): void {
    if (this.readyState === FakeRelaySocket.CLOSED) return;
    this.readyState = FakeRelaySocket.CLOSED;
    queueMicrotask(() => {
      this.onclose?.({ code: 1000, reason: 'Normal closure' });
    });
  }

  send(data: unknown): void {
    if (this.readyState !== FakeRelaySocket.OPEN) {
      throw new Error('Socket is closed');
    }
    if (data instanceof Uint8Array) {
      const { connId, e2eeFrame } = unwrapRelayBinary(data);
      const hostId = this.routes.get(connId);
      if (!hostId) return;
      const host = FakeRelaySocket.hosts.get(hostId);
      const ch = host?.channels.get(connId);
      if (!host || !ch || !host.online) return;
      const req = ch.decryptJson<ClientRpcRequest>(e2eeFrame);
      if (!req) return;
      const outcome = host.rpcHandler(req);
      if (outcome === 'hang') return;
      const respFrames = ch.encryptJson(
        outcome.ok
          ? { type: 'rpc_response', id: req.id, ok: true, data: outcome.data }
          : { type: 'rpc_response', id: req.id, ok: false, error: outcome.error }
      );
      queueMicrotask(() => {
        for (const f of respFrames) {
          this.emitBinary(wrapRelayBinary(connId, f));
        }
      });
      return;
    }

    const msg = JSON.parse(String(data)) as Record<string, unknown>;
    if (msg.type === 'client_presence_init') {
      this.watchedHostIds = new Set((msg.hostIds as string[]) || []);
      queueMicrotask(() => this.emitJson({ type: 'presence_challenge', nonce: 'test-nonce' }));
    } else if (msg.type === 'client_presence_auth') {
      const onlineHostIds = [...this.watchedHostIds].filter((id) => FakeRelaySocket.hosts.get(id)?.online);
      queueMicrotask(() => this.emitJson({ type: 'presence_snapshot', onlineHostIds }));
    } else if (msg.type === 'client_connect_host') {
      const connId = String(msg.connId);
      const hostId = String(msg.hostId);
      this.connectHostCalls.push({ connId, hostId });
      const host = FakeRelaySocket.hosts.get(hostId);
      if (!host || !host.online) {
        queueMicrotask(() =>
          this.emitJson({ type: 'relay_error', connId, code: 'HOST_UNAVAILABLE', message: '主机离线或尚未授权此设备' })
        );
        return;
      }
      this.routes.set(connId, hostId);
      const { ack, channel } = acceptClientHello({
        hello: msg.hello as HandshakeInitMessage,
        hostIdentity: host.identity,
        pairingPending: false
      });
      host.channels.set(connId, channel);
      queueMicrotask(() => this.emitJson({ type: 'relay_signal', connId, payload: ack }));
    } else if (msg.type === 'client_pair_lookup') {
      const connId = String(msg.connId);
      const firstHost = [...FakeRelaySocket.hosts.values()].find((h) => h.online);
      if (!firstHost) {
        queueMicrotask(() =>
          this.emitJson({ type: 'relay_error', connId, code: 'HOST_UNAVAILABLE', message: '目标宿主机当前离线' })
        );
        return;
      }
      this.routes.set(connId, firstHost.identity.id);
      const { ack, channel } = acceptClientHello({
        hello: msg.hello as HandshakeInitMessage,
        hostIdentity: firstHost.identity,
        pairingPending: true
      });
      firstHost.channels.set(connId, channel);
      queueMicrotask(() => {
        this.emitJson({ type: 'relay_signal', connId, payload: ack });
        queueMicrotask(() => {
          this.emitJson({ type: 'relay_signal', connId, payload: { type: 'pair_approved' } });
        });
      });
    }
  }

  static revokeHostClients(hostId: string): void {
    const host = FakeRelaySocket.hosts.get(hostId);
    if (!host) return;
    for (const sock of FakeRelaySocket.instances) {
      if (sock.readyState !== FakeRelaySocket.OPEN) continue;
      for (const [connId, hid] of [...sock.routes.entries()]) {
        if (hid === hostId) {
          sock.routes.delete(connId);
          host.channels.delete(connId);
          sock.emitJson({ type: 'peer_disconnected', connId, reason: 'revoked' });
        }
      }
      if (sock.watchedHostIds.has(hostId)) {
        sock.emitJson({ type: 'host_presence', hostId, online: false });
      }
    }
  }

  static setHostOnline(hostId: string, online: boolean): void {
    const host = FakeRelaySocket.hosts.get(hostId);
    if (!host) return;
    host.online = online;
    for (const sock of FakeRelaySocket.instances) {
      if (sock.readyState !== FakeRelaySocket.OPEN) continue;
      if (sock.watchedHostIds.has(hostId)) {
        sock.emitJson({ type: 'host_presence', hostId, online });
      }
      if (!online) {
        for (const [connId, hid] of [...sock.routes.entries()]) {
          if (hid === hostId) {
            sock.routes.delete(connId);
            host.channels.delete(connId);
            sock.emitJson({ type: 'peer_disconnected', connId, reason: 'host_offline' });
          }
        }
      }
    }
  }
}

describe('R07: Relay disconnect cleans up pending RPCs and target Host coming online auto-reconnects', () => {
  const origWebSocket = globalThis.WebSocket;

  beforeAll(() => {
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      writable: true,
      value: FakeRelaySocket
    });
  });

  beforeEach(() => {
    FakeRelaySocket.instances = [];
    FakeRelaySocket.hosts.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('closes an unsuccessful lookup immediately without replaying the one-time link', async () => {
    const transport = new PiGoTransport();
    const error = vi.fn();
    try {
      await transport.pair({
        relayUrl: 'ws://relay.test', credentialHash: 'a'.repeat(64), identity: generateIdentityKeyPair(),
        platform: 'web', deviceName: 'web', callbacks: { onError: error }
      });
      await new Promise(resolve => setTimeout(resolve, 5));
      expect(error).toHaveBeenCalledOnce();
      expect(transport.state).toBe('disconnected');
      expect(FakeRelaySocket.instances[0]?.readyState).toBe(FakeRelaySocket.CLOSED);
      transport.checkConnection();
      expect(FakeRelaySocket.instances).toHaveLength(1);
    } finally {
      transport.disconnect();
    }
  });

  it('sets a separate deadline for a manual confirmation and ignores approval after it expires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(host.id, {
      identity: host, online: true, channels: new Map(), rpcHandler: () => ({ ok: true, data: {} })
    });
    const deliver = FakeRelaySocket.prototype.emitJson;
    let approve!: () => void;
    vi.spyOn(FakeRelaySocket.prototype, 'emitJson').mockImplementation(function(this: FakeRelaySocket, data) {
      if ((data as { payload?: { type: string } }).payload?.type === 'pair_approved') {
        approve = () => deliver.call(this, data);
      } else {
        deliver.call(this, data);
      }
    });
    const transport = new PiGoTransport({ handshakeTimeoutMs: 50 });
    const sas = vi.fn();
    const error = vi.fn();
    const connected = vi.fn();
    try {
      await transport.pair({
        relayUrl: 'ws://relay.test', credentialHash: 'a'.repeat(64), identity: generateIdentityKeyPair(),
        platform: 'web', deviceName: 'web', callbacks: { onSasReady: sas, onError: error, onConnected: connected }
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sas).toHaveBeenCalledOnce();
      expect(error).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(transport.state).toBe('disconnected');
      expect(error).toHaveBeenCalledOnce();
      approve();
      expect(connected).not.toHaveBeenCalled();
      expect(FakeRelaySocket.instances).toHaveLength(1);
    } finally {
      transport.disconnect();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('only retries a trusted rejection marked temporary (retryable=%s)', async retryable => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(host.id, {
      identity: host, online: true, channels: new Map(), rpcHandler: () => ({ ok: true, data: {} })
    });
    const deliver = FakeRelaySocket.prototype.emitJson;
    let refused = false;
    vi.spyOn(FakeRelaySocket.prototype, 'emitJson').mockImplementation(function(this: FakeRelaySocket, data) {
      const msg = data as { connId: string; payload?: { type: string } };
      if (!refused && msg.payload?.type === 'e2ee_hello_ack') {
        refused = true;
        deliver.call(this, {
          type: 'relay_signal', connId: msg.connId,
          payload: { type: 'pair_rejected', retryable, reason: 'refused' }
        });
      } else deliver.call(this, data);
    });
    const transport = new PiGoTransport();
    const onError = vi.fn();
    const onConnected = vi.fn();
    try {
      await transport.connectTrustedViaRelay({
        relayUrl: 'ws://relay.test', hostId: host.id, expectedHostSignPub: host.publicKey,
        identity: generateIdentityKeyPair(), watchedHostIds: [host.id], callbacks: { onError, onConnected }
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(onError).toHaveBeenCalledWith('refused');
      expect(transport.state).toBe('disconnected');
      expect(FakeRelaySocket.instances[0]?.readyState).toBe(FakeRelaySocket.CLOSED);
      await vi.advanceTimersByTimeAsync(1800);
      expect(transport.isConnected).toBe(retryable);
      expect(onConnected).toHaveBeenCalledTimes(retryable ? 1 : 0);
      expect(FakeRelaySocket.instances).toHaveLength(retryable ? 2 : 1);
    } finally {
      transport.disconnect();
      vi.useRealTimers();
    }
  });

  it('auto-handshakes once when target host transitions offline -> online, and succeeds on host.info + workspaces.list', async () => {
    const hostIdObj = generateIdentityKeyPair();
    const clientIdObj = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(hostIdObj.id, {
      identity: hostIdObj,
      online: false,
      channels: new Map(),
      rpcHandler: (req) => {
        if (req.method === 'host.info') return { ok: true, data: { hostId: hostIdObj.id, hostName: 'Box' } };
        if (req.method === 'workspaces.list') return { ok: true, data: { workspaces: [{ id: 'w1', name: 'repo', path: '/repo' }] } };
        return { ok: true, data: {} };
      }
    });

    const transport = new PiGoTransport();
    const connectedIds: string[] = [];
    const presenceLog: Array<[string, boolean]> = [];

    await transport.connectTrustedViaRelay({
      relayUrl: 'ws://relay.test',
      hostId: hostIdObj.id,
      expectedHostSignPub: hostIdObj.publicKey,
      identity: clientIdObj,
      watchedHostIds: [hostIdObj.id],
      callbacks: {
        onHostPresence: (hid, on) => presenceLog.push([hid, on]),
        onConnected: (hid) => connectedIds.push(hid)
      }
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(transport.isConnected).toBe(false);
    expect(connectedIds).toHaveLength(0);

    // Host comes online -> transport should auto-handshake exactly once
    FakeRelaySocket.setHostOnline(hostIdObj.id, true);
    // Duplicate presence event must not trigger concurrent duplicate handshake
    FakeRelaySocket.setHostOnline(hostIdObj.id, true);
    await new Promise((r) => setTimeout(r, 30));

    expect(presenceLog.some(([h, on]) => h === hostIdObj.id && on)).toBe(true);
    expect(connectedIds).toEqual([hostIdObj.id]);
    expect(transport.isConnected).toBe(true);
    expect(FakeRelaySocket.instances[0]!.connectHostCalls).toHaveLength(1);

    const info = await transport.rpc<{ hostId: string }>({ method: 'host.info' });
    const ws = await transport.rpc<{ workspaces: unknown[] }>({ method: 'workspaces.list' });
    expect(info.hostId).toBe(hostIdObj.id);
    expect(ws.workspaces).toHaveLength(1);

    // Host restarts (goes offline then back online) -> auto-reconnects again over same Relay WS
    FakeRelaySocket.setHostOnline(hostIdObj.id, false);
    await new Promise((r) => setTimeout(r, 15));
    expect(transport.isConnected).toBe(false);

    FakeRelaySocket.setHostOnline(hostIdObj.id, true);
    await new Promise((r) => setTimeout(r, 30));
    expect(connectedIds).toEqual([hostIdObj.id, hostIdObj.id]);
    expect(transport.isConnected).toBe(true);
    const info2 = await transport.rpc<{ hostId: string }>({ method: 'host.info' });
    expect(info2.hostId).toBe(hostIdObj.id);

    transport.disconnect();
  });

  it('rejects in-flight RPC promptly and zeroes pending table when Relay socket closes unexpectedly', async () => {
    const hostIdObj = generateIdentityKeyPair();
    const clientIdObj = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(hostIdObj.id, {
      identity: hostIdObj,
      online: true,
      channels: new Map(),
      rpcHandler: () => 'hang'
    });

    const transport = new PiGoTransport();
    const errors: string[] = [];
    let connected = false;

    await transport.connectTrustedViaRelay({
      relayUrl: 'ws://relay.test',
      hostId: hostIdObj.id,
      expectedHostSignPub: hostIdObj.publicKey,
      identity: clientIdObj,
      watchedHostIds: [hostIdObj.id],
      callbacks: {
        onConnected: () => {
          connected = true;
        },
        onError: (m) => errors.push(m)
      }
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(connected).toBe(true);

    const reqPromise = transport.rpc({ method: 'workspaces.list' });
    expect(transport.pendingCount).toBe(1);

    // Relay unexpectedly drops the TCP/WS connection
    FakeRelaySocket.instances[0]!.serverClose(1006, 'Relay shutdown');

    await expect(reqPromise).rejects.toThrow(/断开|closed|Relay/i);
    expect(transport.pendingCount).toBe(0);
    expect(transport.isConnected).toBe(false);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    transport.disconnect();
  });

  it('ignores stale callbacks when switching hosts rapidly and settles old RPCs cleanly', async () => {
    const hostA = generateIdentityKeyPair();
    const hostB = generateIdentityKeyPair();
    const clientId = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(hostA.id, {
      identity: hostA,
      online: true,
      channels: new Map(),
      rpcHandler: () => 'hang'
    });
    FakeRelaySocket.hosts.set(hostB.id, {
      identity: hostB,
      online: true,
      channels: new Map(),
      rpcHandler: (req) => ({ ok: true, data: { hostId: hostB.id, method: req.method } })
    });

    const transport = new PiGoTransport();
    const aErrors: string[] = [];
    const bConnected: string[] = [];

    await transport.connectTrustedViaRelay({
      relayUrl: 'ws://relay.test',
      hostId: hostA.id,
      expectedHostSignPub: hostA.publicKey,
      identity: clientId,
      watchedHostIds: [hostA.id, hostB.id],
      callbacks: { onError: (m) => aErrors.push(m) }
    });
    await new Promise((r) => setTimeout(r, 20));

    const pendingA = transport.rpc({ method: 'workspaces.list' });

    // Rapidly switch to Host B
    await transport.connectTrustedViaRelay({
      relayUrl: 'ws://relay.test',
      hostId: hostB.id,
      expectedHostSignPub: hostB.publicKey,
      identity: clientId,
      watchedHostIds: [hostA.id, hostB.id],
      callbacks: { onConnected: (hid) => bConnected.push(hid) }
    });

    await expect(pendingA).rejects.toThrow(/Disconnected|断开/i);
    await new Promise((r) => setTimeout(r, 30));

    // Late close/error on old socket A must NOT trigger error callbacks or disrupt Host B
    FakeRelaySocket.instances[0]!.serverClose(1006, 'Late old socket close');
    expect(aErrors).toHaveLength(0);
    expect(bConnected).toEqual([hostB.id]);
    expect(transport.isConnected).toBe(true);
    const resB = await transport.rpc<{ hostId: string }>({ method: 'host.info' });
    expect(resB.hostId).toBe(hostB.id);
    expect(transport.pendingCount).toBe(0);

    // Manual disconnect rejects any new hanging RPC cleanly
    transport.disconnect();
    expect(transport.isConnected).toBe(false);
    expect(transport.pendingCount).toBe(0);

    // Restore original global WebSocket after last test
    void origWebSocket;
  });

  it('rejects hanging RPC when per-request timeout expires and clears pending table', async () => {
    const host = generateIdentityKeyPair();
    const client = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(host.id, {
      identity: host,
      online: true,
      channels: new Map(),
      rpcHandler: () => 'hang'
    });

    const transport = new PiGoTransport({ rpcTimeoutMs: 60 });
    await transport.connectTrustedViaRelay({
      relayUrl: 'ws://relay.test',
      hostId: host.id,
      expectedHostSignPub: host.publicKey,
      identity: client,
      watchedHostIds: [host.id],
      callbacks: {}
    });
    await new Promise((r) => setTimeout(r, 20));

    await expect(transport.rpc({ method: 'workspaces.list' })).rejects.toThrow(/超时|timeout/i);
    expect(transport.pendingCount).toBe(0);
    transport.disconnect();
  });

  it('first-time pair enters trusted lifecycle: recovers on Host restart without reload and produces exactly one active connection', async () => {
    const hostIdObj = generateIdentityKeyPair();
    const clientIdObj = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(hostIdObj.id, {
      identity: hostIdObj,
      online: true,
      channels: new Map(),
      rpcHandler: (req) => {
        if (req.method === 'workspaces.list') {
          return { ok: true, data: { workspaces: [{ id: 'w1', name: 'repo', path: '/repo' }] } };
        }
        return { ok: true, data: { hostId: hostIdObj.id } };
      }
    });

    const transport = new PiGoTransport();
    const connectedIds: string[] = [];
    const disconnects: Array<{ reason: string; intentional: boolean }> = [];
    const sasCodes: string[] = [];

    await transport.pair({
      relayUrl: 'ws://relay.test',
      credentialHash: 'a'.repeat(64),
      identity: clientIdObj,
      deviceName: 'Web Client',
      platform: 'web',
      callbacks: {
        onSasReady: (sas) => sasCodes.push(sas),
        onConnected: (hid) => connectedIds.push(hid),
        onDisconnected: (reason, intentional) => disconnects.push({ reason, intentional })
      }
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(sasCodes).toHaveLength(1);
    expect(connectedIds).toEqual([hostIdObj.id]);
    expect(transport.isConnected).toBe(true);
    expect(transport.state).toBe('ready');
    // Presence subscription must NOT trigger a redundant duplicate connect_host after initial pairing
    expect(FakeRelaySocket.instances).toHaveLength(1);
    expect(FakeRelaySocket.instances[0]!.connectHostCalls).toHaveLength(0);

    // Host restarts (goes offline then comes back online) WITHOUT page reload
    FakeRelaySocket.setHostOnline(hostIdObj.id, false);
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.isConnected).toBe(false);
    expect(transport.state).toBe('connecting');
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]?.intentional).toBe(false);

    FakeRelaySocket.setHostOnline(hostIdObj.id, true);
    await new Promise((r) => setTimeout(r, 30));
    expect(transport.isConnected).toBe(true);
    expect(transport.state).toBe('ready');
    expect(connectedIds).toEqual([hostIdObj.id, hostIdObj.id]);
    // Exactly one reconnect handshake and one active route
    expect(FakeRelaySocket.instances[0]!.connectHostCalls).toHaveLength(1);
    expect(FakeRelaySocket.instances[0]!.routes.size).toBe(1);

    const wsRes = await transport.rpc<{ workspaces: unknown[] }>({ method: 'workspaces.list' });
    expect(wsRes.workspaces).toHaveLength(1);

    // Intentional disconnect marks intentional=true and stays disconnected even if host presence toggles
    transport.disconnect('User logged out');
    expect(transport.state).toBe('disconnected');
    expect(disconnects[disconnects.length - 1]).toEqual({ reason: 'User logged out', intentional: true });
    FakeRelaySocket.setHostOnline(hostIdObj.id, true);
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.isConnected).toBe(false);
    expect(transport.state).toBe('disconnected');
  });

  it.each(['paired', 'returning'])('resumes a %s client on Host replacement even without a new presence event', async mode => {
    const host = generateIdentityKeyPair();
    const identity = generateIdentityKeyPair();
    const callbacks = { onConnected: vi.fn(), onDisconnected: vi.fn() };
    const relayUrl = 'ws://relay.test';
    const channels = new Map<string, E2EEChannel>();
    FakeRelaySocket.hosts.set(host.id, {
      identity: host, online: true, channels,
      rpcHandler: req => req.method === 'workspaces.list' ? 'hang' : { ok: true, data: { hostId: host.id } }
    });
    const transport = new PiGoTransport();
    try {
      if (mode === 'paired') {
        await transport.pair({
          relayUrl, credentialHash: 'a'.repeat(64), identity, deviceName: 'Web', platform: 'web', callbacks
        });
      } else {
        await transport.connectTrustedViaRelay({
          relayUrl, hostId: host.id, expectedHostSignPub: host.publicKey, identity, watchedHostIds: [host.id], callbacks
        });
      }
      await vi.waitFor(() => expect(transport.isConnected).toBe(true));
      const socket = FakeRelaySocket.instances[0]!;
      const handshakes = socket.connectHostCalls.length;
      const connId = [...socket.routes.keys()][0]!;
      const pending = transport.rpc({ method: 'workspaces.list' }).catch(err => err);
      socket.routes.delete(connId);
      channels.delete(connId);
      socket.emitJson({ type: 'peer_disconnected', connId, reason: 'host_replaced' });
      expect(socket.connectHostCalls).toHaveLength(handshakes + 1);
      // A newer Relay also notifies watching clients. This must be idempotent.
      FakeRelaySocket.setHostOnline(host.id, true);
      expect(await pending).toBeInstanceOf(Error);
      await vi.waitFor(() => expect(transport.isConnected).toBe(true));
      expect(callbacks.onConnected).toHaveBeenCalledTimes(2);
      expect(callbacks.onDisconnected).toHaveBeenCalledOnce();
      expect(FakeRelaySocket.instances).toHaveLength(1);
      expect(socket.connectHostCalls).toHaveLength(handshakes + 1);
      expect(socket.routes.size).toBe(1);
      expect(socket.routes.has(connId)).toBe(false);
      expect(await transport.rpc({ method: 'host.info' })).toEqual({ hostId: host.id });
      expect(transport.pendingCount).toBe(0);
    } finally {
      transport.disconnect();
    }
  });

  it('distinguishes device revocation from temporary offline: closes socket and does not auto-reconnect after revocation', async () => {
    const hostIdObj = generateIdentityKeyPair();
    const clientIdObj = generateIdentityKeyPair();
    FakeRelaySocket.hosts.set(hostIdObj.id, {
      identity: hostIdObj,
      online: true,
      channels: new Map(),
      rpcHandler: () => ({ ok: true, data: {} })
    });

    const transport = new PiGoTransport();
    const errors: string[] = [];
    const disconnects: Array<{ reason: string; intentional: boolean }> = [];

    await transport.pair({
      relayUrl: 'ws://relay.test',
      credentialHash: 'a'.repeat(64),
      identity: clientIdObj,
      deviceName: 'Revoked Device',
      platform: 'web',
      callbacks: {
        onDisconnected: (reason, intentional) => disconnects.push({ reason, intentional }),
        onError: (m) => errors.push(m)
      }
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(transport.isConnected).toBe(true);

    // Host revokes this device
    FakeRelaySocket.revokeHostClients(hostIdObj.id);
    await new Promise((r) => setTimeout(r, 20));

    expect(transport.isConnected).toBe(false);
    expect(transport.state).toBe('disconnected');
    expect(disconnects.some((d) => !d.intentional && /吊销/.test(d.reason))).toBe(true);
    expect(errors.some((e) => /吊销/.test(e))).toBe(true);

    // Even if host later comes online, revoked client must NOT reconnect
    FakeRelaySocket.setHostOnline(hostIdObj.id, true);
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.isConnected).toBe(false);
    expect(transport.state).toBe('disconnected');
  });

  it('recovers a dropped socket, retries a lost handshake, and cancels on disconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = generateIdentityKeyPair();
    const transport = new PiGoTransport({ handshakeTimeoutMs: 500 });
    const connected = vi.fn();
    FakeRelaySocket.hosts.set(host.id, {
      identity: host, online: true, channels: new Map(), rpcHandler: () => ({ ok: true, data: {} })
    });
    try {
      await transport.connectTrustedViaRelay({
        relayUrl: 'ws://relay.test', hostId: host.id, expectedHostSignPub: host.publicKey,
        identity: generateIdentityKeyPair(), watchedHostIds: [host.id], callbacks: { onConnected: connected }
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.isConnected).toBe(true);
      const send = FakeRelaySocket.prototype.send;
      let skipped = false;
      vi.spyOn(FakeRelaySocket.prototype, 'send').mockImplementation(function(this: FakeRelaySocket, data) {
        if (!skipped && typeof data === 'string' && JSON.parse(data).type === 'client_connect_host') {
          skipped = true;
          return;
        }
        send.call(this, data);
      });
      FakeRelaySocket.instances[0]!.serverClose();
      await vi.advanceTimersByTimeAsync(4000);
      expect(skipped).toBe(true);
      expect(connected).toHaveBeenCalledTimes(2);
      expect(FakeRelaySocket.instances).toHaveLength(3);
      FakeRelaySocket.instances[2]!.serverClose();
      transport.disconnect();
      transport.checkConnection();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(FakeRelaySocket.instances).toHaveLength(3);
    } finally {
      transport.disconnect();
      vi.useRealTimers();
    }
  });

  describe('slow, multi-frame history', () => {
    let transport: PiGoTransport;
    let socket: FakeRelaySocket;
    let channel: E2EEChannel;
    const requests: ClientRpcRequest[] = [];
    const read = { method: 'sessions.get', params: { sessionId: 'slow' } } as const;

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
      transport = new PiGoTransport();
      const host = generateIdentityKeyPair();
      const channels = new Map<string, E2EEChannel>();
      requests.length = 0;
      FakeRelaySocket.hosts.set(host.id, {
        identity: host, online: true, channels,
        rpcHandler: req => { requests.push(req); return 'hang'; }
      });
      await transport.connectTrustedViaRelay({
        relayUrl: 'ws://relay.test', hostId: host.id, expectedHostSignPub: host.publicKey,
        identity: generateIdentityKeyPair(), watchedHostIds: [host.id], callbacks: {}
      });
      await vi.advanceTimersByTimeAsync(0);
      socket = FakeRelaySocket.instances[0]!;
      channel = [...channels.values()][0]!;
    });

    afterEach(() => {
      transport.disconnect();
      vi.useRealTimers();
    });

    function reply(req: ClientRpcRequest, data: string) {
      return channel.encryptJson({ type: 'rpc_response', id: req.id, ok: true, data })
        .map(frame => wrapRelayBinary(channel.connId, frame));
    }

    it('allows the page and queued probe to finish, keeping write and explicit deadlines', async () => {
      const page = transport.rpc(read);
      const write = transport.rpc({ method: 'sessions.rename', params: { sessionId: 'slow', title: 'new' } }).catch(e => e);
      const strict = transport.rpc(read, { timeoutMs: 10_000 }).catch(e => e);
      const content = 'x'.repeat(1_600_000);
      for (const frame of reply(requests[0]!, content)) {
        await vi.advanceTimersByTimeAsync(5600);
        socket.emitBinary(frame);
      }
      expect(await strict).toMatchObject({ message: expect.stringContaining('10000ms') });
      expect(await write).toMatchObject({ message: expect.stringContaining('30000ms') });
      expect(await page).toBe(content);
      const probes = requests.filter(r => r.method === 'host.info');
      expect(probes).toHaveLength(1);
      socket.emitBinary(reply(probes[0]!, 'ok')[0]!);
      await vi.advanceTimersByTimeAsync(9000);
      expect(transport.pendingCount).toBe(0);
      expect(transport.isConnected).toBe(true);
      expect(FakeRelaySocket.instances).toHaveLength(1);
    });

    it('reconnects after fragments stop, without replaying the stalled request', async () => {
      const page = transport.rpc(read).catch(e => e);
      transport.checkConnection();
      await vi.advanceTimersByTimeAsync(6000);
      socket.emitBinary(reply(requests[0]!, 'x'.repeat(300_000))[0]!);
      await vi.advanceTimersByTimeAsync(7999);
      expect(transport.isConnected).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await page).toMatchObject({ message: expect.stringContaining('无响应') });
      await vi.advanceTimersByTimeAsync(2000);
      expect(FakeRelaySocket.instances).toHaveLength(2);
      expect(requests.filter(r => r.method === 'sessions.get')).toHaveLength(1);
      expect(transport.pendingCount).toBe(0);
    });

    it('bounds the wait even with continuous progress on an unrelated response', async () => {
      const page = transport.rpc(read).catch(e => e);
      void transport.rpc({ method: 'sessions.list' }).catch(() => {});
      const frames = reply(requests[1]!, 'x'.repeat(6_000_000));
      for (let i = 0; i < 23; i++) {
        await vi.advanceTimersByTimeAsync(5000);
        socket.emitBinary(frames[i]!);
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(await page).toMatchObject({ message: expect.stringContaining('120000ms') });
    });
  });

  it('probes a silent link once on resume and reconnects as a trusted client after pairing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const host = generateIdentityKeyPair();
    const transport = new PiGoTransport();
    const connected = vi.fn();
    FakeRelaySocket.hosts.set(host.id, {
      identity: host, online: true, channels: new Map(), rpcHandler: () => 'hang'
    });
    try {
      await transport.pair({
        relayUrl: 'ws://relay.test', credentialHash: 'a'.repeat(64), identity: generateIdentityKeyPair(),
        deviceName: 'mobile', platform: 'web', callbacks: { onConnected: connected }
      });
      await vi.advanceTimersByTimeAsync(0);
      transport.checkConnection();
      transport.checkConnection();
      expect(transport.pendingCount).toBe(1);
      await vi.advanceTimersByTimeAsync(9100);
      expect(connected).toHaveBeenCalledTimes(2);
      expect(FakeRelaySocket.instances[1]!.connectHostCalls).toHaveLength(1);
      expect(transport.pendingCount).toBe(0);
      FakeRelaySocket.revokeHostClients(host.id);
      transport.checkConnection();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeRelaySocket.instances).toHaveLength(2);
      expect(transport.isConnected).toBe(false);
    } finally {
      transport.disconnect();
      vi.useRealTimers();
    }
  });
});
