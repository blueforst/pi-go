import {
  bytesToBase64Url,
  completeClientHandshake,
  createClientHello,
  E2EEChannel,
  hashShortCode,
  randomBytes,
  signB64,
  unwrapRelayBinary,
  utf8ToBytes,
  wrapRelayBinary,
  type ClientRpcRequest,
  type HandshakeInitMessage,
  type HostRpcMessage,
  type IdentityKeyPair,
  type RelayServerToClientMessage
} from '@pi-go/protocol';

export type TransportState = 'disconnected' | 'connecting' | 'ready';

export interface PiGoTransportOptions {
  /** Default RPC timeout in ms (default 30000). */
  rpcTimeoutMs?: number;
  /** Handshake timeout in ms (default 15000). */
  handshakeTimeoutMs?: number;
}

export interface TransportCallbacks {
  onPresence?: (onlineHostIds: string[]) => void;
  onHostPresence?: (hostId: string, online: boolean) => void;
  onSasReady?: (sasCode: string, hostId: string) => void;
  onConnected?: (hostId: string) => void;
  onDisconnected?: (reason: string, intentional: boolean) => void;
  onStateChange?: (state: TransportState) => void;
  onEvent?: (msg: HostRpcMessage) => void;
  onError?: (message: string) => void;
}

interface PendingRpcEntry {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveHandshake {
  connId: string;
  hello: HandshakeInitMessage;
  ephemeral: ReturnType<typeof createClientHello>['ephemeral'];
}

/**
 * Real E2EE WebSocket client talking to self-hosted @pi-go/relay (/ws/client)
 * or direct LAN/localhost @pi-go/host (/ws/direct).
 */
export class PiGoTransport {
  private ws: WebSocket | null = null;
  private channel: E2EEChannel | null = null;
  private connId = '';
  private viaRelay = true;
  private rpcSeq = 1;
  private generation = 0;
  private connState: TransportState = 'disconnected';
  private activeTargetHostId: string | null = null;
  private currentRelayUrl = '';
  private activeCallbacks: TransportCallbacks | null = null;
  private handshakeInFlight = false;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly defaultRpcTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly pending = new Map<string, PendingRpcEntry>();

  constructor(opts: PiGoTransportOptions = {}) {
    this.defaultRpcTimeoutMs = opts.rpcTimeoutMs ?? 30_000;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 15_000;
  }

  get state(): TransportState {
    return this.connState;
  }

  get isConnected(): boolean {
    return this.connState === 'ready' && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.channel);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get targetHostId(): string | null {
    return this.activeTargetHostId;
  }

  get activeRelayUrl(): string {
    return this.currentRelayUrl;
  }

  private setState(next: TransportState, callbacks?: TransportCallbacks): void {
    if (this.connState === next) return;
    this.connState = next;
    callbacks?.onStateChange?.(next);
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private rejectAllPending(reason: string): void {
    if (this.pending.size === 0) return;
    const err = new Error(reason);
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  disconnect(reason = 'Disconnected', opts?: { notify?: boolean }): void {
    const prevState = this.connState;
    const prevCallbacks = this.activeCallbacks;
    this.generation += 1;
    this.clearHandshakeTimer();
    const prevWs = this.ws;
    this.ws = null;
    this.channel = null;
    this.connId = '';
    this.activeTargetHostId = null;
    this.currentRelayUrl = '';
    this.activeCallbacks = null;
    this.handshakeInFlight = false;
    this.connState = 'disconnected';
    if (prevWs) {
      prevWs.onopen = null;
      prevWs.onmessage = null;
      prevWs.onerror = null;
      prevWs.onclose = null;
      try {
        prevWs.close();
      } catch {
        // ignore already closed socket
      }
    }
    this.rejectAllPending(reason);
    if (opts?.notify !== false && prevState !== 'disconnected') {
      prevCallbacks?.onStateChange?.('disconnected');
      prevCallbacks?.onDisconnected?.(reason, true);
    }
  }

  private handleTransportClosed(
    myGen: number,
    ws: WebSocket,
    callbacks: TransportCallbacks,
    reason: string,
    reported: { value: boolean }
  ): void {
    if (myGen !== this.generation || this.ws !== ws) return;
    this.clearHandshakeTimer();
    this.ws = null;
    this.channel = null;
    this.connId = '';
    this.activeCallbacks = null;
    this.handshakeInFlight = false;
    this.setState('disconnected', callbacks);
    this.rejectAllPending(reason);
    callbacks.onDisconnected?.(reason, false);
    if (!reported.value) {
      reported.value = true;
      callbacks.onError?.(reason);
    }
  }

  async pairViaShortCode(params: {
    relayUrl: string;
    code: string;
    identity: IdentityKeyPair;
    deviceName: string;
    platform: string;
    watchedHostIds?: string[];
    callbacks: TransportCallbacks;
  }): Promise<void> {
    this.disconnect('Disconnected: switched connection', { notify: false });
    const myGen = ++this.generation;
    this.viaRelay = true;
    this.activeTargetHostId = null;
    this.currentRelayUrl = params.relayUrl.trim().replace(/\/+$/, '');
    this.activeCallbacks = params.callbacks;
    this.setState('connecting', params.callbacks);

    const wsBase = params.relayUrl.replace(/^http(s?):/, 'ws$1:').replace(/\/+$/, '');
    const ws = new WebSocket(`${wsBase}/ws/client`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const pairConnId = `c-${bytesToBase64Url(randomBytes(6))}`;
    this.connId = pairConnId;
    const codeHash = hashShortCode(params.code);
    const { hello, ephemeral } = createClientHello({
      connId: pairConnId,
      hostId: 'pending-pair',
      identity: params.identity,
      pairCodeHash: codeHash,
      deviceName: params.deviceName,
      platform: params.platform
    });

    const reported = { value: false };
    let pairedHostId: string | null = null;
    let pairedHostSignPub: string | null = null;
    let presenceAuthStarted = false;
    let activeHandshake: ActiveHandshake | null = null;

    const teardownHostChannel = (reason: string, notifyDisconnected: boolean) => {
      if (myGen !== this.generation || this.ws !== ws) return;
      this.clearHandshakeTimer();
      const hadSession = Boolean(this.channel || this.handshakeInFlight);
      this.channel = null;
      this.handshakeInFlight = false;
      activeHandshake = null;
      this.connId = '';
      this.setState('connecting', params.callbacks);
      this.rejectAllPending(reason);
      if (notifyDisconnected && hadSession) {
        params.callbacks.onDisconnected?.(reason, false);
      }
    };

    const startTrustedReconnectHandshake = () => {
      if (!pairedHostId || !pairedHostSignPub) return;
      if (myGen !== this.generation || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      // Prevent concurrent or duplicate handshakes when already connecting or connected
      if (this.channel || this.handshakeInFlight) return;

      const nextConnId = `c-${bytesToBase64Url(randomBytes(6))}`;
      const { hello: reconnectHello, ephemeral: reconnectEph } = createClientHello({
        connId: nextConnId,
        hostId: pairedHostId,
        identity: params.identity
      });
      this.connId = nextConnId;
      activeHandshake = { connId: nextConnId, hello: reconnectHello, ephemeral: reconnectEph };
      this.handshakeInFlight = true;
      this.setState('connecting', params.callbacks);

      this.clearHandshakeTimer();
      this.handshakeTimer = setTimeout(() => {
        if (myGen !== this.generation || this.ws !== ws || this.channel) return;
        if (activeHandshake?.connId !== nextConnId) return;
        this.handshakeInFlight = false;
        activeHandshake = null;
        params.callbacks.onError?.('宿主机握手超时，等待重试');
      }, this.handshakeTimeoutMs);

      try {
        ws.send(
          JSON.stringify({
            type: 'client_connect_host',
            connId: nextConnId,
            hostId: pairedHostId,
            hello: reconnectHello
          })
        );
      } catch {
        teardownHostChannel('发送握手请求失败', true);
      }
    };

    const enterTrustedLifecycle = (hid: string, hostSignPub: string) => {
      if (pairedHostId || myGen !== this.generation || this.ws !== ws) return;
      pairedHostId = hid;
      pairedHostSignPub = hostSignPub;
      this.clearHandshakeTimer();
      this.handshakeInFlight = false;
      this.activeTargetHostId = hid;
      this.setState('ready', params.callbacks);
      params.callbacks.onConnected?.(hid);

      // Immediately subscribe to Relay presence on the same open WS so future Host restarts auto-reconnect
      if (!presenceAuthStarted && ws.readyState === WebSocket.OPEN) {
        presenceAuthStarted = true;
        const watchSet = new Set([...(params.watchedHostIds ?? []), hid]);
        try {
          ws.send(
            JSON.stringify({
              type: 'client_presence_init',
              clientPubKey: params.identity.publicKey,
              hostIds: [...watchSet]
            })
          );
        } catch {
          // ignore if socket closed immediately
        }
      }
    };

    ws.onopen = () => {
      if (myGen !== this.generation || this.ws !== ws) return;
      this.handshakeInFlight = true;
      this.clearHandshakeTimer();
      this.handshakeTimer = setTimeout(() => {
        if (myGen !== this.generation || this.ws !== ws || this.channel) return;
        this.handleTransportClosed(myGen, ws, params.callbacks, '配对握手超时，请重试', reported);
        try {
          ws.close();
        } catch {
          // ignore
        }
      }, this.handshakeTimeoutMs);
      ws.send(JSON.stringify({ type: 'client_pair_lookup', connId: pairConnId, codeHash, hello }));
    };

    ws.onmessage = (ev) => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data), params.callbacks);
        return;
      }
      let msg: RelayServerToClientMessage;
      try {
        msg = JSON.parse(String(ev.data)) as RelayServerToClientMessage;
      } catch {
        return;
      }

      if (msg.type === 'presence_challenge') {
        const sig = signB64(
          utf8ToBytes(`pigo-presence-v1|${msg.nonce}|${params.identity.publicKey}`),
          params.identity.privateKey
        );
        ws.send(JSON.stringify({ type: 'client_presence_auth', signature: sig }));
        return;
      }

      if (msg.type === 'presence_snapshot') {
        params.callbacks.onPresence?.(msg.onlineHostIds);
        if (pairedHostId && msg.onlineHostIds.includes(pairedHostId)) {
          startTrustedReconnectHandshake();
        }
        return;
      }

      if (msg.type === 'host_presence') {
        params.callbacks.onHostPresence?.(msg.hostId, msg.online);
        if (pairedHostId && msg.hostId === pairedHostId) {
          if (msg.online) {
            startTrustedReconnectHandshake();
          } else {
            teardownHostChannel('宿主机已离线', true);
          }
        }
        return;
      }

      if (msg.type === 'relay_error') {
        if (msg.code === 'AUTH_FAILED') {
          this.handleTransportClosed(myGen, ws, params.callbacks, msg.message || '设备签名校验失败', reported);
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        if (activeHandshake && msg.connId === activeHandshake.connId) {
          this.clearHandshakeTimer();
          this.handshakeInFlight = false;
          activeHandshake = null;
          params.callbacks.onError?.(msg.message);
          return;
        }
        if (!pairedHostId) {
          reported.value = true;
          this.clearHandshakeTimer();
          this.handshakeInFlight = false;
        }
        params.callbacks.onError?.(msg.message);
        return;
      }

      if (msg.type === 'relay_signal') {
        // Initial pairing handshake
        if (!pairedHostId && msg.connId === pairConnId) {
          if (msg.payload.type === 'e2ee_hello_ack') {
            try {
              const ch = completeClientHandshake({ hello, clientEphemeral: ephemeral, ack: msg.payload });
              this.channel = ch;
              pairedHostSignPub = msg.payload.hostSignPub;
              this.clearHandshakeTimer();
              if (msg.payload.pairingPending) {
                params.callbacks.onSasReady?.(ch.sasCode, ch.hostId);
              } else {
                enterTrustedLifecycle(ch.hostId, msg.payload.hostSignPub);
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : 'E2EE 握手校验失败';
              this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported);
              try {
                ws.close();
              } catch {
                // ignore
              }
            }
          } else if (msg.payload.type === 'pair_approved' && this.channel && pairedHostSignPub) {
            enterTrustedLifecycle(this.channel.hostId, pairedHostSignPub);
          } else if (msg.payload.type === 'pair_rejected') {
            const reason = msg.payload.reason || '配对请求被拒绝';
            this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported);
            try {
              ws.close();
            } catch {
              // ignore
            }
          }
          return;
        }

        // Subsequent trusted reconnect handshake after Host restart
        if (
          pairedHostId &&
          pairedHostSignPub &&
          activeHandshake &&
          msg.connId === activeHandshake.connId &&
          msg.payload.type === 'e2ee_hello_ack'
        ) {
          try {
            const ch = completeClientHandshake({
              hello: activeHandshake.hello,
              clientEphemeral: activeHandshake.ephemeral,
              ack: msg.payload,
              expectedHostSignPub: pairedHostSignPub
            });
            this.channel = ch;
            this.handshakeInFlight = false;
            activeHandshake = null;
            this.clearHandshakeTimer();
            this.setState('ready', params.callbacks);
            params.callbacks.onConnected?.(ch.hostId);
          } catch (err) {
            const reason = err instanceof Error ? err.message : 'E2EE 握手验证失败';
            teardownHostChannel(reason, true);
            params.callbacks.onError?.(reason);
          }
        }
        return;
      }

      if (msg.type === 'peer_disconnected' && (!this.connId || msg.connId === this.connId)) {
        if (!pairedHostId || msg.reason === 'revoked') {
          const reason =
            msg.reason === 'revoked'
              ? '当前设备已被宿主机吊销，请重新配对'
              : '宿主机已断开连接或设备已被吊销';
          this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported);
          try {
            ws.close();
          } catch {
            // ignore
          }
        } else {
          // Trusted host temporarily disconnected/restarted: keep Relay WS open and auto-reconnect on host_presence
          teardownHostChannel('宿主机已离线，等待重连', true);
        }
      }
    };

    ws.onerror = () => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (!reported.value) {
        reported.value = true;
        params.callbacks.onError?.('无法连接中继服务器，请确认自托管 Relay 地址可达');
      }
    };

    ws.onclose = (ev) => {
      const reason = ev?.reason ? `Relay 连接已断开 (${ev.reason})` : 'Relay 连接已断开';
      this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported);
    };
  }

  async connectTrustedViaRelay(params: {
    relayUrl: string;
    hostId: string;
    expectedHostSignPub: string;
    identity: IdentityKeyPair;
    watchedHostIds: string[];
    callbacks: TransportCallbacks;
  }): Promise<void> {
    this.disconnect('Disconnected: switched host connection', { notify: false });
    const myGen = ++this.generation;
    this.viaRelay = true;
    this.activeTargetHostId = params.hostId;
    this.currentRelayUrl = params.relayUrl.trim().replace(/\/+$/, '');
    this.activeCallbacks = params.callbacks;
    this.setState('connecting', params.callbacks);

    const wsBase = params.relayUrl.replace(/^http(s?):/, 'ws$1:').replace(/\/+$/, '');
    const ws = new WebSocket(`${wsBase}/ws/client`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const reported = { value: false };
    let activeHandshake: ActiveHandshake | null = null;

    const teardownHostChannel = (reason: string, notifyDisconnected: boolean) => {
      if (myGen !== this.generation || this.ws !== ws) return;
      this.clearHandshakeTimer();
      const hadSession = Boolean(this.channel || this.handshakeInFlight);
      this.channel = null;
      this.handshakeInFlight = false;
      activeHandshake = null;
      this.connId = '';
      this.setState('connecting', params.callbacks);
      this.rejectAllPending(reason);
      if (notifyDisconnected && hadSession) {
        params.callbacks.onDisconnected?.(reason, false);
      }
    };

    const startHostHandshake = () => {
      if (myGen !== this.generation || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      // Prevent concurrent or duplicate handshakes when already connecting or connected
      if (this.channel || this.handshakeInFlight) return;

      const nextConnId = `c-${bytesToBase64Url(randomBytes(6))}`;
      const { hello, ephemeral } = createClientHello({
        connId: nextConnId,
        hostId: params.hostId,
        identity: params.identity
      });
      this.connId = nextConnId;
      activeHandshake = { connId: nextConnId, hello, ephemeral };
      this.handshakeInFlight = true;
      this.setState('connecting', params.callbacks);

      this.clearHandshakeTimer();
      this.handshakeTimer = setTimeout(() => {
        if (myGen !== this.generation || this.ws !== ws || this.channel) return;
        if (activeHandshake?.connId !== nextConnId) return;
        this.handshakeInFlight = false;
        activeHandshake = null;
        params.callbacks.onError?.('宿主机握手超时，等待重试');
      }, this.handshakeTimeoutMs);

      try {
        ws.send(JSON.stringify({ type: 'client_connect_host', connId: nextConnId, hostId: params.hostId, hello }));
      } catch {
        teardownHostChannel('发送握手请求失败', true);
      }
    };

    ws.onopen = () => {
      if (myGen !== this.generation || this.ws !== ws) return;
      ws.send(
        JSON.stringify({
          type: 'client_presence_init',
          clientPubKey: params.identity.publicKey,
          hostIds: params.watchedHostIds
        })
      );
    };

    ws.onmessage = (ev) => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data), params.callbacks);
        return;
      }
      let msg: RelayServerToClientMessage;
      try {
        msg = JSON.parse(String(ev.data)) as RelayServerToClientMessage;
      } catch {
        return;
      }
      if (msg.type === 'presence_challenge') {
        const sig = signB64(
          utf8ToBytes(`pigo-presence-v1|${msg.nonce}|${params.identity.publicKey}`),
          params.identity.privateKey
        );
        ws.send(JSON.stringify({ type: 'client_presence_auth', signature: sig }));
      } else if (msg.type === 'presence_snapshot') {
        params.callbacks.onPresence?.(msg.onlineHostIds);
        if (msg.onlineHostIds.includes(params.hostId)) {
          startHostHandshake();
        }
      } else if (msg.type === 'host_presence') {
        params.callbacks.onHostPresence?.(msg.hostId, msg.online);
        if (msg.hostId === params.hostId) {
          if (msg.online) {
            startHostHandshake();
          } else {
            teardownHostChannel('宿主机已离线', true);
          }
        }
      } else if (
        msg.type === 'relay_signal' &&
        activeHandshake &&
        msg.connId === activeHandshake.connId &&
        msg.payload.type === 'e2ee_hello_ack'
      ) {
        try {
          const ch = completeClientHandshake({
            hello: activeHandshake.hello,
            clientEphemeral: activeHandshake.ephemeral,
            ack: msg.payload,
            expectedHostSignPub: params.expectedHostSignPub
          });
          this.channel = ch;
          this.handshakeInFlight = false;
          activeHandshake = null;
          this.clearHandshakeTimer();
          this.setState('ready', params.callbacks);
          params.callbacks.onConnected?.(ch.hostId);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'E2EE 握手验证失败';
          teardownHostChannel(reason, true);
          params.callbacks.onError?.(reason);
        }
      } else if (msg.type === 'peer_disconnected' && (!this.connId || msg.connId === this.connId)) {
        if (msg.reason === 'revoked') {
          this.handleTransportClosed(myGen, ws, params.callbacks, '当前设备已被宿主机吊销，请重新配对', reported);
          try {
            ws.close();
          } catch {
            // ignore
          }
        } else {
          // Keep Relay WS open so when the Host comes back online via host_presence we auto-reconnect
          teardownHostChannel('宿主机已离线，等待重连', true);
        }
      } else if (msg.type === 'relay_error') {
        if (msg.code === 'AUTH_FAILED') {
          this.handleTransportClosed(myGen, ws, params.callbacks, msg.message || '设备签名校验失败', reported);
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        if (msg.connId && activeHandshake && msg.connId === activeHandshake.connId) {
          this.clearHandshakeTimer();
          this.handshakeInFlight = false;
          activeHandshake = null;
        }
        params.callbacks.onError?.(msg.message);
      }
    };

    ws.onerror = () => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (!reported.value) {
        reported.value = true;
        params.callbacks.onError?.('无法连接中继服务器，请确认自托管 Relay 地址可达');
      }
    };

    ws.onclose = (ev) => {
      const reason = ev?.reason ? `Relay 连接已断开 (${ev.reason})` : 'Relay 连接已断开';
      this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported);
    };
  }

  async rpc<T = unknown>(
    req: ClientRpcRequest extends infer U ? (U extends ClientRpcRequest ? Omit<U, 'id'> : never) : never,
    opts?: { timeoutMs?: number }
  ): Promise<T> {
    if (!this.isConnected || !this.ws || !this.channel) {
      throw new Error('Not connected to a host');
    }
    const id = `r-${this.rpcSeq++}`;
    const full = { ...req, id } as ClientRpcRequest;
    const frames = this.channel.encryptJson(full);
    const timeoutMs = opts?.timeoutMs ?? this.defaultRpcTimeoutMs;
    const ws = this.ws;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            entry.reject(new Error(`RPC 请求超时 (${req.method}, ${timeoutMs}ms)`));
          }
        }, timeoutMs);
      }

      this.pending.set(id, { resolve: resolve as (d: unknown) => void, reject, timer });

      try {
        for (const f of frames) {
          const wire = this.viaRelay ? wrapRelayBinary(this.connId, f) : f;
          ws.send(wire);
        }
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          if (entry.timer !== null) clearTimeout(entry.timer);
          entry.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  private handleBinary(raw: Uint8Array, callbacks: TransportCallbacks): void {
    if (!this.channel) return;
    try {
      const e2eeFrame = this.viaRelay ? unwrapRelayBinary(raw).e2eeFrame : raw;
      const msg = this.channel.decryptJson<HostRpcMessage>(e2eeFrame);
      if (!msg) return;
      if (msg.type === 'rpc_response') {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (p.timer !== null) clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.data);
          else p.reject(new Error(msg.error));
        }
        return;
      }
      callbacks.onEvent?.(msg);
    } catch {
      // ignore corrupted frame
    }
  }
}
