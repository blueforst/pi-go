import { setImmediate as yieldToHost } from 'node:timers/promises';
import type { WebSocket } from 'ws';
import {
  MAX_CHUNK_PLAINTEXT_BYTES, utf8ToBytes, wrapRelayBinary, type E2EEChannel, type HostRpcMessage
} from '@pi-go/protocol';
import { checkSocketCapacity, sendSocketFrame } from '@pi-go/protocol/node';

const FRAMES_PER_BATCH = 4;
const MAX_WAITING_MESSAGES = 4096;
const MAX_WAITING_PAGES = 128;

interface PendingMessage {
  channel: E2EEChannel;
  bytes: Uint8Array;
}

/** One writer per socket. Keep the common small-message path synchronous.
 * Only one large reply is in flight, including on a shared Relay connection.
 * A different device's small replies need not wait for that transfer. */
export class PeerWriter {
  private active?: E2EEChannel;
  private draining?: Promise<void>;
  private pages = Promise.resolve();
  private pageCount = 0;
  private readonly waiting: PendingMessage[] = [];
  private waitingBytes = 0;

  constructor(
    private readonly ws: WebSocket,
    private readonly link: 'client' | 'shared',
    private readonly current: (channel: E2EEChannel) => boolean
  ) {}

  /** Even a one-turn page can exceed the socket budget. Wait with only the
   * request in memory instead of accumulating complete history responses.
   * Control messages and unrelated RPCs remain independent of this queue. */
  async readPage(channel: E2EEChannel, respond: () => Promise<void>): Promise<void> {
    if (this.pageCount >= MAX_WAITING_PAGES) throw new Error('读取会话历史的请求过多，请稍后重试');
    this.pageCount++;
    const page = this.pages.then(async () => {
      if (this.draining) await this.draining;
      if (this.ws.readyState === this.ws.OPEN && this.current(channel)) await respond();
    });
    this.pages = page.catch(() => {});
    try {
      await page;
    } finally {
      this.pageCount--;
    }
  }

  send(channel: E2EEChannel, message: HostRpcMessage): void {
    const bytes = utf8ToBytes(JSON.stringify(message));
    const small = bytes.length <= FRAMES_PER_BATCH * MAX_CHUNK_PLAINTEXT_BYTES;
    if (small && this.active !== channel && !this.waiting.some(item => item.channel === channel)) {
      for (const frame of channel.encryptFrames(bytes)) {
        if (!sendSocketFrame(this.ws, this.packet(channel, frame), this.link)) break;
      }
    } else if (!this.active) {
      this.draining = this.drain({ channel, bytes });
    } else {
      // Do not move a stalled socket's backlog into an unbounded JS queue.
      if (this.waiting.length >= MAX_WAITING_MESSAGES) return this.ws.terminate();
      const pending = this.waitingBytes + bytes.length;
      if (!checkSocketCapacity(this.ws, pending, this.link)) return;
      this.waitingBytes = pending;
      this.waiting.push({ channel, bytes });
    }
  }

  private packet(channel: E2EEChannel, frame: Uint8Array): Uint8Array {
    return this.link === 'shared' ? wrapRelayBinary(channel.connId, frame) : frame;
  }

  private async drain(next: PendingMessage | undefined) {
    let sent = 0;
    try {
      while (next && this.ws.readyState === this.ws.OPEN) {
        const { channel, bytes } = next;
        this.active = channel;
        if (this.current(channel)) {
          for (const frame of channel.encryptFrames(bytes)) {
            const packet = this.packet(channel, frame);
            if (++sent < FRAMES_PER_BATCH) {
              if (!sendSocketFrame(this.ws, packet, this.link)) return;
              continue;
            }
            sent = 0;
            const written = await new Promise<boolean>((resolve, reject) => {
              const accepted = sendSocketFrame(this.ws, packet, this.link,
                error => error ? reject(error) : resolve(true));
              if (!accepted) resolve(false);
            });
            if (!written) return;
            // ws callbacks can run in nextTick. Let reads and heartbeats run
            // before generating more frames, even on a fast local connection.
            await yieldToHost();
            if (this.ws.readyState !== this.ws.OPEN || !this.current(channel)) break;
          }
        }
        next = this.waiting.shift();
        if (next) this.waitingBytes -= next.bytes.length;
      }
    } catch {
      // A partially sent message cannot be retried on the same stream.
      if (this.ws.readyState === this.ws.OPEN) this.ws.terminate();
    } finally {
      this.active = undefined;
      this.draining = undefined;
      this.waiting.length = 0;
      this.waitingBytes = 0;
    }
  }
}
