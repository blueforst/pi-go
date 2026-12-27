import { describe, expect, it } from 'vitest';
import { generateIdentityKeyPair, hashShortCode } from '../crypto.js';
import { bytesToBase64Url, utf8ToBytes } from '../encoding.js';
import { createPairingLink, parsePairingLink } from '../pairing.js';

const { id: hostId, publicKey: hostSignPub } = generateIdentityKeyPair();
const host = { hostId, hostName: '开发机', hostSignPub, localPort: 7788 };
const relayUrl = 'https://relay.example/pi-go';
const legacy = { v: 1, hostId, hostSignPub, hostName: host.hostName, relayUrl, code: 'ABCD-2345' };
const encode = (payload: unknown, base = relayUrl) =>
  base + '/#pair=' + bytesToBase64Url(utf8ToBytes(JSON.stringify(payload)));

describe('Host pairing links', () => {
  it('issues unique opaque links, pins the Host and keeps the reverse proxy prefix', () => {
    const link = createPairingLink({ ...host, relayUrl: 'wss://RELAY.example/pi-go/ws/host/' });
    const url = new URL(link.pairLink);
    expect(url.pathname).toBe('/pi-go/');
    expect(url.search).toBe('');
    const payload = JSON.parse(Buffer.from(url.hash.slice(6), 'base64url').toString());
    expect(payload).not.toHaveProperty('code');
    expect(payload.token).toMatch(/^[\w-]{32}$/);
    expect(link.credentialHash).toMatch(/^[a-f0-9]{64}$/);
    expect(createPairingLink({ ...host, relayUrl }).credentialHash).not.toBe(link.credentialHash);
    expect(parsePairingLink('  ' + link.pairLink + '\n')).toEqual({
      hostId, hostName: host.hostName, expectedHostSignPub: hostSignPub, relayUrl,
      credentialHash: link.credentialHash
    });
  });

  it('accepts a complete legacy Host link, never a standalone code', () => {
    const old = encode({ ...legacy, relayUrl: 'wss://relay.example/pi-go/ws/host/', lanUrls: ['http://127.0.0.1:7788'] });
    expect(parsePairingLink(old)).toMatchObject({
      expectedHostSignPub: hostSignPub, relayUrl, credentialHash: hashShortCode(legacy.code)
    });
    for (const raw of [legacy.code, relayUrl, new URL(old).hash, old.toUpperCase(), old + '!', old + '#extra',
      relayUrl + '/#pair=bogus', relayUrl + '/#pair=' + '0'.repeat(9000)]) {
      expect(parsePairingLink(raw)).toBeNull();
    }
  });

  it('only permits a direct connection when a loopback Host explicitly advertises it', () => {
    const link = createPairingLink(host);
    expect(parsePairingLink(link.pairLink)?.relayUrl).toBe('ws://127.0.0.1:7788/ws/direct');
    const local = 'http://127.0.0.1:7788';
    expect(parsePairingLink(encode({ ...legacy, relayUrl: local, lanUrls: [local] }, local))?.relayUrl).toBe(local);
    expect(parsePairingLink(encode({ ...legacy, relayUrl: '', lanUrls: [local] }, local))?.relayUrl)
      .toBe('ws://127.0.0.1:7788/ws/direct');
    expect(parsePairingLink(encode({ ...legacy, relayUrl: '', lanUrls: [relayUrl] }))).toBeNull();
    expect(parsePairingLink(encode({ ...legacy, relayUrl: '', lanUrls: ['http://127.0.0.1:8888'] }, local))).toBeNull();
  });

  it('rejects missing or conflicting pins, misleading addresses, unsupported versions and invalid credentials', () => {
    for (const bad of [{ v: 3 }, { code: 'bad' }, { v: 2, token: 'too short' }, { relayUrl: [] }, { hostId: null },
      { relayUrl: 'https://other.test' }, { hostSignPub: generateIdentityKeyPair().publicKey },
      { hostSignPub: undefined }, { hostSignPub: [] }, { relayUrl: relayUrl + '/other' }]) {
      expect(parsePairingLink(encode({ ...legacy, ...bad }))).toBeNull();
    }
    for (const bad of ['https://other.test', 'http://tauri.localhost', 'https://name:pw@relay.example/pi-go',
      relayUrl + '?token=secret', 'file:///etc/passwd', 'javascript:void(0)', 'ws://relay.example/pi-go']) {
      expect(parsePairingLink(encode(legacy, bad))).toBeNull();
    }
    expect(() => createPairingLink({ ...host, relayUrl: 'https://user:pw@relay.test' })).toThrow('Relay');
  });
});
