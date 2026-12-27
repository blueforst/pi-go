import { describe, expect, it, vi } from 'vitest';
import {
  acceptClientHello,
  ChunkReassembler,
  compareSemver,
  completeClientHandshake,
  createClientHello,
  decryptMigrationBundle,
  encryptMigrationBundle,
  formatShortCode,
  generateIdentityKeyPair,
  generateShortCode,
  hashShortCode,
  isIdentityKeyPair,
  isNewerVersion,
  MAX_WIRE_FRAME_BYTES,
  normalizeRelayHttpBase,
  normalizeShortCode,
  resolveRelayUpdateUrl,
  sha256Hex,
  signUpdateManifest,
  unwrapRelayBinary,
  utf8ToBytes,
  verifyUpdateManifest,
  wrapRelayBinary
} from '../index.js';

describe('@pi-go/protocol E2EE & framing', () => {
  it('recognizes persisted identities and rejects incomplete or mixed device records', () => {
    const first = generateIdentityKeyPair();
    const second = generateIdentityKeyPair();
    expect(isIdentityKeyPair(JSON.parse(JSON.stringify({ ...first, version: 1 })))).toBe(true);
    for (const field of ['id', 'publicKey', 'privateKey'] as const) {
      expect(isIdentityKeyPair({ ...first, [field]: undefined })).toBe(false);
      expect(isIdentityKeyPair({ ...first, [field]: second[field] })).toBe(false);
    }
    expect(isIdentityKeyPair({ ...first, privateKey: '!'.repeat(43) })).toBe(false);
  });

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

  it('keeps progressing transfers across the idle limit and reclaims abandoned parts on small messages', () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const reader = new ChunkReassembler(30_000);
    const data = Uint8Array.of(1);
    try {
      expect(reader.push(1, 0, 3, data)).toBeNull();
      expect(reader.push(2, 0, 3, data)).toBeNull();
      now += 20_000;
      expect(reader.push(1, 1, 3, Uint8Array.of(2))).toBeNull();
      expect(reader.push(2, 0, 3, data)).toBeNull(); // duplicate
      now += 20_000;
      expect(reader.push(3, 0, 1, data)).toBe(data);
      expect(reader['pending'].has(2)).toBe(false);
      expect(reader.push(1, 2, 3, Uint8Array.of(3))).toEqual(Uint8Array.of(1, 2, 3));
      expect(reader['pending'].size).toBe(0);
    } finally {
      clock.mockRestore();
    }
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

  it('signs and verifies update manifests with Ed25519 and rejects tampering or untrusted keys', () => {
    const signer = generateIdentityKeyPair();
    const attacker = generateIdentityKeyPair();
    const body = utf8ToBytes('host-bundle-bytes');
    const signed = signUpdateManifest(
      {
        schemaVersion: 1,
        target: 'host',
        version: '0.2.0',
        buildId: 'abc1234',
        publishedAt: '2026-12-23T12:00:00.000Z',
        notes: 'Host auto-update release',
        artifact: {
          url: '/updates/host/pi-go-host-0.2.0.tar.gz',
          sha256: sha256Hex(body),
          size: body.byteLength
        }
      },
      signer
    );

    const ok = verifyUpdateManifest(signed, [signer.publicKey], 'host');
    expect(ok.ok).toBe(true);

    // Rejects tampered payload
    const tampered = {
      ...signed,
      payload: { ...signed.payload, version: '9.9.9' }
    };
    const tamperedRes = verifyUpdateManifest(tampered, [signer.publicKey], 'host');
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) expect(tamperedRes.code).toBe('INVALID_SIGNATURE');

    // Rejects wrong target
    const wrongTarget = verifyUpdateManifest(signed, [signer.publicKey], 'desktop');
    expect(wrongTarget.ok).toBe(false);
    if (!wrongTarget.ok) expect(wrongTarget.code).toBe('TARGET_MISMATCH');

    // Rejects untrusted key and empty key list
    const untrusted = verifyUpdateManifest(signed, [attacker.publicKey], 'host');
    expect(untrusted.ok).toBe(false);
    if (!untrusted.ok) expect(untrusted.code).toBe('UNTRUSTED_KEY');

    const noKeys = verifyUpdateManifest(signed, [], 'host');
    expect(noKeys.ok).toBe(false);
    if (!noKeys.ok) expect(noKeys.code).toBe('NO_TRUSTED_KEYS');
  });

  it('compares semver/buildId and resolves Relay update URLs across subpath proxies', () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBe(1);
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1);
    expect(compareSemver('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1);
    expect(isNewerVersion('0.1.1', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0', 'build-2', 'build-1')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0', 'build-1', 'build-1')).toBe(false);
    expect(isNewerVersion('0.0.9', '0.1.0', 'build-2', 'build-1')).toBe(false);

    expect(normalizeRelayHttpBase('wss://43.133.239.138/pi-go/ws/host')).toBe('https://43.133.239.138/pi-go');
    expect(resolveRelayUpdateUrl('https://43.133.239.138/pi-go/', '/updates/host/a.tar.gz')).toBe(
      'https://43.133.239.138/pi-go/updates/host/a.tar.gz'
    );
    expect(resolveRelayUpdateUrl('ws://relay:8787', '/updates/host/a.tar.gz')).toBe(
      'http://relay:8787/updates/host/a.tar.gz'
    );
    expect(resolveRelayUpdateUrl('https://43.133.239.138/pi-go', 'https://r2.example.com/a.tar.gz')).toBe(
      'https://r2.example.com/a.tar.gz'
    );
  });

  it('strictly validates Pi coding agent package specs against allowlist', async () => {
    const { extractPiPackageName, isValidPiPackageSpec } = await import('../index.js');
    expect(isValidPiPackageSpec('@earendil-works/pi-coding-agent')).toBe(true);
    expect(isValidPiPackageSpec('@earendil-works/pi-coding-agent@latest')).toBe(true);
    expect(isValidPiPackageSpec('@earendil-works/pi-coding-agent@1.11.0')).toBe(true);
    expect(isValidPiPackageSpec('@mariozechner/pi-coding-agent@0.73.1')).toBe(true);
    expect(isValidPiPackageSpec('@evil/pkg')).toBe(false);
    expect(isValidPiPackageSpec('@earendil-works/pi-coding-agent@latest; rm -rf /')).toBe(false);
    expect(extractPiPackageName('@mariozechner/pi-coding-agent@0.73.1')).toBe('@mariozechner/pi-coding-agent');
  });

  it('signs the iOS link separately from artifacts, rejects malformed update metadata', async () => {
    const { createRelayManifest, validateRelayTrustedManifest } = await import('../index.js');
    const payload = {
      schemaVersion: 1, target: 'mobile', version: '0.2.0', buildId: 'one',
      publishedAt: '2026-12-23T12:00:00.000Z', iosStoreUrl: 'https://testflight.apple.com/join/Example',
      artifact: { url: '/updates/mobile/ui.zip', size: 20, sha256: 'a'.repeat(64) }
    } as const;
    const signer = generateIdentityKeyPair();
    const signed = signUpdateManifest(payload, signer);
    expect(verifyUpdateManifest(signed, [signer.publicKey], 'mobile').ok).toBe(true);
    expect(verifyUpdateManifest({ ...signed, payload: { ...payload, iosStoreUrl: 'https://example.com' } },
      [signer.publicKey], 'mobile').ok).toBe(false);
    for (const invalid of [
      { target: 'desktop' }, { minNativeVersion: 1 }, { notes: { text: 'new' } },
      { platforms: { 'ios-store': { ...payload.artifact, size: 0 } } },
      ...['http://store.test', 'https://name@store.test', '/store', 'javascript:void(0)'].map(iosStoreUrl => ({ iosStoreUrl }))
    ]) {
      expect(validateRelayTrustedManifest({ ...createRelayManifest(payload), payload: { ...payload, ...invalid } }).ok).toBe(false);
    }
  });

  it('validates Relay-trusted manifests while keeping verifyUpdateManifest strictly signed-only', async () => {
    const { createRelayManifest, validateRelayTrustedManifest } = await import('../index.js');
    const relayManifest = createRelayManifest({
      schemaVersion: 1,
      target: 'host',
      version: '0.3.0',
      buildId: 'hub-1',
      publishedAt: '2026-12-23T12:00:00.000Z',
      artifact: {
        url: '/updates/host/pi-go-host-0.3.0.tar.gz',
        sha256: 'b'.repeat(64),
        size: 2048
      }
    });

    const ok = validateRelayTrustedManifest(relayManifest, 'host');
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.signed).toBe(false);
      expect(ok.manifest.payload.version).toBe('0.3.0');
    }

    const wrongTarget = validateRelayTrustedManifest(relayManifest, 'desktop');
    expect(wrongTarget.ok).toBe(false);

    // Strict verifier still rejects unsigned manifests
    const signer = generateIdentityKeyPair();
    const strict = verifyUpdateManifest(relayManifest, [signer.publicKey], 'host');
    expect(strict.ok).toBe(false);
  });
});
