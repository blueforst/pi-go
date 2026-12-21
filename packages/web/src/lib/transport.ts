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
  type HostRpcMessage,
  type IdentityKeyPair,
  type RelayServerToClientMessage
} from '@pi-go/protocol';

export interface TransportCallbacks {
  onPresence?: (onlineHostIds: string[]) => void;
  onHostPresence?: (hostId: string, online: boolean) => void;
  onSasReady?: (sasCode: string, hostId: string) => void;
  onConnected?: (hostId: string) => void;
  onEvent?: (msg: HostRpcMessage) => void;
  onError?: (message: string) => void;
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
  private readonly pending = new Map<string, { resolve: (data: unknown) => void; reject: (err: Error) => void }>();

  get isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.channel);
  }

  disconnect(): void {
    this.ws?.close();
    this.ws = null;
    this.channel = null;
    for (const [, p] of this.pending) p.reject(new Error('Disconnected'));
    this.pending.clear();
  }

  async pairViaShortCode(params: {
    relayUrl: string;
    code: string;
    identity: IdentityKeyPair;
    deviceName: string;
    platform: string;
    callbacks: TransportCallbacks;
  }): Promise<void> {
    this.disconnect();
    this.viaRelay = true;
    const wsBase = params.relayUrl.replace(/^http(s?):/, 'ws$1:').replace(/\/+$/, '');
    const ws = new WebSocket(`${wsBase}/ws/client`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const connId = `c-${bytesToBase64Url(randomBytes(6))}`;
    this.connId = connId;
    const codeHash = hashShortCode(params.code);
    const { hello, ephemeral } = createClientHello({
      connId,
      hostId: 'pending-pair',
      identity: params.identity,
      pairCodeHash: codeHash,
      deviceName: params.deviceName,
      platform: params.platform
    });

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'client_pair_lookup', connId, codeHash, hello }));
    };

    let connectedFired = false;
    const fireConnected = (hid: string) => {
      if (connectedFired) return;
      connectedFired = true;
      params.callbacks.onConnected?.(hid);
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data), params.callbacks);
        return;
      }
      const msg = JSON.parse(String(ev.data)) as RelayServerToClientMessage;
      if (msg.type === 'relay_error') {
        params.callbacks.onError?.(msg.message);
      } else if (msg.type === 'relay_signal' && msg.connId === connId) {
        if (msg.payload.type === 'e2ee_hello_ack') {
          const ch = completeClientHandshake({ hello, clientEphemeral: ephemeral, ack: msg.payload });
          this.channel = ch;
          if (msg.payload.pairingPending) {
            params.callbacks.onSasReady?.(ch.sasCode, ch.hostId);
          } else {
            fireConnected(ch.hostId);
          }
        } else if (msg.payload.type === 'pair_approved' && this.channel) {
          fireConnected(this.channel.hostId);
        } else if (msg.payload.type === 'pair_rejected') {
          params.callbacks.onError?.(msg.payload.reason || '配对请求被拒绝');
          this.disconnect();
        }
      } else if (msg.type === 'peer_disconnected' && msg.connId === connId) {
        params.callbacks.onError?.('宿主机已断开连接或设备已被吊销');
        this.disconnect();
      }
    };

    ws.onerror = () => {
      params.callbacks.onError?.('无法连接中继服务器，请确认自托管 Relay 地址可达');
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
    this.disconnect();
    this.viaRelay = true;
    const wsBase = params.relayUrl.replace(/^http(s?):/, 'ws$1:').replace(/\/+$/, '');
    const ws = new WebSocket(`${wsBase}/ws/client`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const connId = `c-${bytesToBase64Url(randomBytes(6))}`;
    this.connId = connId;
    const { hello, ephemeral } = createClientHello({
      connId,
      hostId: params.hostId,
      identity: params.identity
    });

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'client_presence_init',
          clientPubKey: params.identity.publicKey,
          hostIds: params.watchedHostIds
        })
      );
    };

    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.handleBinary(new Uint8Array(ev.data), params.callbacks);
        return;
      }
      const msg = JSON.parse(String(ev.data)) as RelayServerToClientMessage;
      if (msg.type === 'presence_challenge') {
        const sig = signB64(
          utf8ToBytes(`pigo-presence-v1|${msg.nonce}|${params.identity.publicKey}`),
          params.identity.privateKey
        );
        ws.send(JSON.stringify({ type: 'client_presence_auth', signature: sig }));
      } else if (msg.type === 'presence_snapshot') {
        params.callbacks.onPresence?.(msg.onlineHostIds);
        if (msg.onlineHostIds.includes(params.hostId)) {
          ws.send(JSON.stringify({ type: 'client_connect_host', connId, hostId: params.hostId, hello }));
        }
      } else if (msg.type === 'host_presence') {
        params.callbacks.onHostPresence?.(msg.hostId, msg.online);
      } else if (msg.type === 'relay_signal' && msg.connId === connId && msg.payload.type === 'e2ee_hello_ack') {
        this.channel = completeClientHandshake({
          hello,
          clientEphemeral: ephemeral,
          ack: msg.payload,
          expectedHostSignPub: params.expectedHostSignPub
        });
        params.callbacks.onConnected?.(this.channel.hostId);
      } else if (msg.type === 'peer_disconnected' && msg.connId === connId) {
        params.callbacks.onError?.('宿主机已断开连接或设备已被吊销');
        this.disconnect();
      } else if (msg.type === 'relay_error') {
        params.callbacks.onError?.(msg.message);
      }
    };
  }

  async rpc<T = unknown>(req: ClientRpcRequest extends infer U ? (U extends ClientRpcRequest ? Omit<U, 'id'> : never) : never): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.channel) {
      throw new Error('Not connected to a host');
    }
    const id = `r-${this.rpcSeq++}`;
    const full = { ...req, id } as ClientRpcRequest;
    const frames = this.channel.encryptJson(full);
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (d: unknown) => void, reject });
      for (const f of frames) {
        const wire = this.viaRelay ? wrapRelayBinary(this.connId, f) : f;
        this.ws!.send(wire);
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
