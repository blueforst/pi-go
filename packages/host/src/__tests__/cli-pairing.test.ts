import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { generateIdentityKeyPair, generateShortCode } from '@pi-go/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { pairWithRunningHost, pairingTtl } from '../cli-pairing.js';

const identity = generateIdentityKeyPair();
const cleanup: Array<() => void> = [];

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return address.port;
}

afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

describe('pairing with an existing Host', () => {
  it('honors the Relay lifetime range without accepting missing, partial or infinite values', () => {
    expect(pairingTtl(undefined)).toBeUndefined();
    expect(pairingTtl('15')).toBe(15);
    expect(pairingTtl('300')).toBe(300);
    for (const value of ['', '0', '14', '15.5', '301', '120s', 'Infinity']) expect(() => pairingTtl(value)).toThrow();
  });

  it('only falls back to startup on a refused connection', async () => {
    const port = await listen(() => {});
    await expect(pairWithRunningHost(port, identity, 60, 100)).rejects.toThrow(/端口/);
    cleanup.pop()!();
    await expect(pairWithRunningHost(port, identity)).resolves.toBeUndefined();
  });

  it('does not follow redirects, ask a different Host to pair or mask a degraded registry', async () => {
    const seen: string[] = [];
    let status = 200;
    const port = await listen((req, res) => {
      seen.push(req.url!);
      res.writeHead(status, { location: '/other' });
      res.end(JSON.stringify({ ok: true, hostId: 'unrelated' }));
    });
    await expect(pairWithRunningHost(port, identity)).rejects.toThrow(/HOST_ID_MISMATCH/);
    status = 503;
    await expect(pairWithRunningHost(port, identity)).rejects.toThrow(/registry unavailable/);
    status = 302;
    await expect(pairWithRunningHost(port, identity)).rejects.toThrow();
    expect(seen).toEqual(['/healthz', '/healthz', '/healthz']);
  });

  it('rejects expired and mismatched responses even after the right health check', async () => {
    const code = generateShortCode();
    const payload = { v: 1, relayUrl: 'http://127.0.0.1', hostId: identity.id, hostSignPub: identity.publicKey, code };
    const link = (data: typeof payload) => 'http://127.0.0.1/#pair=' + Buffer.from(JSON.stringify(data)).toString('base64url');
    let win = { code, expiresAt: Date.now() - 1, pairLink: link(payload) };
    const port = await listen((req, res) => {
      res.end(JSON.stringify(req.url === '/healthz' ? { ok: true, hostId: identity.id } : win));
    });
    await expect(pairWithRunningHost(port, identity)).rejects.toThrow(/配对链接/);
    win = { code, expiresAt: Date.now() + 15_000, pairLink: link({ ...payload, hostSignPub: 'other' }) };
    await expect(pairWithRunningHost(port, identity)).rejects.toThrow(/配对链接/);
    win.pairLink = link({ ...payload, code: 'wrong' });
    await expect(pairWithRunningHost(port, identity)).rejects.toThrow(/配对链接/);
    win.pairLink = link(payload);
    await expect(pairWithRunningHost(port, identity)).resolves.toEqual(win);
  });
});
