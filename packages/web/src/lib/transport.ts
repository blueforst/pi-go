import { clientSocketAddress, isLocalHostRoute } from './connectionAddress';
import { answerPresenceChallenge, startPresence } from './relayPresence';
import { DeliveryUnknownError, SessionDelivery } from './delivery';
import {
  bytesToBase64Url,
  completeClientHandshake,
  createClientHello,
  E2EEChannel,
  PAIR_APPROVAL_TIMEOUT_MS,
  randomBytes,
  unwrapRelayBinary,
  wrapRelayBinary,
  type AttachmentProgress,
  type AttachmentTarget,
  type ClientRpcRequest,
  type DiscoveredRelayHost,
  type HandshakeInitMessage,
  type HostRpcMessage,
  type IdentityKeyPair,
  type RelayServerToClientMessage,
  type UpdateTarget
} from '@pi-go/protocol';

export type TransportState = 'disconnected' | 'connecting' | 'ready';

export interface PiGoTransportOptions {
  /** Default RPC timeout in ms (default 30000). */
  rpcTimeoutMs?: number;
  /** Handshake timeout in ms (default 15000). */
  handshakeTimeoutMs?: number;
}

export interface TransportCallbacks {
  onPresence?: (onlineHostIds: string[], discoveredHosts?: DiscoveredRelayHost[]) => void;
  onHostPresence?: (hostId: string, online: boolean, discoveredHost?: DiscoveredRelayHost) => void;
  onRelayUpdate?: (evt: { target: UpdateTarget; version: string; buildId: string }) => void;
  onSasReady?: (sasCode: string, hostId: string) => void;
  onConnected?: (hostId: string, hostSignPub?: string) => void;
  onDisconnected?: (reason: string, intentional: boolean) => void;
  onStateChange?: (state: TransportState) => void;
  onEvent?: (msg: HostRpcMessage) => void;
  onError?: (message: string) => void;
}

interface TrustedRelayParams {
  relayUrl: string;
  hostId: string;
  expectedHostSignPub: string;
  identity: IdentityKeyPair;
  watchedHostIds: string[];
  callbacks: TransportCallbacks;
}

type RpcRequest = ClientRpcRequest extends infer U ? (U extends ClientRpcRequest ? Omit<U, 'id'> : never) : never;

const MAX_TRANSFER_WAIT_MS = 120_000;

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

// Direct Hosts send handshake messages without the Relay envelope, and never
// provide Relay presence, discovery or update notifications.
function readControl(data: unknown, directConnId?: string): RelayServerToClientMessage | null {
  try {
    const msg = JSON.parse(String(data));
    if (!msg || typeof msg !== 'object') return null;
    if (directConnId === undefined) return msg;
    if (!['e2ee_hello_ack', 'pair_approved', 'pair_rejected'].includes(msg.type)) return null;
    return { type: 'relay_signal', connId: directConnId, payload: msg };
  } catch {
    return null;
  }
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
  private trusted: TrustedRelayParams | null = null;
  private retryCount = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private probing: E2EEChannel | null = null;
  private lastFragmentAt = 0;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly defaultRpcTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly delivery = new SessionDelivery();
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
    const err = new DeliveryUnknownError(reason);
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
    this.cancelRecovery();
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

  private cancelRecovery(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    if (this.healthTimer !== null) clearTimeout(this.healthTimer);
    this.retryTimer = this.healthTimer = null;
    this.probing = null;
    this.trusted = null;
    this.retryCount = 0;
  }

  private scheduleRetry(): void {
    const target = this.trusted;
    if (!target || this.retryTimer !== null) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.retryCount++, 5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (target === this.trusted) this.openTrusted(target, this.retryCount);
    }, delay * (0.75 + Math.random() * 0.25));
  }

  private watchConnection(): void {
    if (this.healthTimer !== null) clearTimeout(this.healthTimer);
    this.healthTimer = setTimeout(() => this.checkConnection(), this.isConnected ? 12_000 : 60_000);
  }

  /** Also called on foreground/network changes. Probe end to end, never replay writes here. */
  checkConnection(): void {
    const target = this.trusted;
    if (!target) return;
    if (!this.isConnected || !this.channel) {
      if (!this.handshakeInFlight && this.handshakeTimer === null) this.openTrusted(target, this.retryCount);
      return;
    }
    const channel = this.channel;
    if (this.probing === channel) return;
    this.probing = channel;
    void this.request({ method: 'host.info' }, { timeoutMs: 8_000, waitForFragments: true })
      .then(() => {
        if (this.channel === channel) this.watchConnection();
      })
      .catch(() => {
        if (this.channel === channel) this.restart('宿主机连接无响应，正在重连');
      })
      .finally(() => {
        if (this.probing === channel) this.probing = null;
      });
  }

  private restart(reason: string): void {
    const target = this.trusted;
    if (!target) return;
    const count = this.retryCount;
    this.disconnect(reason, { notify: false });
    this.trusted = target;
    this.retryCount = count;
    this.activeTargetHostId = target.hostId;
    this.currentRelayUrl = target.relayUrl;
    this.scheduleRetry();
    target.callbacks.onStateChange?.('disconnected');
    target.callbacks.onDisconnected?.(reason, false);
    target.callbacks.onError?.(reason);
  }

  private rejectAttempt(ws: WebSocket, callbacks: TransportCallbacks, reported: { value: boolean }, reason: string): void {
    if (this.ws !== ws) return;
    this.handleTransportClosed(this.generation, ws, callbacks, reason, reported);
    try {
      ws.close();
    } catch {
      // The peer may have closed during the callback.
    }
  }

  private armDeadline(ws: WebSocket, callbacks: TransportCallbacks, reported: { value: boolean }): void {
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      if (this.ws !== ws) return;
      if (this.trusted) this.restart('中继连接或握手超时，正在重试');
      else this.rejectAttempt(ws, callbacks, reported, '连接超时，请重试');
    }, this.handshakeTimeoutMs);
  }

  private ready(hostId: string, pub: string, callbacks: TransportCallbacks): void {
    this.clearHandshakeTimer();
    this.lastFragmentAt = 0;
    this.handshakeInFlight = false;
    this.retryCount = 0;
    this.setState('ready', callbacks);
    this.watchConnection();
    callbacks.onConnected?.(hostId, pub);
  }

  private handleTransportClosed(
    myGen: number,
    ws: WebSocket,
    callbacks: TransportCallbacks,
    reason: string,
    reported: { value: boolean },
    retry = false
  ): void {
    if (myGen !== this.generation || this.ws !== ws) return;
    this.clearHandshakeTimer();
    if (this.healthTimer !== null) clearTimeout(this.healthTimer);
    this.healthTimer = null;
    this.probing = null;
    if (retry && this.trusted) this.scheduleRetry();
    else {
      this.cancelRecovery();
      this.activeTargetHostId = null;
      this.currentRelayUrl = '';
    }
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

  async pair(params: {
    relayUrl: string;
    credentialHash: string;
    expectedHostSignPub?: string;
    identity: IdentityKeyPair;
    deviceName: string;
    platform: string;
    watchedHostIds?: string[];
    callbacks: TransportCallbacks;
  }): Promise<void> {
    const codeHash = params.credentialHash;
    const socketUrl = clientSocketAddress(params.relayUrl);
    this.disconnect('Disconnected: switched connection', { notify: false });
    const myGen = ++this.generation;
    const direct = isLocalHostRoute(params.relayUrl);
    this.viaRelay = !direct;
    this.activeTargetHostId = null;
    this.currentRelayUrl = params.relayUrl.trim().replace(/\/+$/, '');
    this.activeCallbacks = params.callbacks;
    this.setState('connecting', params.callbacks);

    let ws: WebSocket;
    try {
      ws = new WebSocket(socketUrl);
    } catch {
      this.disconnect('Relay 地址无效', { notify: false });
      params.callbacks.onError?.('无法打开中继地址，请检查地址和协议');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const pairConnId = `c-${bytesToBase64Url(randomBytes(6))}`;
    this.connId = pairConnId;
    const { hello, ephemeral } = createClientHello({
      connId: pairConnId,
      hostId: 'pending-pair',
      identity: params.identity,
      pairCodeHash: codeHash,
      deviceName: params.deviceName,
      platform: params.platform
    });

    const reported = { value: false };
    this.armDeadline(ws, params.callbacks, reported);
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
      if (this.trusted) this.watchConnection();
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
        this.restart('宿主机握手超时，正在重试');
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
        this.restart('发送握手请求失败');
      }
    };

    const enterTrustedLifecycle = (hid: string, hostSignPub: string) => {
      if (pairedHostId || myGen !== this.generation || this.ws !== ws) return;
      pairedHostId = hid;
      pairedHostSignPub = hostSignPub;
      this.clearHandshakeTimer();
      this.handshakeInFlight = false;
      this.activeTargetHostId = hid;
      this.trusted = {
        hostId: hid, expectedHostSignPub: hostSignPub, identity: params.identity,
        relayUrl: this.currentRelayUrl, callbacks: params.callbacks,
        watchedHostIds: [...new Set([...(params.watchedHostIds ?? []), hid])]
      };
      this.ready(hid, hostSignPub, params.callbacks);

      // Immediately subscribe to Relay presence on the same open WS so future Host restarts auto-reconnect
      if (!direct && !presenceAuthStarted && ws.readyState === WebSocket.OPEN) {
        presenceAuthStarted = true;
        const watchSet = new Set([...(params.watchedHostIds ?? []), hid]);
        try {
          startPresence(ws, params.identity, [...watchSet], true);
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
        this.rejectAttempt(ws, params.callbacks, reported, '配对握手超时，请重试');
      }, this.handshakeTimeoutMs);
      try {
        ws.send(JSON.stringify(direct ? hello : { type: 'client_pair_lookup', connId: pairConnId, codeHash, hello }));
      } catch {
        this.rejectAttempt(ws, params.callbacks, reported, '发送配对请求失败，请重试');
      }
    };

    ws.onmessage = (ev) => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data), params.callbacks);
        return;
      }
      const msg = readControl(ev.data, direct ? this.connId : undefined);
      if (!msg) return;
      if (msg.type === 'relay_signal' && activeHandshake && activeHandshake.connId === msg.connId &&
          msg.payload.type === 'pair_rejected') {
        const reason = msg.payload.reason || '宿主机拒绝了连接，请重新配对';
        if (msg.payload.retryable) this.restart(reason);
        else this.rejectAttempt(ws, params.callbacks, reported, reason);
        return;
      }

      if (msg.type === 'presence_challenge') {
        answerPresenceChallenge(ws, params.identity, msg.nonce);
        return;
      }

      if (msg.type === 'presence_snapshot') {
        params.callbacks.onPresence?.(msg.onlineHostIds, msg.hosts);
        if (pairedHostId && msg.onlineHostIds.includes(pairedHostId)) {
          startTrustedReconnectHandshake();
        }
        return;
      }

      if (msg.type === 'host_presence') {
        params.callbacks.onHostPresence?.(msg.hostId, msg.online, msg.host);
        if (pairedHostId && msg.hostId === pairedHostId) {
          if (msg.online) {
            startTrustedReconnectHandshake();
          } else {
            teardownHostChannel('宿主机已离线', true);
          }
        }
        return;
      }

      if (msg.type === 'update_available') {
        params.callbacks.onRelayUpdate?.({
          target: msg.target,
          version: msg.version,
          buildId: msg.buildId
        });
        return;
      }

      if (msg.type === 'relay_error') {
        if (msg.code === 'AUTH_FAILED') {
          this.rejectAttempt(ws, params.callbacks, reported, msg.message || '设备签名校验失败');
          return;
        }
        if (activeHandshake && msg.connId === activeHandshake.connId) {
          this.restart(msg.message);
          return;
        }
        if (!pairedHostId) {
          this.rejectAttempt(ws, params.callbacks, reported, msg.message || '配对失败，请重试');
          return;
        }
        params.callbacks.onError?.(msg.message);
        return;
      }

      if (msg.type === 'relay_signal') {
        // Initial pairing handshake
        if (!pairedHostId && msg.connId === pairConnId) {
          if (msg.payload.type === 'e2ee_hello_ack') {
            try {
              const ch = completeClientHandshake({
                hello, clientEphemeral: ephemeral, ack: msg.payload, expectedHostSignPub: params.expectedHostSignPub
              });
              this.channel = ch;
              pairedHostSignPub = msg.payload.hostSignPub;
              this.clearHandshakeTimer();
              if (msg.payload.pairingPending) {
                this.handshakeTimer = setTimeout(() => {
                  if (this.channel !== ch || pairedHostId) return;
                  this.rejectAttempt(ws, params.callbacks, reported, '等待宿主机批准超时，请重新配对');
                }, PAIR_APPROVAL_TIMEOUT_MS);
                params.callbacks.onSasReady?.(ch.sasCode, ch.hostId);
              } else {
                enterTrustedLifecycle(ch.hostId, msg.payload.hostSignPub);
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : 'E2EE 握手校验失败';
              this.rejectAttempt(ws, params.callbacks, reported, reason);
            }
          } else if (msg.payload.type === 'pair_approved' && this.channel && pairedHostSignPub) {
            enterTrustedLifecycle(this.channel.hostId, pairedHostSignPub);
          } else if (msg.payload.type === 'pair_rejected') {
            const reason = msg.payload.reason || '配对请求被拒绝';
            this.rejectAttempt(ws, params.callbacks, reported, reason);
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
            activeHandshake = null;
            this.ready(ch.hostId, pairedHostSignPub, params.callbacks);
          } catch (err) {
            const reason = err instanceof Error ? err.message : 'E2EE 握手验证失败';
            this.rejectAttempt(ws, params.callbacks, reported, reason);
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
          this.rejectAttempt(ws, params.callbacks, reported, reason);
        } else if (msg.reason === 'host_replaced') {
          // Older Relays keep the Host online without a new presence edge.
          teardownHostChannel('宿主机连接已更换，正在重连', true);
          startTrustedReconnectHandshake();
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
        params.callbacks.onError?.(direct ? '无法连接本机 Host，请确认已启动' : '无法连接中继服务器，请确认自托管 Relay 地址可达');
      }
    };

    ws.onclose = (ev) => {
      const revoked = direct && ev?.code === 4003;
      const reason = direct
        ? (revoked ? '本机 Host 未授权，请重新配对' : '本机 Host 连接已断开')
        : (ev?.reason ? `Relay 连接已断开 (${ev.reason})` : 'Relay 连接已断开');
      this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported, !revoked);
    };
  }

  async connectTrustedViaRelay(params: TrustedRelayParams): Promise<void> {
    this.openTrusted(params, 0);
  }

  private openTrusted(params: TrustedRelayParams, retryCount: number): void {
    this.disconnect('Disconnected: switched host connection', { notify: false });
    this.trusted = params;
    this.retryCount = retryCount;
    const myGen = ++this.generation;
    const direct = isLocalHostRoute(params.relayUrl);
    this.viaRelay = !direct;
    this.activeTargetHostId = params.hostId;
    this.currentRelayUrl = params.relayUrl.trim().replace(/\/+$/, '');
    this.activeCallbacks = params.callbacks;
    this.setState('connecting', params.callbacks);

    let ws: WebSocket;
    try {
      ws = new WebSocket(clientSocketAddress(params.relayUrl));
    } catch {
      this.disconnect('Relay 地址无效', { notify: false });
      params.callbacks.onError?.('无法打开中继地址，请检查地址和协议');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const reported = { value: false };
    this.armDeadline(ws, params.callbacks, reported);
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
      if (this.trusted) this.watchConnection();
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
        this.restart('宿主机握手超时，正在重试');
      }, this.handshakeTimeoutMs);

      try {
        ws.send(JSON.stringify(direct ? hello : { type: 'client_connect_host', connId: nextConnId, hostId: params.hostId, hello }));
      } catch {
        this.restart('发送握手请求失败');
      }
    };

    ws.onopen = () => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (direct) {
        startHostHandshake();
        return;
      }
      startPresence(ws, params.identity, params.watchedHostIds, true);
    };

    ws.onmessage = (ev) => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data), params.callbacks);
        return;
      }
      const msg = readControl(ev.data, direct ? this.connId : undefined);
      if (!msg) return;
      if (msg.type === 'relay_signal' && activeHandshake && activeHandshake.connId === msg.connId &&
          msg.payload.type === 'pair_rejected') {
        const reason = msg.payload.reason || '宿主机拒绝了连接，请重新配对';
        if (msg.payload.retryable) this.restart(reason);
        else this.rejectAttempt(ws, params.callbacks, reported, reason);
        return;
      }
      if (msg.type === 'presence_challenge') {
        answerPresenceChallenge(ws, params.identity, msg.nonce);
      } else if (msg.type === 'presence_snapshot') {
        if (!this.handshakeInFlight) this.clearHandshakeTimer();
        if (!this.channel) this.watchConnection();
        params.callbacks.onPresence?.(msg.onlineHostIds, msg.hosts);
        if (msg.onlineHostIds.includes(params.hostId)) {
          startHostHandshake();
        }
      } else if (msg.type === 'host_presence') {
        params.callbacks.onHostPresence?.(msg.hostId, msg.online, msg.host);
        if (msg.hostId === params.hostId) {
          if (msg.online) {
            startHostHandshake();
          } else {
            teardownHostChannel('宿主机已离线', true);
          }
        }
      } else if (msg.type === 'update_available') {
        params.callbacks.onRelayUpdate?.({
          target: msg.target,
          version: msg.version,
          buildId: msg.buildId
        });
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
          activeHandshake = null;
          this.ready(ch.hostId, params.expectedHostSignPub, params.callbacks);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'E2EE 握手验证失败';
          this.rejectAttempt(ws, params.callbacks, reported, reason);
        }
      } else if (msg.type === 'peer_disconnected' && (!this.connId || msg.connId === this.connId)) {
        if (msg.reason === 'revoked') {
          this.rejectAttempt(ws, params.callbacks, reported, '当前设备已被宿主机吊销，请重新配对');
        } else if (msg.reason === 'host_replaced') {
          teardownHostChannel('宿主机连接已更换，正在重连', true);
          startHostHandshake();
        } else {
          // Keep Relay WS open so when the Host comes back online via host_presence we auto-reconnect
          teardownHostChannel('宿主机已离线，等待重连', true);
        }
      } else if (msg.type === 'relay_error') {
        if (msg.code === 'AUTH_FAILED') {
          this.rejectAttempt(ws, params.callbacks, reported, msg.message || '设备签名校验失败');
          return;
        }
        if (msg.connId && activeHandshake && msg.connId === activeHandshake.connId) {
          this.restart(msg.message);
          return;
        }
        params.callbacks.onError?.(msg.message);
      }
    };

    ws.onerror = () => {
      if (myGen !== this.generation || this.ws !== ws) return;
      if (!reported.value) {
        reported.value = true;
        params.callbacks.onError?.(direct ? '无法连接本机 Host，请确认已启动' : '无法连接中继服务器，请确认自托管 Relay 地址可达');
      }
    };

    ws.onclose = (ev) => {
      const revoked = direct && ev?.code === 4003;
      const reason = direct
        ? (revoked ? '本机 Host 未授权，请重新配对' : '本机 Host 连接已断开')
        : (ev?.reason ? `Relay 连接已断开 (${ev.reason})` : 'Relay 连接已断开');
      this.handleTransportClosed(myGen, ws, params.callbacks, reason, reported, !revoked);
    };
  }

  hasUnconfirmedUpload(target: AttachmentTarget, text: string, ids: string[]) {
    return !!this.channel && this.delivery.unconfirmed(this.delivery.attachmentScope(this.channel.hostId, target, text, ids));
  }

  async rpc<T = unknown>(
    req: RpcRequest,
    opts?: { timeoutMs?: number }
  ): Promise<T> {
    if (!this.isConnected || !this.ws || !this.channel) {
      throw new Error('Not connected to a host');
    }
    if (req.method === 'attachments.begin') {
      const host = this.channel.hostId;
      const progress = await this.request<AttachmentProgress>(req, opts);
      if (progress?.uploadId) this.delivery.rememberUpload(host, progress.uploadId, req.params);
      return progress as T;
    }
    if ((req.method === 'sessions.create' || req.method === 'sessions.prompt') && !req.operationId) {
      const channel = this.channel;
      const ids = req.params.attachmentIds;
      const scope = !ids?.length ? [channel.hostId, req.method, req.params] :
        req.method === 'sessions.create'
          ? this.delivery.attachmentScope(channel.hostId, { workspaceId: req.params.workspaceId }, req.params.prompt, ids)
          : this.delivery.attachmentScope(channel.hostId, { sessionId: req.params.sessionId }, req.params.text, ids);
      const result = await this.delivery.send<T>(
        scope,
        operationId => this.request<T>({ ...req, operationId }, opts),
        async operationId => {
          if (this.channel !== channel) throw new DeliveryUnknownError('连接已切换');
          return this.request({ method: 'sessions.operation', params: { operationId } }, { timeoutMs: 4000 });
        }
      );
      if (ids?.length && (result as { retried?: boolean } | null)?.retried && this.channel === channel) {
        // Re-selecting the same files may have staged a second copy. The
        // original is already committed and cancellation cannot remove it.
        for (const uploadId of ids) {
          void this.request({ method: 'attachments.cancel', params: { uploadId } }, { timeoutMs: 5000 }).catch(() => {});
        }
      }
      return result;
    }
    return this.request<T>(req, opts);
  }

  private async request<T>(req: RpcRequest, opts?: { timeoutMs?: number; waitForFragments?: boolean }): Promise<T> {
    if (!this.ws || !this.channel) throw new Error('Not connected to a host');
    const id = `r-${this.rpcSeq++}`;
    const full = { ...req, id } as ClientRpcRequest;
    const frames = this.channel.encryptJson(full);
    const timeoutMs = opts?.timeoutMs ?? this.defaultRpcTimeoutMs;
    const method = req.method;
    const history = method === 'sessions.get' || method === 'sessions.list' || method === 'sessions.tree';
    const waitForFragments = opts?.waitForFragments || (history && opts?.timeoutMs === undefined);
    const ws = this.ws;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (timeoutMs > 0) {
        const started = performance.now();
        const expire = () => {
          const entry = this.pending.get(id);
          if (!entry) return;
          // A large reply can keep the probe queued behind it. The RPC id
          // isn't visible until assembly, so only extend probes and history
          // reads, never writes. Even unrelated transfers cannot wait forever.
          const now = performance.now();
          if (waitForFragments && this.lastFragmentAt > started) {
            const remaining = Math.min(this.lastFragmentAt + timeoutMs, started + MAX_TRANSFER_WAIT_MS) - now;
            if (remaining > 0) {
              entry.timer = setTimeout(expire, Math.ceil(remaining));
              return;
            }
          }
          this.pending.delete(id);
          const elapsed = Math.max(timeoutMs, Math.round(now - started));
          entry.reject(new DeliveryUnknownError(`RPC 请求超时 (${method}, ${elapsed}ms)`));
        };
        timer = setTimeout(expire, timeoutMs);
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
          entry.reject(new DeliveryUnknownError(err instanceof Error ? err.message : String(err)));
        }
      }
    });
  }

  private handleBinary(raw: Uint8Array, callbacks: TransportCallbacks): void {
    if (!this.channel) return;
    try {
      const e2eeFrame = this.viaRelay ? unwrapRelayBinary(raw).e2eeFrame : raw;
      const msg = this.channel.decryptJson<HostRpcMessage>(e2eeFrame);
      if (!msg) {
        // Only successfully decrypted partial frames count as progress.
        this.lastFragmentAt = performance.now();
        return;
      }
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
