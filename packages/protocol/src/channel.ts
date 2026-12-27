import {
  buildFrameAad,
  buildHandshakeTranscript,
  computeSharedSecret,
  decryptAead,
  deriveSessionKeys,
  encryptAead,
  generateEphemeralKeyPair,
  signB64,
  verifyB64,
  type DerivedSessionKeys,
  type EphemeralKeyPair,
  type IdentityKeyPair
} from './crypto.js';
import { base64UrlToBytes, bytesToBase64Url, bytesToUtf8, utf8ToBytes } from './encoding.js';
import { ChunkReassembler, decodeWireFrame, encodeWireFrame, FrameType, splitIntoChunks } from './framing.js';

export type ChannelRole = 'client' | 'host';

export interface HandshakeInitMessage {
  type: 'e2ee_hello';
  connId: string;
  hostId: string;
  deviceId: string;
  clientSignPub: string;
  clientEphPub: string;
  /** Ed25519 signature over `hello|connId|hostId|deviceId|clientEphPub` */
  signature: string;
  /** Optional one-time credential hash when establishing a first-time pair */
  pairCodeHash?: string;
  deviceName?: string;
  platform?: string;
}

export interface HandshakeAckMessage {
  type: 'e2ee_hello_ack';
  connId: string;
  hostId: string;
  hostSignPub: string;
  hostEphPub: string;
  /** Ed25519 signature over full handshake transcript */
  signature: string;
  /** When true, host is waiting for user approval & SAS confirmation */
  pairingPending?: boolean;
}

export function createClientHello(params: {
  connId: string;
  hostId: string;
  identity: IdentityKeyPair;
  pairCodeHash?: string;
  deviceName?: string;
  platform?: string;
}): { hello: HandshakeInitMessage; ephemeral: EphemeralKeyPair } {
  const ephemeral = generateEphemeralKeyPair();
  const clientEphPub = bytesToBase64Url(ephemeral.publicKey);
  const sigPayload = utf8ToBytes(`hello|${params.connId}|${params.hostId}|${params.identity.id}|${clientEphPub}`);
  const signature = signB64(sigPayload, params.identity.privateKey);
  return {
    ephemeral,
    hello: {
      type: 'e2ee_hello',
      connId: params.connId,
      hostId: params.hostId,
      deviceId: params.identity.id,
      clientSignPub: params.identity.publicKey,
      clientEphPub,
      signature,
      pairCodeHash: params.pairCodeHash,
      deviceName: params.deviceName,
      platform: params.platform
    }
  };
}

export function verifyClientHello(hello: HandshakeInitMessage): boolean {
  const sigPayload = utf8ToBytes(`hello|${hello.connId}|${hello.hostId}|${hello.deviceId}|${hello.clientEphPub}`);
  return verifyB64(hello.signature, sigPayload, hello.clientSignPub);
}

export function acceptClientHello(params: {
  hello: HandshakeInitMessage;
  hostIdentity: IdentityKeyPair;
  pairingPending?: boolean;
}): { ack: HandshakeAckMessage; channel: E2EEChannel } {
  if (!verifyClientHello(params.hello)) {
    throw new Error('Invalid client hello Ed25519 signature');
  }
  const hostEph = generateEphemeralKeyPair();
  const clientEphBytes = base64UrlToBytes(params.hello.clientEphPub);
  const transcript = buildHandshakeTranscript({
    connId: params.hello.connId,
    hostId: params.hostIdentity.id,
    deviceId: params.hello.deviceId,
    clientSignPub: params.hello.clientSignPub,
    hostSignPub: params.hostIdentity.publicKey,
    clientEphPub: clientEphBytes,
    hostEphPub: hostEph.publicKey
  });
  const shared = computeSharedSecret(hostEph.privateKey, clientEphBytes);
  const keys = deriveSessionKeys(shared, transcript);
  const signature = signB64(transcript, params.hostIdentity.privateKey);
  const ack: HandshakeAckMessage = {
    type: 'e2ee_hello_ack',
    connId: params.hello.connId,
    hostId: params.hostIdentity.id,
    hostSignPub: params.hostIdentity.publicKey,
    hostEphPub: bytesToBase64Url(hostEph.publicKey),
    signature,
    pairingPending: params.pairingPending
  };
  const channel = new E2EEChannel({
    role: 'host',
    connId: params.hello.connId,
    hostId: params.hostIdentity.id,
    deviceId: params.hello.deviceId,
    keys
  });
  return { ack, channel };
}

export function completeClientHandshake(params: {
  hello: HandshakeInitMessage;
  clientEphemeral: EphemeralKeyPair;
  ack: HandshakeAckMessage;
  /** Pin expected host Ed25519 public key when already known (QR / link / returning device) */
  expectedHostSignPub?: string;
}): E2EEChannel {
  if (params.expectedHostSignPub && params.ack.hostSignPub !== params.expectedHostSignPub) {
    throw new Error('Host public key mismatch (possible MITM)');
  }
  if (params.ack.connId !== params.hello.connId) {
    throw new Error('Handshake connId mismatch');
  }
  const hostEphBytes = base64UrlToBytes(params.ack.hostEphPub);
  const transcript = buildHandshakeTranscript({
    connId: params.hello.connId,
    hostId: params.ack.hostId,
    deviceId: params.hello.deviceId,
    clientSignPub: params.hello.clientSignPub,
    hostSignPub: params.ack.hostSignPub,
    clientEphPub: params.clientEphemeral.publicKey,
    hostEphPub: hostEphBytes
  });
  if (!verifyB64(params.ack.signature, transcript, params.ack.hostSignPub)) {
    throw new Error('Invalid host handshake Ed25519 signature (possible MITM)');
  }
  const shared = computeSharedSecret(params.clientEphemeral.privateKey, hostEphBytes);
  const keys = deriveSessionKeys(shared, transcript);
  return new E2EEChannel({
    role: 'client',
    connId: params.hello.connId,
    hostId: params.ack.hostId,
    deviceId: params.hello.deviceId,
    keys
  });
}

export class E2EEChannel {
  readonly role: ChannelRole;
  readonly connId: string;
  readonly hostId: string;
  readonly deviceId: string;
  readonly sasCode: string;

  private readonly sendKey: Uint8Array;
  private readonly recvKey: Uint8Array;
  private readonly sendSalt: Uint8Array;
  private readonly recvSalt: Uint8Array;

  private sendSeq = 0n;
  private lastRecvSeq = 0n;
  private nextMsgId = 1;
  private readonly reassembler = new ChunkReassembler();

  constructor(params: {
    role: ChannelRole;
    connId: string;
    hostId: string;
    deviceId: string;
    keys: DerivedSessionKeys;
  }) {
    this.role = params.role;
    this.connId = params.connId;
    this.hostId = params.hostId;
    this.deviceId = params.deviceId;
    this.sasCode = params.keys.sasCode;
    if (params.role === 'client') {
      this.sendKey = params.keys.clientToHostKey;
      this.sendSalt = params.keys.clientToHostSalt;
      this.recvKey = params.keys.hostToClientKey;
      this.recvSalt = params.keys.hostToClientSalt;
    } else {
      this.sendKey = params.keys.hostToClientKey;
      this.sendSalt = params.keys.hostToClientSalt;
      this.recvKey = params.keys.clientToHostKey;
      this.recvSalt = params.keys.clientToHostSalt;
    }
  }

  encryptBytes(plaintext: Uint8Array): Uint8Array[] {
    return Array.from(this.encryptFrames(plaintext));
  }

  /** Produce frames on demand so the writer can wait for a previous batch
   * to drain, or stop work when its recipient disconnects. */
  *encryptFrames(plaintext: Uint8Array): Generator<Uint8Array> {
    const chunks = splitIntoChunks(plaintext);
    const msgId = this.nextMsgId++;
    const frameType = chunks.length > 1 ? FrameType.E2EE_CHUNK : FrameType.E2EE_DATA;
    for (const [chunkIndex, chunk] of chunks.entries()) {
      this.sendSeq += 1n;
      const aad = buildFrameAad(this.hostId, this.deviceId, this.connId, this.sendSeq);
      const ciphertext = encryptAead(this.sendKey, this.sendSalt, this.sendSeq, aad, chunk);
      yield encodeWireFrame(
        {
          frameType,
          seq: this.sendSeq,
          msgId,
          chunkIndex,
          chunkTotal: chunks.length
        },
        ciphertext
      );
    }
  }

  encryptJson(payload: unknown): Uint8Array[] {
    return this.encryptBytes(utf8ToBytes(JSON.stringify(payload)));
  }

  decryptFrame(wireFrame: Uint8Array): Uint8Array | null {
    const { header, ciphertext } = decodeWireFrame(wireFrame);
    if (header.seq <= this.lastRecvSeq) {
      throw new Error(`Replay or out-of-order frame rejected: seq=${header.seq} <= ${this.lastRecvSeq}`);
    }
    const aad = buildFrameAad(this.hostId, this.deviceId, this.connId, header.seq);
    const plaintext = decryptAead(this.recvKey, this.recvSalt, header.seq, aad, ciphertext);
    this.lastRecvSeq = header.seq;
    return this.reassembler.push(header.msgId, header.chunkIndex, header.chunkTotal, plaintext);
  }

  decryptJson<T = unknown>(wireFrame: Uint8Array): T | null {
    const bytes = this.decryptFrame(wireFrame);
    if (!bytes) return null;
    return JSON.parse(bytesToUtf8(bytes)) as T;
  }
}
