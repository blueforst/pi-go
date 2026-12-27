import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { completeClientHandshake, createClientHello, generateIdentityKeyPair, parsePairingLink } from '@pi-go/protocol';
import { PiGoHostDaemon } from '../daemon.js';
import { HostStore } from '../store.js';

describe('Host connection lifecycle', () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
    vi.restoreAllMocks();
  });

  async function start(options: { heartbeatMs?: number; requireSasConfirm?: boolean } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-connections-'));
    cleanup.push(() => fs.rmSync(root, { force: true, recursive: true }));
    const store = new HostStore(root);
    store.loadOrCreateConfig({ listenHost: '127.0.0.1', listenPort: 0 });
    const host = new PiGoHostDaemon({ store, forceMockPi: true, ...options });
    const { listenPort } = await host.start();
    cleanup.push(() => host.stop());
    const open = async (autoPong = true) => {
      const ws = new WebSocket(`ws://127.0.0.1:${listenPort}/ws/direct`, { autoPong });
      cleanup.push(() => ws.terminate());
      await once(ws, 'open');
      return ws;
    };
    return { host, open, listenPort };
  }

  it('checks the target and body before issuing local CLI links', async () => {
    const { host, listenPort } = await start();
    const url = 'http://127.0.0.1:' + listenPort + '/__local/pair/start';
    const post = (body: string, headers?: Record<string, string>) => fetch(url, { method: 'POST', body, headers });
    const opened = vi.spyOn(host, 'startPairWindow');
    expect((await post('{}', { Origin: 'http://localhost' })).status).toBe(403);
    expect((await post(JSON.stringify({ hostId: 'other' }))).status).toBe(409);
    for (const body of ['{', '[]', ' '.repeat(16385) + '{}', '{"ttlSec":1}', '{"ttlSec":301}', '{"ttlSec":"75"}']) {
      expect((await post(body)).status).toBe(400);
    }
    const response = await post(JSON.stringify({ hostId: host.config.identity.id, ttlSec: 75 }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = await response.json() as { expiresAt: number; pairLink: string };
    expect(Object.keys(result).sort()).toEqual(['expiresAt', 'pairLink']);
    const { expiresAt, pairLink } = result;
    expect(parsePairingLink(pairLink)).toMatchObject({
      hostId: host.config.identity.id,
      relayUrl: 'ws://127.0.0.1:' + listenPort + '/ws/direct'
    });
    expect(expiresAt - Date.now()).toBeGreaterThan(70_000);
    expect(opened).toHaveReturnedTimes(1);
  });

  it('applies an external revocation to every matching direct connection and keeps other devices online', async () => {
    const { host, open } = await start();
    const store = new HostStore(host.store.configDir);
    const first = generateIdentityKeyPair();
    const second = generateIdentityKeyPair();
    for (const identity of [first, second]) {
      store.addOrUpdateDevice({ id: identity.id, publicKey: identity.publicKey, name: 'test', platform: 'web' });
    }
    async function connect(identity: typeof first) {
      const { hello } = createClientHello({
        connId: generateIdentityKeyPair().id, hostId: host.config.identity.id, identity
      });
      const ws = await open();
      ws.send(JSON.stringify(hello));
      await once(ws, 'message');
      return ws;
    }
    const [tabA, tabB, other] = await Promise.all([connect(first), connect(first), connect(second)]);
    const registry = fs.readFileSync(store.devicesPath);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.writeFileSync(store.devicesPath, '{broken');
    await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('[pi-go] Cannot reload device registry', expect.any(String)),
      { timeout: 3000 });
    expect(host['peers'].size).toBe(3);
    fs.writeFileSync(store.devicesPath, registry);
    const codes: number[] = [];
    for (const ws of [tabA, tabB]) ws.once('close', code => codes.push(code));
    expect(store.revokeDevice(first.id)).toBe(true);
    await vi.waitFor(() => expect(codes).toEqual([4003, 4003]), { timeout: 3000 });
    expect(other.readyState).toBe(WebSocket.OPEN);
    expect(host['peers'].size).toBe(1);
  });

  it('reaps a stale direct connection without dropping an active client', async () => {
    const { host, open } = await start({ heartbeatMs: 250 });
    const connect = async (autoPong: boolean) => {
      const identity = generateIdentityKeyPair();
      const { hello } = createClientHello({
        connId: identity.id, hostId: host.config.identity.id, identity
      });
      host.store.addOrUpdateDevice({ id: identity.id, publicKey: identity.publicKey, name: 'desktop', platform: 'web' });
      const ws = await open(autoPong);
      ws.send(JSON.stringify(hello));
      await once(ws, 'message');
      return ws;
    };
    const active = await connect(true);
    const stalled = await connect(false);
    const ping = vi.fn();
    stalled.on('ping', ping);
    await vi.waitFor(() => expect(stalled.readyState).toBe(WebSocket.CLOSED), { timeout: 2000 });
    expect(ping).toHaveBeenCalled();
    expect(active.readyState).toBe(WebSocket.OPEN);
    expect(host['peers'].size).toBe(1);
  });

  async function directChannel() {
    const { host, open } = await start();
    const identity = generateIdentityKeyPair();
    const connId = 'large-reply';
    const { hello, ephemeral } = createClientHello({ connId, hostId: host.config.identity.id, identity });
    host.store.addOrUpdateDevice({ id: identity.id, publicKey: identity.publicKey, name: 'desktop', platform: 'web' });
    const client = await open();
    client.send(JSON.stringify(hello));
    const [raw] = await once(client, 'message');
    const channel = completeClientHandshake({ hello, clientEphemeral: ephemeral, ack: JSON.parse(raw.toString()) });
    const peer = host['peers'].get(connId)!;
    return { host, peer, channel, client, connId };
  }

  it('paces a large response across writes and preserves the order of subsequent messages', async () => {
    const { host, peer, channel, client } = await directChannel();
    const send = vi.spyOn(peer.directWs!, 'send');
    const received: unknown[] = [];
    client.on('message', (data, binary) => {
      if (!binary) return;
      const msg = channel.decryptJson(data as Buffer);
      if (msg) received.push(msg);
    });
    const first = { type: 'rpc_response', id: 'first', ok: true, data: '文件内容'.repeat(170_000) } as const;
    const second = { type: 'rpc_response', id: 'next', ok: true, data: 'ok' } as const;
    host['sendToPeer'](peer, first);
    host['sendToPeer'](peer, second);
    const initial = send.mock.calls.length;
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 4000 });
    expect(received).toEqual([first, second]);
    expect(initial).toBeGreaterThan(0);
    expect(initial).toBeLessThan(send.mock.calls.length);
    expect(client.readyState).toBe(WebSocket.OPEN);
  });

  it('stops queuing a multi-frame response when a direct client falls behind mid-message', async () => {
    const { host, peer, connId } = await directChannel();
    const socket = peer.directWs!;
    const send = vi.spyOn(socket, 'send');
    vi.spyOn(socket, 'bufferedAmount', 'get').mockImplementation(() => send.mock.calls.length ? 32 * 1024 * 1024 : 0);
    host['sendToPeer'](peer, { type: 'rpc_response', id: 'large', ok: true, data: 'x'.repeat(540_000) });
    expect(send).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(host['peers'].has(connId)).toBe(false));
  });

  it('drops the remaining frames and unread pages when a recipient is replaced mid-transfer', async () => {
    const { host, peer, connId } = await directChannel();
    const writer = host['writerFor'](peer)!;
    const send = vi.spyOn(peer.directWs!, 'send');
    const nextRead = vi.fn(async () => {});
    const first = writer.readPage(peer.channel, async () => {
      host['sendToPeer'](peer, { type: 'rpc_response', id: 'first', ok: true, data: 'x'.repeat(2_000_000) });
      host['sendToPeer'](peer, { type: 'rpc_response', id: 'small', ok: true, data: 'ok' });
    });
    const second = writer.readPage(peer.channel, nextRead);
    await first;
    const initial = send.mock.calls.length;
    expect(initial).toBeGreaterThan(0);
    host['peers'].delete(connId);
    await second;
    expect(send).toHaveBeenCalledTimes(initial);
    expect(nextRead).not.toHaveBeenCalled();
  });

  it('keeps the page queue usable when a read fails', async () => {
    const { host, peer } = await directChannel();
    const writer = host['writerFor'](peer)!;
    const nextRead = vi.fn(async () => {});
    const failed = writer.readPage(peer.channel, async () => { throw new Error('missing history'); });
    const next = writer.readPage(peer.channel, nextRead);
    await expect(failed).rejects.toThrow('missing history');
    await next;
    expect(nextRead).toHaveBeenCalledTimes(1);
  });

  it.each(['timer', 'wake'] as const)('expires a pending approval even if the client remains online (%s)', async mode => {
    const { host, open } = await start({ requireSasConfirm: true });
    const pending = await open();
    const identity = generateIdentityKeyPair();
    const { hello } = createClientHello({
      connId: 'manual', hostId: 'pending-pair', identity,
      pairCodeHash: parsePairingLink(host.startPairWindow().pairLink)!.credentialHash
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      pending.send(JSON.stringify(hello));
      await once(pending, 'message');
      const { pendingId } = host.listPendingPairs()[0]!;
      const rejected = once(pending, 'message');
      if (mode === 'timer') {
        await vi.advanceTimersByTimeAsync(120_000);
        expect(host.listPendingPairs()).toEqual([]);
      } else {
        // A laptop can resume with a wall clock ahead of queued timers.
        vi.setSystemTime(Date.now() + 121_000);
      }
      expect(host.decidePair(pendingId, true)).toBe(false);
      expect(host.store.isDeviceTrusted(identity.publicKey)).toBe(false);
      expect(host.listPendingPairs()).toEqual([]);
      expect(JSON.parse(String((await rejected)[0]))).toMatchObject({ type: 'pair_rejected', reason: expect.stringContaining('超时') });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reserves a one-time code for only one manual approval', async () => {
    const { host, open } = await start({ requireSasConfirm: true });
    const pairCodeHash = parsePairingLink(host.startPairWindow().pairLink)!.credentialHash;
    const send = (ws: WebSocket, connId: string) => {
      const { hello } = createClientHello({ connId, hostId: 'pending-pair', identity: generateIdentityKeyPair(), pairCodeHash });
      ws.send(JSON.stringify(hello));
    };
    const first = await open();
    send(first, 'first');
    await once(first, 'message');
    const pending = host.listPendingPairs()[0]!;
    const second = await open();
    send(second, 'second');
    const outcome = await Promise.race([once(second, 'message').then(() => 0), once(second, 'close').then(([code]) => code)]);
    expect(outcome).toBe(4003);
    expect(host.listPendingPairs()).toHaveLength(1);
    expect(host.decidePair(pending.pendingId, false)).toBe(true);
    expect(host.decidePair(pending.pendingId, true)).toBe(false);
    expect(host.listPendingPairs()).toEqual([]);
  });

  it('keeps an approved connection alive past the confirmation deadline and preserves a newer link', async () => {
    const { host, open } = await start({ requireSasConfirm: true });
    const first = await open();
    const second = await open();
    const send = (ws: WebSocket, connId: string, link: string) => {
      const { hello } = createClientHello({
        connId, hostId: 'pending-pair', identity: generateIdentityKeyPair(), pairCodeHash: parsePairingLink(link)!.credentialHash
      });
      ws.send(JSON.stringify(hello));
      return once(ws, 'message');
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      await send(first, 'first', host.startPairWindow().pairLink);
      const next = host.startPairWindow().pairLink;
      const request = host.listPendingPairs()[0]!;
      const approved = once(first, 'message');
      expect(host.decidePair(request.pendingId, true)).toBe(true);
      expect(JSON.parse(String((await approved)[0]))).toMatchObject({ type: 'pair_approved' });
      expect(host.store.isDeviceTrusted(request.clientSignPub)).toBe(true);
      await send(second, 'second', next);
      expect(host.listPendingPairs().map(r => r.connId)).toEqual(['second']);
      await vi.advanceTimersByTimeAsync(121_000);
      expect(host.listPendingPairs()).toEqual([]);
      expect(first.readyState).toBe(WebSocket.OPEN);
      expect(host['peers'].size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops with sockets before hello and during manual confirmation, then reuses the port', async () => {
    const { host, open, listenPort } = await start({ requireSasConfirm: true });
    const idle = await open();
    const pending = await open();
    const { hello } = createClientHello({
      connId: 'pending', hostId: 'pending-pair', identity: generateIdentityKeyPair(),
      pairCodeHash: parsePairingLink(host.startPairWindow().pairLink)!.credentialHash
    });
    pending.send(JSON.stringify(hello));
    await once(pending, 'message');
    expect(host.listPendingPairs()).toHaveLength(1);

    const stop = host.stop();
    await vi.waitFor(() => expect([idle.readyState, pending.readyState]).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]), { timeout: 1200 });
    await stop;
    expect(host.listPendingPairs()).toEqual([]);
    host.config.listenPort = listenPort;
    expect((await host.start()).listenPort).toBe(listenPort);
    expect((await fetch(`http://127.0.0.1:${listenPort}/healthz`)).ok).toBe(true);
  });
});
