import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utf8ToBytes, verifyB64 } from '@pi-go/protocol';
import { testRelayConnection } from '../lib/testRelayConnection';

class TestSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  send = vi.fn<(text: string) => void>();

  constructor(readonly url: string) {
    sockets.push(this);
  }

  receive(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

const sockets: TestSocket[] = [];
const address = '  https://relay.example/pi-go/  ';
const challenge = { type: 'presence_challenge', nonce: 'test-challenge' };
const snapshot = { type: 'presence_snapshot', onlineHostIds: [] };

beforeEach(() => {
  sockets.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('WebSocket', TestSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Relay connection test', () => {
  it('verifies the client route with fresh identities and never pairs or requests Host discovery', async () => {
    const keys = new Set<string>();
    for (const raw of [address, 'wss://relay.example/pi-go/ws/host']) {
      const result = testRelayConnection(raw, new AbortController().signal);
      const socket = sockets.at(-1)!;
      expect(socket.url).toBe('wss://relay.example/pi-go/ws/client');
      socket.onopen!();
      const init = JSON.parse(socket.send.mock.calls[0]![0]);
      expect(init).toEqual({ type: 'client_presence_init', clientPubKey: expect.any(String), hostIds: [], discover: false });
      keys.add(init.clientPubKey);
      socket.receive({ type: 'update_available' });
      socket.receive(challenge);
      const auth = JSON.parse(socket.send.mock.calls[1]![0]);
      expect(auth).toEqual({ type: 'client_presence_auth', signature: expect.any(String) });
      const payload = utf8ToBytes(`pigo-presence-v1|${challenge.nonce}|${init.clientPubKey}`);
      expect(verifyB64(auth.signature, payload, init.clientPubKey)).toBe(true);
      expect(socket.close).not.toHaveBeenCalled();
      vi.advanceTimersByTime(64);
      socket.receive(snapshot);
      await expect(result).resolves.toBe(64);
      expect(socket.send).toHaveBeenCalledTimes(2);
      expect(socket.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(keys.size).toBe(2);
  });

  it('never opens an invalid or direct Host address', async () => {
    for (const raw of ['', 'bad', 'https://user:secret@relay.example', 'ws://127.0.0.1:7788/ws/direct']) {
      await expect(testRelayConnection(raw, new AbortController().signal)).rejects.toThrow('有效的 Relay 地址');
    }
    expect(sockets).toHaveLength(0);
  });

  it('rejects unrelated services, malformed replies and a snapshot without a challenge', async () => {
    for (const data of ['invalid', 'null', new ArrayBuffer(3), JSON.stringify(snapshot), '{"type":"presence_challenge"}']) {
      const result = testRelayConnection(address, new AbortController().signal);
      const socket = sockets.at(-1)!;
      socket.onopen!();
      socket.onmessage!({ data });
      await expect(result).rejects.toThrow('有效的 Pi-Go Relay 响应');
      expect(socket.close).toHaveBeenCalledOnce();
    }
  });

  it('surfaces a refusal without echoing arbitrary server text', async () => {
    const result = testRelayConnection(address, new AbortController().signal);
    const socket = sockets[0]!;
    socket.onopen!();
    socket.receive(challenge);
    socket.receive({ type: 'relay_error', message: 'untrusted' });
    await expect(result).rejects.toThrow(/^Relay 拒绝了连接测试，请检查服务配置$/);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it('aborts a pending socket immediately and ignores late replies', async () => {
    const controller = new AbortController();
    const result = testRelayConnection(address, controller.signal);
    const socket = sockets[0]!;
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    socket.receive(challenge);
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await expect(testRelayConnection(address, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(sockets).toHaveLength(1);
  });

  it('times out even if the WebSocket opened but the protocol stalled', async () => {
    const result = testRelayConnection(address, new AbortController().signal);
    const socket = sockets[0]!;
    socket.onopen!();
    vi.advanceTimersByTime(8_000);
    await expect(result).rejects.toThrow('连接超时');
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['onerror', 'onclose'] as const)('cleans up on %s without retrying', async event => {
    const result = testRelayConnection(address, new AbortController().signal);
    const socket = sockets[0]!;
    socket[event]!();
    await expect(result).rejects.toThrow('无法连接 Relay');
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
