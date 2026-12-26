import { base64UrlToBytes, bytesToUtf8, formatShortCode, type PairingLinkPayload } from '@pi-go/protocol';
import { relayAddress } from './connectionAddress';

export interface PairingHint {
  code: string;
  relayUrl: string;
  expectedHostSignPub?: string;
}

/** Keep link metadata together in memory. Neither the Relay preference nor
 * the saved binding may change before a successful pairing. */
export function parsePairingLink(hash: string, fallbackRelay: string): PairingHint | null {
  if (!hash.startsWith('#pair=')) return null;
  try {
    const encoded = hash.slice('#pair='.length).trim();
    const payload = JSON.parse(bytesToUtf8(base64UrlToBytes(encoded))) as Partial<PairingLinkPayload>;
    if (payload.v !== undefined && payload.v !== 1) return null;
    if (!payload.code || typeof payload.code !== 'string') return null;
    const relay = payload.relayUrl === undefined ? fallbackRelay : payload.relayUrl;
    const relayUrl = typeof relay === 'string' ? relayAddress(relay) : '';
    if (!relayUrl) return null;
    const key = payload.hostSignPub;
    if (key !== undefined && (typeof key !== 'string' || !key.trim())) return null;
    return {
      code: formatShortCode(payload.code), relayUrl,
      ...(key ? { expectedHostSignPub: key.trim() } : {})
    };
  } catch {
    return null;
  }
}
