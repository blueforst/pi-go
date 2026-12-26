import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createClientHello, generateIdentityKeyPair, hashShortCode } from '@pi-go/protocol';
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

  it('stops with sockets before hello and during manual confirmation, then reuses the port', async () => {
    const { host, open, listenPort } = await start({ requireSasConfirm: true });
    const idle = await open();
    const pending = await open();
    const { hello } = createClientHello({
      connId: 'pending', hostId: 'pending-pair', identity: generateIdentityKeyPair(),
      pairCodeHash: hashShortCode(host.startPairWindow().code)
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
