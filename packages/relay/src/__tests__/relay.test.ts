import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  acceptClientHello,
  completeClientHandshake,
  createClientHello,
  generateIdentityKeyPair,
  generateShortCode,
  hashShortCode,
  signB64,
  unwrapRelayBinary,
  utf8ToBytes,
  wrapRelayBinary,
  type IdentityKeyPair,
  type RelayServerToClientMessage,
  type RelayServerToHostMessage
} from '@pi-go/protocol';
import { PiGoRelayServer } from '../server.js';
import { ShortCodeGuard } from '../short-code.js';

function nextJson<T>(ws: WebSocket): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return;
      cleanup();
      resolve(JSON.parse(raw.toString('utf8')) as T);
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

async function watchPresence(ws: WebSocket, device: IdentityKeyPair, hostIds: string[], discover = false) {
  const challenge = nextJson<RelayServerToClientMessage>(ws);
  ws.send(JSON.stringify({ type: 'client_presence_init', clientPubKey: device.publicKey, hostIds, discover }));
  const reply = await challenge;
  if (reply.type !== 'presence_challenge') throw new Error(`Expected presence challenge, got ${reply.type}`);
  const signature = signB64(utf8ToBytes(`pigo-presence-v1|${reply.nonce}|${device.publicKey}`), device.privateKey);
  const snapshot = nextJson<RelayServerToClientMessage>(ws);
  ws.send(JSON.stringify({ type: 'client_presence_auth', signature }));
  return snapshot;
}

function nextBinary(ws: WebSocket): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return;
      cleanup();
      resolve(raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer));
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

describe('@pi-go/relay ShortCodeGuard & blind E2EE relay', () => {
  let relay: PiGoRelayServer | null = null;
  const openSockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of openSockets.splice(0)) {
      try { ws.close(); } catch {}
    }
    if (relay) {
      await relay.stop();
      relay = null;
    }
  });

  it('keeps the Host connected and allows resync if the initial device merge cannot be saved', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test' });
    const { port } = await relay.start();
    const ws = await openWs(`ws://127.0.0.1:${port}/ws/host`);
    openSockets.push(ws);
    const host = generateIdentityKeyPair();
    const messages: RelayServerToHostMessage[] = [];
    ws.on('message', msg => messages.push(JSON.parse(msg.toString())));
    vi.spyOn(relay.hub, 'mergeHostTrustedDevices').mockImplementationOnce(() => { throw new Error('disk busy'); });
    const trustedDevices = [{
      id: 'phone', name: 'Phone', publicKey: 'phone-key', platform: 'web', addedAt: new Date().toISOString()
    }];
    ws.send(JSON.stringify({
      type: 'host_register', hostId: host.id, hostSignPub: host.publicKey, hostName: 'Test Host',
      relaySecret: 'test', allowedClientPubKeys: ['phone-key'], trustedDevices
    }));
    await vi.waitFor(() => expect(messages.some(m => m.type === 'host_error')).toBe(true));
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.ok).toBe(true);
    await health.text();
    ws.send(JSON.stringify({ type: 'host_fleet_sync_mode', fleetDeviceSync: true, trustedDevices }));
    await vi.waitFor(() => expect(messages.some(m => m.type === 'hub_trusted_devices')).toBe(true));
    expect(relay.hub.getFleetTrustedDevices().devices).toEqual(trustedDevices);
  });

  it('deduplicates a retried removal and preserves a newer explicit pairing', () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test' });
    const { hub } = relay;
    const action = { publicKey: 'phone-key', revokedAt: '2026-01-01T12:00:00.000Z' };
    const removed = hub.revokeFleetTrustedDevice(action);
    expect(hub.revokeFleetTrustedDevice(action)).toEqual(removed);
    const device = { id: 'phone', name: 'Phone', publicKey: action.publicKey, platform: 'web', addedAt: '2026-01-01T12:00:01.000Z' };
    const added = hub.upsertFleetTrustedDevice({ device });
    expect(hub.revokeFleetTrustedDevice(action)).toEqual(added);
    expect(hub.revokeFleetTrustedDevice({ publicKey: action.publicKey }).devices).toEqual([]);
  });

  it('stops with a host that has not registered yet, including clients delaying their close reply', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test' });
    const { port } = await relay.start();
    const host = await openWs(`ws://127.0.0.1:${port}/ws/host`);
    const client = await openWs(`ws://127.0.0.1:${port}/ws/client`);
    openSockets.push(host, client);
    client.pause();
    try {
      let done = false;
      const stop = relay.stop().then(() => { done = true; });
      await vi.waitFor(() => expect(done).toBe(true), { timeout: 2000 });
      await stop;
      expect(host.readyState).toBe(WebSocket.CLOSED);
    } finally {
      client.resume();
      client.terminate();
      host.terminate();
    }
  });

  it('terminates a stale client that never responds to heartbeat pings', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test', heartbeatMs: 50 });
    const { port } = await relay.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/client`, { autoPong: false });
    openSockets.push(ws);
    let ping = false;
    ws.once('ping', () => { ping = true; });
    await new Promise<void>((resolve, reject) => {
      ws.once('close', () => resolve());
      ws.once('error', reject);
    });
    expect(ping).toBe(true);
  });

  it('retires incomplete clients even with automatic pongs, keeping watchers and pending approvals', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test', heartbeatMs: 120 });
    const { port } = await relay.start();
    const base = `ws://127.0.0.1:${port}/ws/`;
    const host = generateIdentityKeyPair();
    const device = generateIdentityKeyPair();
    const server = await openWs(base + 'host');
    openSockets.push(server);
    const registered = nextJson(server);
    server.send(JSON.stringify({
      type: 'host_register', hostId: host.id, hostName: 'fixture', hostSignPub: host.publicKey,
      relaySecret: 'test', allowedClientPubKeys: []
    }));
    await registered;
    const pending = await openWs(base + 'client');
    openSockets.push(pending);
    const connId = 'awaiting-user';
    relay.shortCodes.register(host.id, 'link', 60, 2);
    const { hello } = createClientHello({ connId, hostId: host.id, identity: device });
    const incoming = nextJson(server);
    pending.send(JSON.stringify({ type: 'client_pair_lookup', connId, codeHash: 'link', hello }));
    expect(await incoming).toMatchObject({ type: 'client_connected', connId });

    const watcher = await openWs(base + 'client');
    const abandoned = await openWs(base + 'client');
    openSockets.push(watcher, abandoned);
    abandoned.send(JSON.stringify({ type: 'client_presence_init', clientPubKey: device.publicKey, hostIds: [host.id] }));
    expect(await watchPresence(watcher, device, [host.id])).toEqual({ type: 'presence_snapshot', onlineHostIds: [] });
    await vi.waitFor(() => expect(abandoned.readyState).toBe(WebSocket.CLOSED));
    expect(pending.readyState).toBe(WebSocket.OPEN);
    expect(watcher.readyState).toBe(WebSocket.OPEN);
    expect(relay['clients'].size).toBe(2);

    server.send(JSON.stringify({ type: 'relay_signal', connId, payload: { type: 'pair_rejected', reason: 'cancelled' } }));
    await vi.waitFor(() => expect(pending.readyState).toBe(WebSocket.CLOSED));
    expect(watcher.readyState).toBe(WebSocket.OPEN);
    expect(relay['clients'].size).toBe(1);
  });

  it('drops only a backed-up receiver and continues relaying to the other client', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test' });
    const { port } = await relay.start();
    const base = 'ws://127.0.0.1:' + port + '/ws/';
    const hostId = generateIdentityKeyPair();
    const host = await openWs(base + 'host');
    openSockets.push(host);
    const registered = nextJson(host);
    host.send(JSON.stringify({
      type: 'host_register', hostId: hostId.id, hostName: 'fixture',
      hostSignPub: hostId.publicKey, relaySecret: 'test', allowedClientPubKeys: []
    }));
    await registered;
    const connect = async (connId: string) => {
      const ws = await openWs(base + 'client');
      openSockets.push(ws);
      const { hello } = createClientHello({ connId, hostId: hostId.id, identity: generateIdentityKeyPair() });
      relay!.shortCodes.register(hostId.id, connId, 60, 2);
      const incoming = nextJson(host);
      ws.send(JSON.stringify({ type: 'client_pair_lookup', connId, codeHash: connId, hello }));
      expect(await incoming).toMatchObject({ type: 'client_connected', connId });
      return ws;
    };
    const slow = await connect('slow');
    const healthy = await connect('healthy');
    const slowReceiver = relay['routes'].get('slow')!.client.ws;
    const hostReceiver = relay['hosts'].get(hostId.id)!.ws;
    const payload = Buffer.from([1, 3, 4, 7]);
    const backlog = vi.spyOn(slowReceiver, 'bufferedAmount', 'get').mockReturnValue(32 * 1024 * 1024 - 1);
    const shared = vi.spyOn(hostReceiver, 'bufferedAmount', 'get').mockReturnValue(40 * 1024 * 1024);
    try {
      const notification = nextJson(host);
      const goodFrame = nextBinary(healthy);
      host.send(wrapRelayBinary('slow', payload));
      host.send(wrapRelayBinary('healthy', payload));
      expect(unwrapRelayBinary(await goodFrame)).toEqual({ connId: 'healthy', e2eeFrame: payload });
      expect(await notification).toEqual({ type: 'client_disconnected', connId: 'slow' });
      await vi.waitFor(() => expect(slow.readyState).toBe(WebSocket.CLOSED));
      expect([...relay['routes'].keys()]).toEqual(['healthy']);
      expect(host.readyState).toBe(WebSocket.OPEN);
      shared.mockReturnValue(64 * 1024 * 1024 - 1);
      const disconnect = nextJson(healthy);
      healthy.send(wrapRelayBinary('healthy', payload));
      await vi.waitFor(() => expect(host.readyState).toBe(WebSocket.CLOSED));
      expect(await disconnect).toEqual({ type: 'peer_disconnected', reason: 'host_offline', connId: 'healthy' });
      expect(relay['routes'].size).toBe(0);
    } finally {
      backlog.mockRestore();
      shared.mockRestore();
    }
  });

  it('keeps opaque Host links independent of failed lookups but enforces TTL and IP limits', () => {
    let now = 1000;
    const guard = new ShortCodeGuard({ now: () => now });
    guard.register('a', 'first', 60, 2);
    guard.register('b', 'second', 60, 2);
    guard.register('a', 'new', 60, 2);
    for (let i = 0; i < 5; i++) expect(guard.lookup('first', 'same').ok).toBe(false);
    expect(guard.lookup('new', 'same')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    expect(guard.lookup('second', 'other')).toEqual({ ok: true, hostId: 'b' });
    expect(guard.lookup('new', 'other')).toEqual({ ok: true, hostId: 'a' });
    now += 60_000;
    expect(guard.lookup('new', 'other')).toMatchObject({ ok: false, code: 'INVALID_OR_EXPIRED' });
  });

  it('reclaims inactive sources without forgetting recent attempts or extending a limit on denial', () => {
    let now = 1_000;
    const guard = new ShortCodeGuard({ now: () => now, maxPerMin: 2 });
    expect(guard.checkRateLimit('returning')).toBe(true);
    for (let i = 0; i < 10_000; i++) guard.checkRateLimit('old-' + i);
    now += 40_000;
    expect(guard.checkRateLimit('returning')).toBe(true);
    now += 19_999;
    expect(guard.checkRateLimit('returning')).toBe(false);
    now += 1;
    expect(guard.checkRateLimit('new')).toBe(true);
    expect(guard['ipAttempts'].size).toBe(2);
    expect(guard.checkRateLimit('returning')).toBe(true);
    expect(guard.checkRateLimit('returning')).toBe(false);
    now += 40_000;
    expect(guard.checkRateLimit('returning')).toBe(true);
    expect(guard.checkRateLimit('returning')).toBe(false);
  });

  it('reclaims expired pairing records on an idle Relay poll without another lookup', () => {
    let now = 1_000;
    const guard = new ShortCodeGuard({ now: () => now });
    guard.register('first', 'short', 30, 2);
    guard.register('second', 'long', 180, 2);
    guard.checkRateLimit('old');
    const idle = new PiGoRelayServer({ relaySecret: 'test', shortCodeGuard: guard });
    now += 60_000;
    idle.refreshUpdates();
    expect(guard['ipAttempts'].size).toBe(0);
    expect([...guard['hostToCode'].keys()]).toEqual(['second']);
    expect([...guard['codes'].keys()]).toEqual(['long']);
  });

  it('expires short codes after 60s and trips circuit breaker after 3 failed guesses', () => {
    let now = 1_000_000;
    const guard = new ShortCodeGuard({ now: () => now, maxPerMin: 5, maxCodeFails: 3 });
    const code = generateShortCode();
    const validHash = hashShortCode(code);
    guard.register('host-1', validHash, 60);

    // 3 wrong guesses trip the circuit breaker and invalidate the active code
    expect(guard.lookup('bad-1', '1.1.1.1').ok).toBe(false);
    expect(guard.lookup('bad-2', '1.1.1.2').ok).toBe(false);
    expect(guard.lookup('bad-3', '1.1.1.3').ok).toBe(false);
    expect(guard.lookup(validHash, '1.1.1.4').ok).toBe(false);

    // Re-register and test 60s expiry
    guard.register('host-1', validHash, 60);
    expect(guard.lookup(validHash, '2.2.2.1')).toEqual({ ok: true, hostId: 'host-1' });
    now += 61_000;
    expect(guard.lookup(validHash, '2.2.2.2').ok).toBe(false);

    // Test 5/min per-IP rate limiting
    guard.register('host-1', validHash, 60);
    for (let i = 0; i < 5; i++) {
      expect(guard.lookup(validHash, '9.9.9.9').ok).toBe(true);
    }
    const sixth = guard.lookup(validHash, '9.9.9.9');
    expect(sixth.ok).toBe(false);
    if (!sixth.ok) expect(sixth.code).toBe('RATE_LIMITED');
  });

  it('authenticates returning devices via Ed25519 challenge-response, hides unknown hosts, and blindly forwards E2EE frames', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'top-secret-relay' });
    const { port } = await relay.start();

    const hostId = generateIdentityKeyPair();
    const trustedClient = generateIdentityKeyPair();
    const strangerClient = generateIdentityKeyPair();

    // 1. Host connects & uploads whitelist
    const hostWs = await openWs(`ws://127.0.0.1:${port}/ws/host`);
    openSockets.push(hostWs);
    const hostRegP = nextJson<RelayServerToHostMessage>(hostWs);
    hostWs.send(
      JSON.stringify({
        type: 'host_register',
        hostId: hostId.id,
        hostName: 'headless-linux',
        hostSignPub: hostId.publicKey,
        relaySecret: 'top-secret-relay',
        allowedClientPubKeys: [trustedClient.publicKey]
      })
    );
    expect(await hostRegP).toEqual({ type: 'host_registered', hostId: hostId.id });

    // 2. Stranger probes same hostId -> sees empty onlineHostIds (zero info leak)
    const strangerWs = await openWs(`ws://127.0.0.1:${port}/ws/client`);
    openSockets.push(strangerWs);
    expect(await watchPresence(strangerWs, strangerClient, [hostId.id]))
      .toEqual({ type: 'presence_snapshot', onlineHostIds: [] });

    // 3. Trusted returning device authenticates -> sees host online immediately
    const clientWs = await openWs(`ws://127.0.0.1:${port}/ws/client`);
    openSockets.push(clientWs);
    expect(await watchPresence(clientWs, trustedClient, [hostId.id]))
      .toEqual({ type: 'presence_snapshot', onlineHostIds: [hostId.id] });

    // 4. End-to-end encrypted handshake + blind binary message roundtrip
    const connId = 'c-100';
    const { hello, ephemeral } = createClientHello({ connId, hostId: hostId.id, identity: trustedClient });
    const hostIncomingP = nextJson<RelayServerToHostMessage>(hostWs);
    clientWs.send(JSON.stringify({ type: 'client_connect_host', connId, hostId: hostId.id, hello }));
    const incoming = await hostIncomingP;
    expect(incoming.type).toBe('client_connected');

    const { ack, channel: hostCh } = acceptClientHello({ hello, hostIdentity: hostId });
    const clientSigP = nextJson<RelayServerToClientMessage>(clientWs);
    hostWs.send(JSON.stringify({ type: 'relay_signal', connId, payload: ack }));
    const sigMsg = await clientSigP;
    expect(sigMsg.type).toBe('relay_signal');

    const clientCh = completeClientHandshake({
      hello,
      clientEphemeral: ephemeral,
      ack,
      expectedHostSignPub: hostId.publicKey
    });

    const hostBinP = nextBinary(hostWs);
    for (const f of clientCh.encryptJson({ id: 'req-1', method: 'workspaces.list' })) {
      clientWs.send(wrapRelayBinary(connId, f), { binary: true });
    }
    const receivedAtHost = unwrapRelayBinary(await hostBinP);
    expect(receivedAtHost.connId).toBe(connId);
    expect(hostCh.decryptJson(receivedAtHost.e2eeFrame)).toEqual({ id: 'req-1', method: 'workspaces.list' });

    // 5. Revoking client pubkey kicks connection immediately with explicit revoked reason
    const peerDiscP = nextJson<RelayServerToClientMessage>(clientWs);
    hostWs.send(JSON.stringify({ type: 'host_whitelist_sync', allowedClientPubKeys: [] }));
    expect(await peerDiscP).toEqual({ type: 'peer_disconnected', connId, reason: 'revoked' });
  });

  it('wakes only clients whose trusted routes were replaced, in disconnect then online order', async () => {
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'test' });
    const { port } = await relay.start();
    const base = `ws://127.0.0.1:${port}/ws/`;
    const host = generateIdentityKeyPair();
    const device = generateIdentityKeyPair();
    const register = async (name: string, trusted = true) => {
      const ws = await openWs(base + 'host');
      openSockets.push(ws);
      const registered = nextJson(ws);
      ws.send(JSON.stringify({
        type: 'host_register', hostId: host.id, hostName: name, hostSignPub: host.publicKey,
        relaySecret: 'test', allowedClientPubKeys: trusted ? [device.publicKey] : []
      }));
      expect(await registered).toMatchObject({ type: 'host_registered' });
      return ws;
    };
    const first = await register('first');
    const watch = async () => {
      const ws = await openWs(base + 'client');
      openSockets.push(ws);
      expect(await watchPresence(ws, device, [], true))
        .toMatchObject({ type: 'presence_snapshot', onlineHostIds: [host.id] });
      const events: RelayServerToClientMessage[] = [];
      ws.on('message', data => events.push(JSON.parse(data.toString())));
      return { ws, events };
    };
    const active = await watch();
    const observer = await watch();
    const connect = async (server: WebSocket, connId: string) => {
      const { hello } = createClientHello({ connId, hostId: host.id, identity: device });
      const connected = nextJson(server);
      active.ws.send(JSON.stringify({ type: 'client_connect_host', connId, hostId: host.id, hello }));
      expect(await connected).toMatchObject({ type: 'client_connected', connId });
    };
    await connect(first, 'one');
    relay.shortCodes.register(host.id, 'old-link', 60, 2);
    const second = await register('second');
    await vi.waitFor(() => expect(active.events).toHaveLength(2));
    expect(active.events).toMatchObject([
      { type: 'peer_disconnected', connId: 'one', reason: 'host_replaced' },
      { type: 'host_presence', hostId: host.id, online: true, host: { hostName: 'second' } }
    ]);
    expect(relay.shortCodes.lookup('old-link', 'local').ok).toBe(false);
    await connect(second, 'two');
    await register('replacement without device', false);
    const offline = { type: 'host_presence', hostId: host.id, online: false };
    await vi.waitFor(() => expect(observer.events).toEqual([offline]));
    await vi.waitFor(() => expect(active.events.slice(2)).toEqual([
      { type: 'peer_disconnected', connId: 'two', reason: 'host_replaced' }, offline
    ]));
  });

  it('serves /version.json, signed manifests, Tauri latest.json, blocks path traversal, and broadcasts update_available over WS', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { sha256Hex, signUpdateManifest } = await import('@pi-go/protocol');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-relay-upd-'));
    try {
      const webDir = path.join(tmpRoot, 'web');
      const updatesDir = path.join(tmpRoot, 'updates');
      fs.mkdirSync(webDir, { recursive: true });
      fs.mkdirSync(path.join(updatesDir, 'desktop'), { recursive: true });
      fs.writeFileSync(
        path.join(webDir, 'version.json'),
        JSON.stringify({ version: '0.2.0', buildId: 'web-b1', builtAt: '2026-12-23T12:00:00.000Z' })
      );

      const signer = generateIdentityKeyPair();
      const dmgBytes = utf8ToBytes('fake-dmg-payload');
      fs.writeFileSync(path.join(updatesDir, 'desktop', 'Pi-Go-0.2.0.dmg'), dmgBytes);
      const desktopManifest = signUpdateManifest(
        {
          schemaVersion: 1,
          target: 'desktop',
          version: '0.2.0',
          buildId: 'desk-b1',
          publishedAt: '2026-12-23T12:00:00.000Z',
          notes: 'Desktop release',
          platforms: {
            'darwin-aarch64': {
              url: '/updates/desktop/Pi-Go-0.2.0.dmg',
              sha256: sha256Hex(dmgBytes),
              size: dmgBytes.byteLength,
              nativeSignature: 'tauri-minisign-sig'
            }
          }
        },
        signer
      );
      fs.writeFileSync(path.join(updatesDir, 'desktop', 'manifest.json'), JSON.stringify(desktopManifest));

      relay = new PiGoRelayServer({
        port: 0,
        host: '127.0.0.1',
        relaySecret: 'upd-secret',
        webDistDir: webDir,
        updatesDir,
        updatePollMs: 0
      });
      const { port } = await relay.start();
      const base = `http://127.0.0.1:${port}`;

      // 1. /version.json
      const verRes = await fetch(`${base}/version.json`);
      expect(verRes.status).toBe(200);
      expect(verRes.headers.get('access-control-allow-origin')).toBe('*');
      expect(await verRes.json()).toMatchObject({ version: '0.2.0', buildId: 'web-b1' });

      // 2. /updates/desktop/latest.json synthesized for Tauri updater with subpath prefix header
      const latestRes = await fetch(`${base}/updates/desktop/latest.json`, {
        headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.com', 'x-forwarded-prefix': '/pi-go' }
      });
      expect(latestRes.status).toBe(200);
      const latest = (await latestRes.json()) as {
        version: string;
        platforms: Record<string, { url: string; signature: string }>;
      };
      expect(latest.version).toBe('0.2.0');
      expect(latest.platforms['darwin-aarch64']).toEqual({
        signature: 'tauri-minisign-sig',
        url: 'https://example.com/pi-go/updates/desktop/Pi-Go-0.2.0.dmg'
      });

      // 3. Artifact download + traversal rejection
      const dlRes = await fetch(`${base}/updates/desktop/Pi-Go-0.2.0.dmg`);
      expect(dlRes.status).toBe(200);
      expect(await dlRes.text()).toBe('fake-dmg-payload');

      const badRes = await fetch(`${base}/updates/desktop/%2e%2e%2fsecret.txt`);
      expect(badRes.status).toBe(403);

      // 4. Connect a host and client, publish host manifest, and verify WS update_available broadcast
      const hostIdentity = generateIdentityKeyPair();
      const hostWs = await openWs(`ws://127.0.0.1:${port}/ws/host`);
      openSockets.push(hostWs);
      const regP = nextJson<RelayServerToHostMessage>(hostWs);
      hostWs.send(
        JSON.stringify({
          type: 'host_register',
          hostId: hostIdentity.id,
          hostName: 'srv',
          hostSignPub: hostIdentity.publicKey,
          relaySecret: 'upd-secret',
          allowedClientPubKeys: []
        })
      );
      expect(await regP).toEqual({ type: 'host_registered', hostId: hostIdentity.id });

      const clientWs = await openWs(`ws://127.0.0.1:${port}/ws/client`);
      openSockets.push(clientWs);

      fs.mkdirSync(path.join(updatesDir, 'host'), { recursive: true });
      const hostPkg = utf8ToBytes('fake-host-tarball');
      fs.writeFileSync(path.join(updatesDir, 'host', 'host-0.2.0.tar.gz'), hostPkg);
      const hostManifest = signUpdateManifest(
        {
          schemaVersion: 1,
          target: 'host',
          version: '0.2.0',
          buildId: 'host-b2',
          publishedAt: '2026-12-23T12:05:00.000Z',
          artifact: {
            url: '/updates/host/host-0.2.0.tar.gz',
            sha256: sha256Hex(hostPkg),
            size: hostPkg.byteLength
          }
        },
        signer
      );
      fs.writeFileSync(path.join(updatesDir, 'host', 'manifest.json'), JSON.stringify(hostManifest));

      const hostNotifP = nextJson<RelayServerToHostMessage>(hostWs);
      const clientNotifP = nextJson<RelayServerToClientMessage>(clientWs);
      const changes = relay.refreshUpdates();
      expect(changes).toEqual([{ target: 'host', version: '0.2.0', buildId: 'host-b2' }]);
      expect(await hostNotifP).toEqual({
        type: 'update_available',
        target: 'host',
        version: '0.2.0',
        buildId: 'host-b2'
      });
      expect(await clientNotifP).toEqual({
        type: 'update_available',
        target: 'host',
        version: '0.2.0',
        buildId: 'host-b2'
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('acts as Host Control Hub: authenticates /api/hub/*, publishes remotely, orchestrates rolling rollout with circuit breaker, and rolls back manifests', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { createRelayManifest, sha256Hex } = await import('@pi-go/protocol');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-relay-hub-'));
    try {
      const updatesDir = path.join(tmpRoot, 'updates');
      const dataDir = path.join(tmpRoot, 'hub-data');
      const secret = 'hub-admin-secret';

      relay = new PiGoRelayServer({
        port: 0,
        host: '127.0.0.1',
        relaySecret: secret,
        updatesDir,
        dataDir,
        updatePollMs: 0
      });
      const { port } = await relay.start();
      const base = `http://127.0.0.1:${port}`;
      const authHeaders = { authorization: `Bearer ${secret}` };

      // 1. Rejects unauthorized /api/hub/status
      const unauth = await fetch(`${base}/api/hub/status`);
      expect(unauth.status).toBe(401);

      // 2. Connect two supervisor-managed Hosts with telemetry
      const hostA = generateIdentityKeyPair();
      const hostB = generateIdentityKeyPair();

      const msgsA: RelayServerToHostMessage[] = [];
      const msgsB: RelayServerToHostMessage[] = [];

      const wsA = await openWs(`ws://127.0.0.1:${port}/ws/host`);
      const wsB = await openWs(`ws://127.0.0.1:${port}/ws/host`);
      openSockets.push(wsA, wsB);
      wsA.on('message', (d, isBin) => { if (!isBin) msgsA.push(JSON.parse(d.toString('utf8'))); });
      wsB.on('message', (d, isBin) => { if (!isBin) msgsB.push(JSON.parse(d.toString('utf8'))); });

      wsA.send(JSON.stringify({
        type: 'host_register',
        hostId: hostA.id,
        hostName: 'host-a',
        hostSignPub: hostA.publicKey,
        relaySecret: secret,
        allowedClientPubKeys: [],
        telemetry: {
          hostVersion: '0.1.0',
          hostBuildId: 'b1',
          managedBySupervisor: true,
          trustMode: 'relay',
          updateState: 'idle',
          autoUpdate: true,
          activeWorkerCount: 0,
          piInstalled: true,
          piVersion: '1.11.0'
        }
      }));
      wsB.send(JSON.stringify({
        type: 'host_register',
        hostId: hostB.id,
        hostName: 'host-b',
        hostSignPub: hostB.publicKey,
        relaySecret: secret,
        allowedClientPubKeys: [],
        telemetry: {
          hostVersion: '0.1.0',
          hostBuildId: 'b1',
          managedBySupervisor: true,
          trustMode: 'relay',
          updateState: 'idle',
          autoUpdate: true,
          activeWorkerCount: 0,
          piInstalled: true,
          piVersion: '1.11.0'
        }
      }));

      await new Promise((r) => setTimeout(r, 80));

      // Verify both hosts received hub_policy and appear in /api/hub/status
      expect(msgsA.some((m) => m.type === 'hub_policy')).toBe(true);
      expect(msgsB.some((m) => m.type === 'hub_policy')).toBe(true);

      const statusRes = await fetch(`${base}/api/hub/status`, { headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const snap1 = (await statusRes.json()) as { hosts: Array<{ hostId: string }>; policy: { rolloutStrategy: string } };
      expect(snap1.hosts).toHaveLength(2);
      expect(snap1.policy.rolloutStrategy).toBe('rolling');

      // 3. Remote publish: reject bad X-Sha256, then upload valid tarball + Relay-trusted manifest
      const pkgV2 = utf8ToBytes('host-tarball-v2');
      const badUpload = await fetch(`${base}/api/hub/publish/host/pi-go-host-0.2.0-b2.tar.gz`, {
        method: 'PUT',
        headers: { ...authHeaders, 'x-sha256': '0'.repeat(64) },
        body: pkgV2
      });
      expect(badUpload.status).toBe(400);

      const okUpload = await fetch(`${base}/api/hub/publish/host/pi-go-host-0.2.0-b2.tar.gz`, {
        method: 'PUT',
        headers: { ...authHeaders, 'x-sha256': sha256Hex(pkgV2) },
        body: pkgV2
      });
      expect(okUpload.status).toBe(200);

      const manifestV2 = createRelayManifest({
        schemaVersion: 1,
        target: 'host',
        version: '0.2.0',
        buildId: 'b2',
        publishedAt: '2026-12-23T12:10:00.000Z',
        artifact: {
          url: '/updates/host/pi-go-host-0.2.0-b2.tar.gz',
          sha256: sha256Hex(pkgV2),
          size: pkgV2.byteLength
        }
      });
      const pubV2 = await fetch(`${base}/api/hub/publish/host/manifest.json`, {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(manifestV2)
      });
      expect(pubV2.status).toBe(200);

      await new Promise((r) => setTimeout(r, 80));

      // Rolling rollout: ONLY host-a gets hub_command first, host-b waits!
      expect(msgsA.filter((m) => m.type === 'hub_command')).toHaveLength(1);
      expect(msgsB.filter((m) => m.type === 'hub_command')).toHaveLength(0);

      // 4. Simulate host-a rolling back from 0.2.0-b2 -> trips circuit breaker, host-b stays untouched!
      wsA.send(JSON.stringify({
        type: 'host_telemetry',
        telemetry: {
          hostVersion: '0.1.0',
          hostBuildId: 'b1',
          managedBySupervisor: true,
          trustMode: 'relay',
          updateState: 'error',
          autoUpdate: true,
          rollbackFrom: '0.2.0-b2',
          activeWorkerCount: 0
        }
      }));
      await new Promise((r) => setTimeout(r, 80));

      const breakerSnap = (await (await fetch(`${base}/api/hub/status`, { headers: authHeaders })).json()) as {
        policy: { pausedReleaseId?: string };
        activeRollout?: { paused: boolean };
      };
      expect(breakerSnap.policy.pausedReleaseId).toBe('0.2.0-b2');
      expect(breakerSnap.activeRollout?.paused).toBe(true);
      expect(msgsB.filter((m) => m.type === 'hub_command')).toHaveLength(0);

      // 5. Publish fixed release 0.2.1-b3 -> clears old circuit breaker, rolls out to host-a then host-b
      const pkgV3 = utf8ToBytes('host-tarball-v3');
      await fetch(`${base}/api/hub/publish/host/pi-go-host-0.2.1-b3.tar.gz`, {
        method: 'PUT',
        headers: { ...authHeaders, 'x-sha256': sha256Hex(pkgV3) },
        body: pkgV3
      });
      const manifestV3 = createRelayManifest({
        schemaVersion: 1,
        target: 'host',
        version: '0.2.1',
        buildId: 'b3',
        publishedAt: '2026-12-23T12:15:00.000Z',
        artifact: {
          url: '/updates/host/pi-go-host-0.2.1-b3.tar.gz',
          sha256: sha256Hex(pkgV3),
          size: pkgV3.byteLength
        }
      });
      const pubV3 = await fetch(`${base}/api/hub/publish/host/manifest.json`, {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(manifestV3)
      });
      expect(pubV3.status).toBe(200);
      const pubV3Body = (await pubV3.json()) as { previousBackedUp: boolean };
      expect(pubV3Body.previousBackedUp).toBe(true);

      await new Promise((r) => setTimeout(r, 80));
      expect(msgsA.filter((m) => m.type === 'hub_command')).toHaveLength(2);
      expect(msgsB.filter((m) => m.type === 'hub_command')).toHaveLength(0);

      // host-a succeeds on 0.2.1-b3 -> rolling scheduler advances to host-b
      wsA.send(JSON.stringify({
        type: 'host_telemetry',
        telemetry: {
          hostVersion: '0.2.1',
          hostBuildId: 'b3',
          managedBySupervisor: true,
          trustMode: 'relay',
          updateState: 'idle',
          autoUpdate: true,
          activeWorkerCount: 0
        }
      }));
      await new Promise((r) => setTimeout(r, 80));
      expect(msgsB.filter((m) => m.type === 'hub_command')).toHaveLength(1);

      // 6. Rollback manifest restores 0.2.0-b2 from manifest.prev.json
      const rbRes = await fetch(`${base}/api/hub/publish/host/rollback`, { method: 'POST', headers: authHeaders });
      expect(rbRes.status).toBe(200);
      const rbBody = (await rbRes.json()) as { version: string; buildId: string };
      expect(rbBody.version).toBe('0.2.0');
      expect(rbBody.buildId).toBe('b2');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
