import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_CHUNK_PLAINTEXT_BYTES } from '../framing.js';
import { monitorSocket, sendSocketFrame } from '../node.js';

function monitoredSocket() {
  vi.useFakeTimers();
  const order: string[] = [];
  const terminate = vi.fn();
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, bufferedAmount: 0, terminate,
    ping: (tag?: string) => order.push(tag || 'periodic'),
    send: () => order.push('frame')
  }) as unknown as WebSocket;
  monitorSocket(ws);
  return { ws, order, terminate };
}

afterEach(() => { vi.useRealTimers(); });

it('interleaves progress pings so an active download can outlast a heartbeat queued behind it', () => {
  const { ws, order, terminate } = monitoredSocket();
  const chunk = new Uint8Array(MAX_CHUNK_PLAINTEXT_BYTES);
  sendSocketFrame(ws, 'small');
  for (let i = 0; i < 3; i++) sendSocketFrame(ws, chunk);
  expect(order).toEqual(['frame', 'frame', 'data', 'frame', 'data', 'frame', 'data']);

  // TCP accepted the entire response before the first periodic ping.
  // Only the earlier progress pongs can reach us during the download.
  for (let i = 0; i < 3; i++) {
    vi.advanceTimersByTime(14_000);
    ws.emit('pong', Buffer.from('data'));
  }
  vi.advanceTimersByTime(3000);
  expect(terminate).not.toHaveBeenCalled();
  expect(order.slice(-3)).toEqual(['periodic', 'periodic', 'periodic']);

  // Writing more frames with no further responses must still time out.
  sendSocketFrame(ws, chunk);
  vi.advanceTimersByTime(15_000);
  expect(terminate).toHaveBeenCalledOnce();
  ws.emit('close');
  expect(vi.getTimerCount()).toBe(0);
});

it('allows a delayed pong during an inbound transfer but requires fresh progress each interval', () => {
  const { ws, terminate } = monitoredSocket();
  vi.advanceTimersByTime(15_000);
  for (let i = 0; i < 6; i++) {
    ws.emit('ping', Buffer.from('data'));
    vi.advanceTimersByTime(15_000);
  }
  expect(terminate).not.toHaveBeenCalled();
  ws.emit('pong', Buffer.alloc(0));
  vi.advanceTimersByTime(15_000);
  expect(terminate).not.toHaveBeenCalled();
  ws.emit('ping', Buffer.alloc(0));
  vi.advanceTimersByTime(15_000);
  expect(terminate).toHaveBeenCalledOnce();
  ws.emit('close');
});

it('still retires a one-way stream that never returns any pong', () => {
  const { ws, terminate } = monitoredSocket();
  vi.advanceTimersByTime(15_000);
  for (let i = 0; i < 8; i++) {
    expect(terminate).not.toHaveBeenCalled();
    ws.emit('ping', Buffer.from('data'));
    vi.advanceTimersByTime(15_000);
  }
  expect(terminate).toHaveBeenCalledOnce();
  ws.emit('close');
});
