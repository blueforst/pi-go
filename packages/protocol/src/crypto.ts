import { ed25519, x25519 } from '@noble/curves/ed25519';
import { gcm } from '@noble/ciphers/aes';
import { sha256 } from '@noble/hashes/sha256';
import { hkdf } from '@noble/hashes/hkdf';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  bytesToUtf8,
  concatBytes,
  normalizeShortCode,
  randomBytes,
  utf8ToBytes
} from './encoding.js';

export interface IdentityKeyPair {
  /** Base64url-encoded 32-byte Ed25519 public key */
  publicKey: string;
  /** Base64url-encoded 32-byte Ed25519 secret key */
  privateKey: string;
  /** Deterministic ID = base64url(SHA-256(publicKey)[0..16]) */
  id: string;
}

export interface EphemeralKeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

export interface DerivedSessionKeys {
  /** AES-256-GCM key for Client -> Host direction */
  clientToHostKey: Uint8Array;
  /** AES-256-GCM key for Host -> Client direction */
  hostToClientKey: Uint8Array;
  /** 4-byte nonce salt for Client -> Host direction */
  clientToHostSalt: Uint8Array;
  /** 4-byte nonce salt for Host -> Client direction */
  hostToClientSalt: Uint8Array;
  /** 4-digit human-verifiable SAS fingerprint (e.g. "4829") */
  sasCode: string;
}

export function deriveKeyId(publicKeyBytes: Uint8Array): string {
  return bytesToBase64Url(sha256(publicKeyBytes).slice(0, 16));
}

export function deriveKeyIdFromB64(publicKeyB64: string): string {
  return deriveKeyId(base64UrlToBytes(publicKeyB64));
}

export function generateIdentityKeyPair(): IdentityKeyPair {
  const priv = ed25519.utils.randomPrivateKey();
  const pub = ed25519.getPublicKey(priv);
  return {
    publicKey: bytesToBase64Url(pub),
    privateKey: bytesToBase64Url(priv),
    id: deriveKeyId(pub)
  };
}

/** Check that a persisted identity still describes one complete device. */
export function isIdentityKeyPair(value: unknown): value is IdentityKeyPair {
  if (!value || typeof value !== 'object') return false;
  const { id, publicKey, privateKey } = value as Partial<IdentityKeyPair>;
  if (typeof id !== 'string' || typeof publicKey !== 'string' || typeof privateKey !== 'string' ||
      id.length !== 22 || publicKey.length !== 43 || privateKey.length !== 43) return false;
  try {
    const bytes = base64UrlToBytes(privateKey);
    if (bytes.length !== 32 || bytesToBase64Url(bytes) !== privateKey) return false;
    const pub = ed25519.getPublicKey(bytes);
    return publicKey === bytesToBase64Url(pub) && id === deriveKeyId(pub);
  } catch {
    return false;
  }
}

export function signBytes(message: Uint8Array, privateKeyB64: string): Uint8Array {
  return ed25519.sign(message, base64UrlToBytes(privateKeyB64));
}

export function signB64(message: Uint8Array, privateKeyB64: string): string {
  return bytesToBase64Url(signBytes(message, privateKeyB64));
}

export function verifyBytes(signature: Uint8Array, message: Uint8Array, publicKeyB64: string): boolean {
  try {
    return ed25519.verify(signature, message, base64UrlToBytes(publicKeyB64));
  } catch {
    return false;
  }
}

export function verifyB64(signatureB64: string, message: Uint8Array, publicKeyB64: string): boolean {
  try {
    return verifyBytes(base64UrlToBytes(signatureB64), message, publicKeyB64);
  } catch {
    return false;
  }
}

export function generateEphemeralKeyPair(): EphemeralKeyPair {
  const privateKey = x25519.utils.randomPrivateKey();
  const publicKey = x25519.getPublicKey(privateKey);
  return { publicKey, privateKey };
}

export function computeSharedSecret(myPrivateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  return x25519.getSharedSecret(myPrivateKey, peerPublicKey);
}

/**
 * Derive directional AES-256-GCM keys, 4-byte nonce salts, and 4-digit SAS code
 * bound to the full handshake transcript (prevents MITM & key-confusion attacks).
 */
export function deriveSessionKeys(sharedSecret: Uint8Array, transcript: Uint8Array): DerivedSessionKeys {
  const salt = sha256(transcript);
  const info = utf8ToBytes('pi-go-e2ee-v1');
  // 32 (c2h) + 32 (h2c) + 4 (c2hSalt) + 4 (h2cSalt) + 4 (sas) = 76 bytes
  const okm = hkdf(sha256, sharedSecret, salt, info, 76);
  const sasRaw =
    ((okm[72]! << 24) | (okm[73]! << 16) | (okm[74]! << 8) | okm[75]!) >>> 0;
  const sasCode = String(sasRaw % 10000).padStart(4, '0');
  return {
    clientToHostKey: okm.slice(0, 32),
    hostToClientKey: okm.slice(32, 64),
    clientToHostSalt: okm.slice(64, 68),
    hostToClientSalt: okm.slice(68, 72),
    sasCode
  };
}

export function hashShortCode(code: string): string {
  const normalized = normalizeShortCode(code);
  return bytesToHex(sha256(utf8ToBytes(`pi-go-pair-v1:${normalized}`)));
}

export function buildNonce(dirSalt: Uint8Array, seq: bigint): Uint8Array {
  if (dirSalt.length !== 4) {
    throw new Error('Direction salt must be 4 bytes');
  }
  const nonce = new Uint8Array(12);
  nonce.set(dirSalt, 0);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  view.setBigUint64(4, seq, false);
  return nonce;
}

export function buildFrameAad(hostId: string, deviceId: string, connId: string, seq: bigint): Uint8Array {
  return utf8ToBytes(`pigo1|${hostId}|${deviceId}|${connId}|${seq.toString()}`);
}

export function encryptAead(
  key: Uint8Array,
  dirSalt: Uint8Array,
  seq: bigint,
  aad: Uint8Array,
  plaintext: Uint8Array
): Uint8Array {
  const nonce = buildNonce(dirSalt, seq);
  return gcm(key, nonce, aad).encrypt(plaintext);
}

export function decryptAead(
  key: Uint8Array,
  dirSalt: Uint8Array,
  seq: bigint,
  aad: Uint8Array,
  ciphertext: Uint8Array
): Uint8Array {
  const nonce = buildNonce(dirSalt, seq);
  return gcm(key, nonce, aad).decrypt(ciphertext);
}

export interface EncryptedMigrationBundle {
  version: 1;
  salt: string;
  nonce: string;
  ciphertext: string;
}

export function encryptMigrationBundle(payload: unknown, passphrase: string): EncryptedMigrationBundle {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = pbkdf2(sha256, utf8ToBytes(passphrase), salt, { c: 100_000, dkLen: 32 });
  const aad = utf8ToBytes('pi-go-hosts-bundle-v1');
  const plaintext = utf8ToBytes(JSON.stringify(payload));
  const ciphertext = gcm(key, nonce, aad).encrypt(plaintext);
  return {
    version: 1,
    salt: bytesToBase64Url(salt),
    nonce: bytesToBase64Url(nonce),
    ciphertext: bytesToBase64Url(ciphertext)
  };
}

export function decryptMigrationBundle<T>(bundle: EncryptedMigrationBundle, passphrase: string): T {
  if (bundle.version !== 1) {
    throw new Error(`Unsupported migration bundle version: ${bundle.version}`);
  }
  const salt = base64UrlToBytes(bundle.salt);
  const nonce = base64UrlToBytes(bundle.nonce);
  const ciphertext = base64UrlToBytes(bundle.ciphertext);
  const key = pbkdf2(sha256, utf8ToBytes(passphrase), salt, { c: 100_000, dkLen: 32 });
  const aad = utf8ToBytes('pi-go-hosts-bundle-v1');
  const plaintext = gcm(key, nonce, aad).decrypt(ciphertext);
  return JSON.parse(bytesToUtf8(plaintext)) as T;
}

export function buildHandshakeTranscript(params: {
  connId: string;
  hostId: string;
  deviceId: string;
  clientSignPub: string;
  hostSignPub: string;
  clientEphPub: Uint8Array;
  hostEphPub: Uint8Array;
}): Uint8Array {
  return concatBytes(
    utf8ToBytes(`pigo-hs-v1|${params.connId}|${params.hostId}|${params.deviceId}|${params.clientSignPub}|${params.hostSignPub}|`),
    params.clientEphPub,
    params.hostEphPub
  );
}
