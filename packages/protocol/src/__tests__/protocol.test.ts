import { describe, expect, it } from 'vitest';
import {
  acceptClientHello,
  completeClientHandshake,
  createClientHello,
  decryptMigrationBundle,
  encryptMigrationBundle,
  formatShortCode,
  generateIdentityKeyPair,
  generateShortCode,
  hashShortCode,
  MAX_WIRE_FRAME_BYTES,
  normalizeShortCode,
  unwrapRelayBinary,
  wrapRelayBinary
} from '../index.js';

describe('@pi-go/protocol E2EE & framing', () => {
  it('performs authenticated X25519+Ed25519 handshake with matching 4-digit SAS', () => {
    const client = generateIdentityKeyPair();
    const host = generateIdentityKeyPair();
    const { hello, ephemeral } = createClientHello({
      connId: 'conn-1',
      hostId: host.id,
      identity: client,
      deviceName: 'iPad Air',
      platform: 'web'
    });
    const { ack, channel: hostCh } = acceptClientHello({ hello, hostIdentity: host });
    const clientCh = completeClientHandshake({
      hello,
      clientEphemeral: ephemeral,
      ack,
      expectedHostSignPub: host.publicKey
    });

    expect(clientCh.sasCode).toMatch(/^\d{4}$/);
    expect(clientCh.sasCode).toBe(hostCh.sasCode);

    const frames = clientCh.encryptJson({ id: '1', method: 'host.info' });
    expect(frames).toHaveLength(1);
    const decrypted = hostCh.decryptJson<{ id: string; method: string }>(frames[0]!);
    expect(decrypted).toEqual({ id: '1', method: 'host.info' });

    const replyFrames = hostCh.encryptJson({ type: 'rpc_response', id: '1', ok: true, data: { name: 'macbook' } });
    expect(clientCh.decryptJson(replyFrames[0]!)).toEqual({
      type: 'rpc_response',
      id: '1',
      ok: true,
      data: { name: 'macbook' }
    });
  });

  it('rejects MITM host public key mismatch and replayed frames', () => {
    const client = generateIdentityKeyPair();
    const host = generateIdentityKeyPair();
    const attacker = generateIdentityKeyPair();
    const { hello, ephemeral } = createClientHello({
      connId: 'conn-2',
      hostId: host.id,
      identity: client
    });
    const { ack: evilAck } = acceptClientHello({ hello, hostIdentity: attacker });
    expect(() =>
      completeClientHandshake({
        hello,
        clientEphemeral: ephemeral,
        ack: evilAck,
        expectedHostSignPub: host.publicKey
      })
    ).toThrow(/mismatch/i);

    const { ack, channel: hostCh } = acceptClientHello({ hello, hostIdentity: host });
    const clientCh = completeClientHandshake({ hello, clientEphemeral: ephemeral, ack });
    const [frame] = clientCh.encryptJson({ hello: 'world' });
    expect(hostCh.decryptJson(frame!)).toEqual({ hello: 'world' });
    expect(() => hostCh.decryptJson(frame!)).toThrow(/Replay/i);
  });

  it('automatically chunks and reassembles payloads larger than 240KB under 256KB per wire frame', () => {
    const client = generateIdentityKeyPair();
    const host = generateIdentityKeyPair();
    const { hello, ephemeral } = createClientHello({ connId: 'conn-big', hostId: host.id, identity: client });
    const { ack, channel: hostCh } = acceptClientHello({ hello, hostIdentity: host });
    const clientCh = completeClientHandshake({ hello, clientEphemeral: ephemeral, ack });

    const bigText = 'A'.repeat(600_000);
    const frames = clientCh.encryptJson({ diff: bigText });
    expect(frames.length).toBeGreaterThanOrEqual(3);
    for (const f of frames) {
      expect(f.byteLength).toBeLessThanOrEqual(MAX_WIRE_FRAME_BYTES);
    }

    let assembled: { diff: string } | null = null;
    for (const f of frames) {
      assembled = hostCh.decryptJson<{ diff: string }>(f);
    }
    expect(assembled?.diff.length).toBe(600_000);
  });

  it('generates and hashes Crockford Base32 8-char short codes consistently', () => {
    const code = generateShortCode();
    expect(code).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}$/);
    expect(normalizeShortCode(code.toLowerCase().replace('-', ' '))).toBe(code.replace('-', ''));
    expect(formatShortCode(code.replace('-', ''))).toBe(code);
    expect(hashShortCode(code)).toBe(hashShortCode(code.toLowerCase()));
  });

  it('wraps and unwraps binary relay envelopes and encrypts .pigo-hosts bundles', () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const wrapped = wrapRelayBinary('conn-xyz', payload);
    const unwrapped = unwrapRelayBinary(wrapped);
    expect(unwrapped.connId).toBe('conn-xyz');
    expect(Array.from(unwrapped.e2eeFrame)).toEqual([1, 2, 3, 4, 5]);

    const bundle = encryptMigrationBundle({ hosts: [{ id: 'h1', name: 'Linux' }] }, 's3cr3t-pass');
    expect(decryptMigrationBundle<{ hosts: Array<{ id: string }> }>(bundle, 's3cr3t-pass')).toEqual({
      hosts: [{ id: 'h1', name: 'Linux' }]
    });
    expect(() => decryptMigrationBundle(bundle, 'wrong-pass')).toThrow();
  });
});
