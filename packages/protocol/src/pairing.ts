import { deriveKeyIdFromB64, hashShortCode } from './crypto.js';
import { base64UrlToBytes, bytesToBase64Url, bytesToUtf8, randomBytes, utf8ToBytes } from './encoding.js';
import type { PairingLinkPayload } from './types.js';
import { normalizeRelayHttpBase, sha256Hex } from './updates.js';

export interface PairingTarget {
  hostId: string;
  hostName: string;
  expectedHostSignPub: string;
  relayUrl: string;
  /** Ephemeral. Never persist this value with the trusted binding. */
  credentialHash: string;
}

export function relayAddress(value: string): string {
  try {
    const raw = value.trim();
    if (!/^(?:https?|wss?):\/\//i.test(raw) || /[?#\\\s\x00-\x1f\x7f]/.test(raw)) return '';
    const url = new URL(raw);
    if (url.username || url.password || url.port === '0' || url.hostname === 'tauri.localhost' ||
        url.hostname === 'ipc.localhost' || /\/ws\/direct\/?$/i.test(url.pathname)) return '';
    return normalizeRelayHttpBase(url.href);
  } catch {
    return '';
  }
}

function linkHash(token: string): string {
  return sha256Hex(utf8ToBytes('pi-go-pair-v2:' + token));
}

/** Only the link holder receives the token. Relay lookup still uses a 32-byte hash. */
export function createPairingLink(
  host: { hostId: string; hostName: string; hostSignPub: string; relayUrl?: string; localPort: number }
) {
  const relayUrl = host.relayUrl?.trim() ? relayAddress(host.relayUrl) : undefined;
  if (relayUrl === '') throw new Error('配对链接的 Relay 地址无效，请检查 PI_GO_PUBLIC_RELAY_URL');
  const base = relayUrl ?? 'http://127.0.0.1:' + host.localPort;
  const token = bytesToBase64Url(randomBytes(24));
  const payload: PairingLinkPayload = {
    v: 2, hostId: host.hostId, hostName: host.hostName, hostSignPub: host.hostSignPub, token,
    ...(relayUrl ? { relayUrl } : { lanUrls: [base] })
  };
  const pairLink = base + '/#pair=' + bytesToBase64Url(utf8ToBytes(JSON.stringify(payload)));
  return { pairLink, credentialHash: linkHash(token) };
}

/** Parse the full URL without navigating to it. Never fall back to a previously
 * configured Relay or follow a different destination hidden inside the fragment. */
export function parsePairingLink(input: string): PairingTarget | null {
  const raw = input.trim();
  if (raw.length > 8192 || !/^https?:\/\//i.test(raw)) return null;
  const split = raw.indexOf('#');
  const base = relayAddress(raw.slice(0, split));
  const encoded = /^#pair=([\w-]+)$/.exec(raw.slice(split))?.[1];
  if (!base || !encoded) return null;
  try {
    const bytes = base64UrlToBytes(encoded);
    if (bytesToBase64Url(bytes) !== encoded) return null;
    const payload = JSON.parse(bytesToUtf8(bytes)) as PairingLinkPayload;
    const { hostSignPub, hostId, hostName } = payload;
    if (typeof hostSignPub !== 'string' || !/^[\w-]{43}$/.test(hostSignPub) ||
        deriveKeyIdFromB64(hostSignPub) !== hostId) return null;
    let credentialHash: string;
    if (payload.v === 2 && typeof payload.token === 'string' && /^[\w-]{32}$/.test(payload.token)) {
      credentialHash = linkHash(payload.token);
    } else if (payload.v === 1 && typeof payload.code === 'string') {
      // Older Hosts embedded an 8-character credential inside the complete link.
      credentialHash = hashShortCode(payload.code);
    } else {
      return null;
    }

    let relayUrl = base;
    if (payload.relayUrl) {
      if (relayAddress(payload.relayUrl) !== base) return null;
    } else {
      // Only an explicit loopback link can select the local direct transport.
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base) ||
          !Array.isArray(payload.lanUrls) || !payload.lanUrls.includes(base)) return null;
      relayUrl = base.replace('http:', 'ws:') + '/ws/direct';
    }
    return {
      hostId, hostName: typeof hostName === 'string' && hostName.trim() ? hostName.trim() : hostId,
      expectedHostSignPub: hostSignPub, relayUrl, credentialHash
    };
  } catch {
    return null;
  }
}
