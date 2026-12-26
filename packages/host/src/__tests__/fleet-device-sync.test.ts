import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  completeClientHandshake,
  createClientHello,
  generateIdentityKeyPair,
  hashShortCode,
  signB64,
  unwrapRelayBinary,
  utf8ToBytes,
  wrapRelayBinary,
  type HostRpcMessage,
  type IdentityKeyPair,
  type RelayServerToClientMessage
} from '@pi-go/protocol';
import { PiGoRelayServer } from '@pi-go/relay';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function createJsonReader<T>(ws: WebSocket): {
  next: (timeoutMs?: number) => Promise<T>;
  nextWhere: (pred: (msg: T) => boolean, timeoutMs?: number) => Promise<T>;
  drain: () => T[];
} {
  const queue: T[] = [];
  const waiters: Array<(msg: T) => void> = [];
  ws.on('message', (raw: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString('utf8')) as T;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  const next = (timeoutMs = 4000): Promise<T> => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for JSON message`));
      }, timeoutMs);
      const onMsg = (msg: T) => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  };
  const nextWhere = async (pred: (msg: T) => boolean, timeoutMs = 4000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const rem = deadline - Date.now();
      if (rem <= 0) throw new Error(`Timed out after ${timeoutMs}ms waiting for matching JSON message`);
      const msg = await next(rem);
      if (pred(msg)) return msg;
    }
  };
  return { next, nextWhere, drain: () => queue.splice(0) };
}

function nextRpcResponse(
  ws: WebSocket, channel: ReturnType<typeof completeClientHandshake>, id: string, timeoutMs = 4000
): Promise<HostRpcMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for RPC ' + id));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return;
      // A devices_updated push may arrive between the handshake and the
      // reply. Process each frame in order and match the requested RPC.
      try {
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
        const msg = channel.decryptJson<HostRpcMessage>(unwrapRelayBinary(bytes).e2eeFrame);
        if (msg?.type !== 'rpc_response' || msg.id !== id) return;
        cleanup();
        resolve(msg);
      } catch (err) {
        cleanup();
        reject(err);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

async function authClientWithDiscover(
  relayPort: number,
  identity: IdentityKeyPair,
  hostIds: string[] = []
): Promise<{
  ws: WebSocket;
  reader: ReturnType<typeof createJsonReader<RelayServerToClientMessage>>;
  snapshot: Extract<RelayServerToClientMessage, { type: 'presence_snapshot' }>;
}> {
  const ws = await openWs(`ws://127.0.0.1:${relayPort}/ws/client`);
  const reader = createJsonReader<RelayServerToClientMessage>(ws);
  ws.send(
    JSON.stringify({
      type: 'client_presence_init',
      clientPubKey: identity.publicKey,
      hostIds,
      discover: true
    })
  );
  const chal = await reader.nextWhere((m) => m.type === 'presence_challenge');
  if (chal.type !== 'presence_challenge') throw new Error('Expected presence_challenge');
  const signature = signB64(utf8ToBytes(`pigo-presence-v1|${chal.nonce}|${identity.publicKey}`), identity.privateKey);
  ws.send(JSON.stringify({ type: 'client_presence_auth', signature }));
  const snap = await reader.nextWhere((m) => m.type === 'presence_snapshot');
  if (snap.type !== 'presence_snapshot') throw new Error('Expected presence_snapshot');
  return { ws, reader, snapshot: snap };
}

describe('Fleet trusted-device sync & authenticated Relay host auto-discovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function spawnHost(
    relayPort: number,
    hostName: string,
    opts?: { heartbeatMs?: number; fleetDeviceSync?: boolean; preSeedDevice?: { id: string; name: string; platform: string; publicKey: string; addedAt: string } }
  ) {
    const cfgDir = makeTempDir(`pigo-fleet-host-${hostName}-`);
    const agentDir = makeTempDir(`pigo-fleet-agent-${hostName}-`);
    const sessDir = path.join(agentDir, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    const cfg = store.loadOrCreateConfig({
      hostName,
      relayUrl: `http://127.0.0.1:${relayPort}`,
      relaySecret: 'fleet-test-secret',
      listenHost: '127.0.0.1',
      listenPort: 0,
      ...(opts?.fleetDeviceSync !== undefined ? { fleetDeviceSync: opts.fleetDeviceSync } : {})
    });
    if (opts?.preSeedDevice) {
      fs.writeFileSync(path.join(cfgDir, 'devices.json'), JSON.stringify([opts.preSeedDevice], null, 2), { mode: 0o600 });
    }

    const daemon = new PiGoHostDaemon({
      store,
      heartbeatMs: opts?.heartbeatMs,
      piConfig: new PiConfigManager(agentDir),
      indexer: new ReadOnlySessionIndexer(sessDir),
      forceMockPi: true
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);
    return {
      daemon,
      store,
      dispatch,
      info: { hostId: cfg.identity.id, hostName: cfg.hostName, hostSignPub: cfg.identity.publicKey }
    };
  }

  it('keeps a direct revocation through a Relay outage and Host restart before propagating it', async () => {
    const dataDir = makeTempDir('pigo-offline-revoke-');
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const opts = { host: '127.0.0.1', relaySecret: 'fleet-test-secret', dataDir };
    const first = new PiGoRelayServer({ ...opts, port: 0 });
    const { port } = await first.start();
    cleanups.push(() => first.stop());
    const device = {
      id: 'phone', name: 'Phone', platform: 'web', publicKey: generateIdentityKeyPair().publicKey,
      addedAt: new Date(Date.now() - 60_000).toISOString()
    };
    const direct = await spawnHost(port, 'Offline', { preSeedDevice: device });
    const sibling = await spawnHost(port, 'Sibling');
    await waitFor(() => sibling.store.isDeviceTrusted(device.publicKey));
    await first.stop();
    await waitFor(() => !direct.daemon['relayRegistered']);
    const result = await direct.dispatch({ id: 'd', method: 'devices.revoke', params: { deviceId: device.id } });
    expect(result).toMatchObject({ revoked: true, relayConnected: false });
    expect(direct.store.isDeviceTrusted(device.publicKey)).toBe(false);
    await direct.daemon.stop();

    const next = new PiGoRelayServer({ ...opts, port });
    await next.start();
    cleanups.push(() => next.stop());
    const reopened = new PiGoHostDaemon({
      store: new HostStore(direct.store.configDir), piConfig: direct.daemon.piConfig, forceMockPi: true
    });
    await reopened.start();
    cleanups.push(() => reopened.stop());
    await waitFor(() => next.getHubSnapshot().hosts.length === 2);
    expect(reopened.store.isDeviceTrusted(device.publicKey)).toBe(false);
    await waitFor(() => !sibling.store.isDeviceTrusted(device.publicKey));
    expect(next.hub.getFleetTrustedDevices().revoked.map(d => d.publicKey)).toContain(device.publicKey);
    await waitFor(() => reopened.store.pendingRevocations(`http://127.0.0.1:${port}`).length === 0);
  }, 15_000);

  it('retries a CLI removal after a transient Relay write failure without resending successful changes', async () => {
    const relay = new PiGoRelayServer({ host: '127.0.0.1', port: 0, relaySecret: 'fleet-test-secret' });
    const { port } = await relay.start();
    cleanups.push(() => relay.stop());
    const device = {
      id: 'phone', name: 'Phone', platform: 'web', publicKey: generateIdentityKeyPair().publicKey,
      addedAt: new Date(Date.now() - 1000).toISOString()
    };
    const host = await spawnHost(port, 'Retrier', { heartbeatMs: 150, preSeedDevice: device });
    await waitFor(() => relay.hub.getFleetTrustedDevices().devices.length === 1);
    const revoke = vi.spyOn(relay.hub, 'revokeFleetTrustedDevice').mockImplementationOnce(() => {
      throw new Error('disk busy');
    });
    const url = `http://127.0.0.1:${port}`;
    new HostStore(host.store.configDir).revokeDevice(device.id, url);
    await waitFor(() => host.store.pendingRevocations(url).length === 0);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(relay.hub.getFleetTrustedDevices().devices).toEqual([]);
    expect(relay.hub.getFleetTrustedDevices().revoked.map(d => d.publicKey)).toEqual([device.publicKey]);
  });

  it('syncs paired device across same-Relay hosts, auto-discovers hosts (zero stranger leak), connects E2EE to sibling host, and enforces revocation tombstones', async () => {
    const relayDataDir = makeTempDir('pigo-relay-fleet-');
    cleanups.push(() => fs.rmSync(relayDataDir, { recursive: true, force: true }));
    const relay = new PiGoRelayServer({
      host: '127.0.0.1',
      port: 0,
      relaySecret: 'fleet-test-secret',
      dataDir: relayDataDir
    });
    const { port: relayPort } = await relay.start();
    cleanups.push(() => relay.stop());

    // Start Host A (sync on), Host B (sync on), and Host E (opt-out: fleetDeviceSync=false)
    const hostA = await spawnHost(relayPort, 'Host-A');
    const hostB = await spawnHost(relayPort, 'Host-B');
    const hostE = await spawnHost(relayPort, 'Host-E-Isolated', { fleetDeviceSync: false });
    await waitFor(() => relay.getHubSnapshot().hosts.length === 3);

    const clientId = generateIdentityKeyPair();
    const strangerId = generateIdentityKeyPair();

    // 1. Pair client with Host A via 8-char short code
    const pairWin = hostA.daemon.startPairWindow(120);
    const pairWs = await openWs(`ws://127.0.0.1:${relayPort}/ws/client`);
    cleanups.push(() => pairWs.close());
    const pairReader = createJsonReader<RelayServerToClientMessage>(pairWs);

    const pairConnId = 'pair-a-1';
    const { hello: pairHello, ephemeral: pairEph } = createClientHello({
      connId: pairConnId,
      hostId: hostA.info.hostId,
      identity: clientId,
      pairCodeHash: hashShortCode(pairWin.code),
      deviceName: 'Phone Web',
      platform: 'web'
    });
    pairWs.send(
      JSON.stringify({
        type: 'client_pair_lookup',
        connId: pairConnId,
        codeHash: hashShortCode(pairWin.code),
        hello: pairHello
      })
    );
    const ackMsg = await pairReader.nextWhere((m) => m.type === 'relay_signal');
    if (ackMsg.type !== 'relay_signal' || ackMsg.payload.type !== 'e2ee_hello_ack') {
      throw new Error('Expected e2ee_hello_ack on pairing');
    }
    completeClientHandshake({ hello: pairHello, clientEphemeral: pairEph, ack: ackMsg.payload });

    // Wait for Host B to receive synced trusted device via Relay, while Host E stays isolated
    await waitFor(() => hostB.store.isDeviceTrusted(clientId.publicKey));
    expect(hostE.store.isDeviceTrusted(clientId.publicKey)).toBe(false);
    expect(fs.existsSync(path.join(relayDataDir, 'trusted-devices.json'))).toBe(true);

    // 2. Client connects with discover: true -> discovers BOTH Host A & Host B (NOT Host E!)
    const clientConn = await authClientWithDiscover(relayPort, clientId);
    cleanups.push(() => clientConn.ws.close());
    expect(new Set(clientConn.snapshot.onlineHostIds)).toEqual(new Set([hostA.info.hostId, hostB.info.hostId]));
    expect(clientConn.snapshot.hosts?.map((h) => h.hostId).sort()).toEqual([hostA.info.hostId, hostB.info.hostId].sort());
    const discoveredB = clientConn.snapshot.hosts?.find((h) => h.hostId === hostB.info.hostId);
    expect(discoveredB).toMatchObject({
      hostId: hostB.info.hostId,
      hostName: 'Host-B',
      hostSignPub: hostB.info.hostSignPub
    });

    // 3. Client completes full E2EE handshake + host.info RPC directly with Host B WITHOUT pairing with Host B
    const connB = 'conn-host-b-1';
    const { hello: helloB, ephemeral: ephB } = createClientHello({
      connId: connB,
      hostId: hostB.info.hostId,
      identity: clientId
    });
    clientConn.ws.send(JSON.stringify({ type: 'client_connect_host', connId: connB, hostId: hostB.info.hostId, hello: helloB }));
    const ackB = await clientConn.reader.nextWhere(
      (m) => m.type === 'relay_signal' && m.connId === connB && m.payload.type === 'e2ee_hello_ack'
    );
    if (ackB.type !== 'relay_signal' || ackB.payload.type !== 'e2ee_hello_ack') {
      throw new Error('Expected Host B e2ee_hello_ack');
    }
    const chB = completeClientHandshake({
      hello: helloB,
      clientEphemeral: ephB,
      ack: ackB.payload,
      expectedHostSignPub: discoveredB!.hostSignPub
    });
    const infoReply = nextRpcResponse(clientConn.ws, chB, 'rpc-b-info');
    for (const f of chB.encryptJson({ id: 'rpc-b-info', method: 'host.info' })) {
      clientConn.ws.send(wrapRelayBinary(connB, f), { binary: true });
    }
    expect(await infoReply).toMatchObject({
      type: 'rpc_response',
      id: 'rpc-b-info',
      ok: true,
      data: { hostId: hostB.info.hostId, hostName: 'Host-B' }
    });

    // 4. Stranger authenticates with discover: true (even probing known hostIds) -> strictly empty, zero leak!
    const strangerConn = await authClientWithDiscover(relayPort, strangerId, [hostA.info.hostId, hostB.info.hostId]);
    cleanups.push(() => strangerConn.ws.close());
    expect(strangerConn.snapshot.onlineHostIds).toEqual([]);
    expect(strangerConn.snapshot.hosts).toEqual([]);

    // 5. New Host C joins later -> already-connected Client receives live host_presence with DiscoveredRelayHost; Stranger receives NOTHING
    const hostCPresenceP = clientConn.reader.nextWhere(
      (m) => m.type === 'host_presence' && m.online === true && m.host?.hostName === 'Host-C'
    );
    const hostC = await spawnHost(relayPort, 'Host-C');
    const hostCPresence = await hostCPresenceP;
    if (hostCPresence.type !== 'host_presence') throw new Error('Expected host_presence');
    expect(hostCPresence.hostId).toBe(hostC.info.hostId);
    expect(hostCPresence.host).toMatchObject({
      hostId: hostC.info.hostId,
      hostName: 'Host-C',
      hostSignPub: hostC.info.hostSignPub
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(strangerConn.reader.drain()).toEqual([]);

    // 6. Revoking client on Host A propagates tombstone across fleet & kicks client's active E2EE route on Host B
    const peerDiscP = clientConn.reader.nextWhere(
      (m) => m.type === 'peer_disconnected' && m.connId === connB && m.reason === 'revoked'
    );
    const devA = hostA.store.listDevices().find((d) => d.publicKey === clientId.publicKey)!;
    const revokeRes = (await hostA.dispatch({ id: 'rev-1', method: 'devices.revoke', params: { deviceId: devA.id } })) as {
      revoked: boolean;
    };
    expect(revokeRes.revoked).toBe(true);
    await peerDiscP;
    await waitFor(() => !hostB.store.isDeviceTrusted(clientId.publicKey));
    await waitFor(() => !hostC.store.isDeviceTrusted(clientId.publicKey));

    // 7. Offline Host D (which had stale local trust for clientId BEFORE revocation) comes online later
    //    -> MUST apply Relay tombstone & revoke locally instead of resurrecting the revoked client!
    const staleAddedAt = new Date(Date.now() - 60_000).toISOString();
    const hostD = await spawnHost(relayPort, 'Host-D-Stale', {
      preSeedDevice: {
        id: 'stale-dev-id',
        name: 'Phone Web',
        platform: 'web',
        publicKey: clientId.publicKey,
        addedAt: staleAddedAt
      }
    });
    await waitFor(() => !hostD.store.isDeviceTrusted(clientId.publicKey));
    expect(hostA.store.isDeviceTrusted(clientId.publicKey)).toBe(false);
    expect(hostB.store.isDeviceTrusted(clientId.publicKey)).toBe(false);

    // 8. Re-enabling fleetDeviceSync on Host E via RPC adopts current fleet state without error
    const devListBefore = (await hostE.dispatch({ id: 'dl-1', method: 'devices.list' })) as {
      fleetDeviceSync: boolean;
      relayFleetSyncEnabled: boolean;
    };
    expect(devListBefore.fleetDeviceSync).toBe(false);
    expect(devListBefore.relayFleetSyncEnabled).toBe(true);

    const toggleRes = (await hostE.dispatch({
      id: 'fs-1',
      method: 'devices.setFleetSync',
      params: { enabled: true }
    })) as { fleetDeviceSync: boolean };
    expect(toggleRes.fleetDeviceSync).toBe(true);
    expect(hostE.store.readConfig()?.fleetDeviceSync).toBe(true);

    // 9. Relay Hub policy toggle PATCH /api/hub/policy { fleetDeviceSync: false } propagates to Hosts
    const patchRes = await fetch(`http://127.0.0.1:${relayPort}/api/hub/policy`, {
      method: 'PATCH',
      headers: {
        authorization: 'Bearer fleet-test-secret',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ fleetDeviceSync: false })
    });
    expect(patchRes.status).toBe(200);
    await waitFor(async () => {
      const r = (await hostA.dispatch({ id: 'dl-2', method: 'devices.list' })) as { relayFleetSyncEnabled: boolean };
      return r.relayFleetSyncEnabled === false;
    });
  }, 20_000);
});
