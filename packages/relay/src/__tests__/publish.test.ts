import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRelayManifest, MAX_UPDATE_MANIFEST_BYTES, sha256Hex } from '@pi-go/protocol';
import { PiGoRelayServer } from '../server.js';
import { MAX_UPLOAD_ARTIFACT_BYTES, prunePartialUploads } from '../artifact-storage.js';

const headers = { 'x-relay-secret': 'local-testing' };
const zip = Buffer.from('android and ios web package');

function manifest(name: string, bytes = zip) {
  const artifact = { url: '/updates/mobile/' + name + '.zip', size: bytes.length, sha256: sha256Hex(bytes) };
  return createRelayManifest({
    schemaVersion: 1, version: '0.2.0', buildId: name, publishedAt: '2026-12-23T12:10:00.000Z',
    target: 'mobile', artifact, platforms: { 'web-bundle': artifact }
  });
}

describe('Relay publication during active connections', () => {
  let relay: PiGoRelayServer;
  let dir: string;
  let folder: string;
  let route: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-publish-'));
    folder = path.join(dir, 'mobile');
    fs.mkdirSync(folder);
    relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: headers['x-relay-secret'],
      updatesDir: dir, updatePollMs: 0 });
    route = 'http://127.0.0.1:' + (await relay.start()).port + '/api/hub/publish/mobile/';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await relay.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const put = (name: string, body: Buffer | string, sha256?: string) => fetch(route + name, {
    method: 'PUT', headers: { ...headers, ...(sha256 && { 'x-sha256': sha256 }) }, body
  });
  const publish = async (name: string) => {
    expect((await put(name + '.zip', zip)).status).toBe(200);
    expect((await put('manifest.json', JSON.stringify(manifest(name)))).status).toBe(200);
  };

  it('keeps a partial upload private and drops it after client disconnect', async () => {
    const req = http.request(route + 'new.zip', { method: 'PUT', headers });
    req.on('error', () => {});
    try {
      req.write(Buffer.alloc(256 * 1024, 1));
      await vi.waitFor(() => {
        const files = fs.readdirSync(folder);
        expect(files).toHaveLength(1);
        expect(files[0]).toMatch(/^\./);
        expect(fs.statSync(path.join(folder, files[0]!)).size).toBeGreaterThan(0);
      });
      expect(fs.existsSync(path.join(folder, 'new.zip'))).toBe(false);
    } finally {
      req.destroy();
    }
    await vi.waitFor(() => expect(fs.readdirSync(folder)).toEqual([]));
  });

  it('does not replace an artifact on checksum failure or leave temp files behind', async () => {
    expect((await put('one.zip', zip)).status).toBe(200);
    expect((await put('one.zip', 'other', sha256Hex(zip))).status).toBe(400);
    expect((await put('one.zip', '')).status).toBe(400);
    expect(fs.readdirSync(folder)).toEqual(['one.zip']);
    expect(fs.readFileSync(path.join(folder, 'one.zip'))).toEqual(zip);
  });

  it('answers oversized requests before waiting for their declared body', async () => {
    for (const filename of ['one.zip', 'manifest.json']) {
      const req = http.request(route + filename, {
        method: 'PUT', headers: { ...headers, 'Content-Length': MAX_UPLOAD_ARTIFACT_BYTES + 1 }
      });
      req.on('error', () => {});
      try {
        const response = once(req, 'response');
        req.flushHeaders();
        const [res] = await response;
        expect(res.statusCode).toBe(413);
        res.resume();
      } finally {
        req.destroy();
      }
    }
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it('waits for cleanup of unfinished requests during shutdown', async () => {
    const req = http.request(route + 'partial.zip', { method: 'PUT', headers });
    req.on('error', () => {});
    try {
      req.write(zip);
      await vi.waitFor(() => expect(fs.readdirSync(folder)).toHaveLength(1));
      await relay.stop();
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally {
      req.destroy();
    }
  });

  it('only prunes abandoned Relay uploads after a process crash', async () => {
    const old = '.pigo-upload-' + randomUUID() + '.part';
    const live = '.pigo-upload-' + randomUUID() + '.part';
    const keep = ['.unrelated.part', 'test.zip', live];
    for (const name of [...keep, old]) {
      const file = path.join(folder, name);
      fs.writeFileSync(file, zip);
      if (name !== live) fs.utimesSync(file, 1, 1);
    }
    await prunePartialUploads(folder);
    expect(fs.readdirSync(folder).sort()).toEqual(keep.sort());
  });

  it('checks a shared artifact once and rejects conflicting entries for the same path', async () => {
    expect((await put('one.zip', zip)).status).toBe(200);
    const read = vi.spyOn(fs, 'readFileSync');
    const stream = vi.spyOn(fs, 'createReadStream');
    const value = manifest('one');
    expect((await put('manifest.json', JSON.stringify(value))).status).toBe(200);
    const file = path.join(folder, 'one.zip');
    expect(read.mock.calls.filter(([name]) => name === file)).toHaveLength(0);
    expect(stream.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
    value.payload.platforms!['web-bundle'] = { ...value.payload.artifact!, sha256: '0'.repeat(64) };
    expect((await put('manifest.json', JSON.stringify(value))).status).toBe(400);
    expect(relay.updates.readManifest('mobile')?.manifest).toEqual(manifest('one'));
  });

  it('preserves the current and previous releases on conflicting retries', async () => {
    await publish('one');
    await publish('two');
    for (const file of ['one.zip', 'two.zip']) {
      expect((await put(file, zip)).status).toBe(200);
      expect((await put(file, 'replacement')).ok).toBe(false);
      expect(fs.readFileSync(path.join(folder, file))).toEqual(zip);
    }
  });

  it('rejects a stale publication when a concurrent release wins or its file is replaced', async () => {
    const store = relay.updates;
    store.writeArtifact('mobile', 'one.zip', zip);
    store.writeArtifact('mobile', 'two.zip', zip);
    const stale = store.publishManifest('mobile', { raw: manifest('one') });
    store.writeManifest('mobile', manifest('two'));
    await expect(stale).rejects.toThrow('Release changed');
    const replaced = store.publishManifest('mobile', { raw: manifest('one') });
    store.writeArtifact('mobile', 'one.zip', Buffer.alloc(zip.length, 4));
    await expect(replaced).rejects.toThrow(/Artifact/);
    expect(store.readManifest('mobile')?.manifest).toEqual(manifest('two'));
  });

  it('cancels verification and does not accept edits to a manifest while hashing', async () => {
    const store = relay.updates;
    store.writeArtifact('mobile', 'one.zip', zip);
    const raw = manifest('one');
    const controller = new AbortController();
    const cancelled = store.publishManifest('mobile', { raw }, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(store.readManifest('mobile')).toBeNull();
    const published = store.publishManifest('mobile', { raw });
    raw.payload.artifact!.sha256 = '0'.repeat(64);
    expect((await published).manifest).toEqual(manifest('one'));
    expect(store.readManifest('mobile')?.manifest).toEqual(manifest('one'));
  });

  it('replaces a malformed current release without displacing a valid rollback slot', async () => {
    await publish('one');
    await publish('two');
    fs.writeFileSync(path.join(folder, 'manifest.json'), '{');
    await publish('three');
    expect(relay.updates.rollbackManifest('mobile').manifest).toEqual(manifest('one'));
  });

  it('does not read oversized metadata into memory or overwrite inaccessible releases', async () => {
    const file = path.join(folder, 'manifest.json');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, MAX_UPDATE_MANIFEST_BYTES + 1);
    const read = vi.spyOn(fs, 'readFileSync');
    expect(relay.updates.readManifest('mobile')).toBeNull();
    expect((await put('manifest.json', JSON.stringify(manifest('one')))).ok).toBe(false);
    expect(fs.statSync(file).size).toBe(MAX_UPDATE_MANIFEST_BYTES + 1);
    expect(read.mock.calls.some(([name]) => name === file)).toBe(false);
  });

  it.each(['disk full', 'rename failed'])('preserves both slots after a publish error (%s)', async mode => {
    await publish('one');
    await publish('two');
    const next = manifest('three');
    expect((await put('three.zip', zip)).ok).toBe(true);
    const write = fs.writeFileSync;
    const rename = fs.renameSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, opts) => {
      if (mode === 'disk full' && typeof data === 'string' && data.includes('"three"')) throw new Error('disk full');
      write(file, data, opts);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (mode === 'rename failed' && to === path.join(folder, 'manifest.json')) throw new Error('rename failed');
      rename(from, to);
    });
    expect((await put('manifest.json', JSON.stringify(next))).ok).toBe(false);
    vi.restoreAllMocks();
    expect(relay.updates.readManifest('mobile')?.manifest).toEqual(manifest('two'));
    expect(relay.updates.rollbackManifest('mobile').manifest).toEqual(manifest('one'));
    expect(fs.readdirSync(folder).filter(x => x.startsWith('.') || x.includes('.tmp'))).toEqual([]);
  });

  it.each(['missing', 'corrupt'])('keeps a working release when the previous package is %s', async problem => {
    await publish('one');
    await publish('two');
    const file = path.join(folder, 'one.zip');
    if (problem === 'missing') fs.unlinkSync(file);
    else fs.writeFileSync(file, Buffer.alloc(zip.length, 42));
    const rollback = () => fetch(route + 'rollback', { method: 'POST', headers });
    expect((await rollback()).ok).toBe(false);
    expect(relay.updates.readManifest('mobile')?.manifest).toEqual(manifest('two'));
    expect((await put('one.zip', zip)).status).toBe(200);
    expect((await rollback()).ok).toBe(true);
    expect(relay.updates.readManifest('mobile')?.manifest).toEqual(manifest('one'));
  });

  it('retains an administrator recovery copy when both publish and rollback renames fail', async () => {
    await publish('one');
    await publish('two');
    expect((await put('three.zip', zip)).ok).toBe(true);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === path.join(folder, 'manifest.json') || String(from).endsWith('.bak')) throw new Error('busy');
      rename(from, to);
    });
    const response = await put('manifest.json', JSON.stringify(manifest('three')));
    expect(response.ok).toBe(false);
    const saved = fs.readdirSync(folder).find(name => name.endsWith('.bak'))!;
    expect(await response.text()).toContain(saved);
    expect(JSON.parse(fs.readFileSync(path.join(folder, saved), 'utf8'))).toEqual(manifest('one'));
    expect(relay.updates.readManifest('mobile')?.manifest).toEqual(manifest('two'));
  });
});
