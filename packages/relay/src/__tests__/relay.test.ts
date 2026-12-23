import { afterEach, describe, expect, it } from 'vitest';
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
    const sChalP = nextJson<RelayServerToClientMessage>(strangerWs);
    strangerWs.send(JSON.stringify({ type: 'client_presence_init', clientPubKey: strangerClient.publicKey, hostIds: [hostId.id] }));
    const sChal = await sChalP;
    expect(sChal.type).toBe('presence_challenge');
    const sSnapP = nextJson<RelayServerToClientMessage>(strangerWs);
    if (sChal.type === 'presence_challenge') {
      const sig = signB64(utf8ToBytes(`pigo-presence-v1|${sChal.nonce}|${strangerClient.publicKey}`), strangerClient.privateKey);
      strangerWs.send(JSON.stringify({ type: 'client_presence_auth', signature: sig }));
    }
    expect(await sSnapP).toEqual({ type: 'presence_snapshot', onlineHostIds: [] });

    // 3. Trusted returning device authenticates -> sees host online immediately
    const clientWs = await openWs(`ws://127.0.0.1:${port}/ws/client`);
    openSockets.push(clientWs);
    const cChalP = nextJson<RelayServerToClientMessage>(clientWs);
    clientWs.send(JSON.stringify({ type: 'client_presence_init', clientPubKey: trustedClient.publicKey, hostIds: [hostId.id] }));
    const cChal = await cChalP;
    const cSnapP = nextJson<RelayServerToClientMessage>(clientWs);
    if (cChal.type === 'presence_challenge') {
      const sig = signB64(utf8ToBytes(`pigo-presence-v1|${cChal.nonce}|${trustedClient.publicKey}`), trustedClient.privateKey);
      clientWs.send(JSON.stringify({ type: 'client_presence_auth', signature: sig }));
    }
    expect(await cSnapP).toEqual({ type: 'presence_snapshot', onlineHostIds: [hostId.id] });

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
});
