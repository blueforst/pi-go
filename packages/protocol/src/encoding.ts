const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8ToBytes(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  // Modern browsers can encode a view directly, without building a binary
  // string and replacing characters in the result for every upload chunk.
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') {
    return bytes.toBase64({ alphabet: 'base64url', omitPadding: true });
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = typeof btoa === 'function'
    ? btoa(binary)
    : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  if (typeof atob === 'function') {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Crockford Base32 alphabet (32 unambiguous chars; excludes 0/O/1/I/L).
 * 8 chars = 40 bits of entropy for 60s rolling pairing short codes.
 */
export const CROCKFORD_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_MAP: Record<string, string> = {
  O: '0',
  I: '1',
  L: '1'
};

export function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
    return buf;
  }
  throw new Error('Secure random generator unavailable in this runtime');
}

export function generateShortCode(): string {
  // Use rejection-free sampling from 32-char alphabet (256 % 32 === 0 -> 30-char alphabet uses rejection)
  const chars: string[] = [];
  const alphabet = CROCKFORD_ALPHABET;
  const maxValid = Math.floor(256 / alphabet.length) * alphabet.length;
  while (chars.length < 8) {
    const sample = randomBytes(16);
    for (let i = 0; i < sample.length && chars.length < 8; i++) {
      const v = sample[i]!;
      if (v < maxValid) {
        chars.push(alphabet[v % alphabet.length]!);
      }
    }
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

export function normalizeShortCode(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .split('')
    .map((c) => CROCKFORD_MAP[c] ?? c)
    .join('');
  if (cleaned.length !== 8) {
    throw new Error('Pairing code must be 8 characters');
  }
  for (const ch of cleaned) {
    if (!CROCKFORD_ALPHABET.includes(ch)) {
      throw new Error(`Invalid character in pairing code: ${ch}`);
    }
  }
  return cleaned;
}

export function formatShortCode(normalized: string): string {
  const clean = normalizeShortCode(normalized);
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
}
