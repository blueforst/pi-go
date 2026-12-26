import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiGoRelayServer } from '../server.js';

describe('Relay web and update transfers', () => {
  let root: string;
  let base: string;
  let relay: PiGoRelayServer;
  const open = fs.promises.open;
  const endpoint = '/updates/host/host.zip';
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-files-'));
    fs.mkdirSync(path.join(root, 'assets'));
    fs.mkdirSync(path.join(root, 'updates', 'host'), { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), 'home');
    fs.writeFileSync(path.join(root, 'assets', 'build.js'), 'script');
    fs.writeFileSync(path.join(root, endpoint), 'version 1');
    relay = new PiGoRelayServer({
      host: '127.0.0.1', port: 0, webDistDir: root, updatesDir: path.join(root, 'updates'),
      relaySecret: 'test', updatePollMs: 0
    });
    const { port } = await relay.start();
    base = 'http://127.0.0.1:' + port;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await relay.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('serves deep links and HEAD, but never caches a missing chunk as HTML', async () => {
    const deepLink = await fetch(base + '/projects/123');
    expect(await deepLink.text()).toBe('home');
    expect(deepLink.headers.get('cache-control')).toBe('no-cache');
    const missing = await fetch(base + '/assets/old.js');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(await missing.text()).not.toBe('home');
    const head = await fetch(base + '/assets/build.js', { method: 'HEAD' });
    expect(head.headers.get('content-length')).toBe('6');
    expect(head.headers.get('cache-control')).toContain('immutable');
    expect(await head.text()).toBe('');
    const file = path.join(root, endpoint);
    fs.writeFileSync(file, '');
    const empty = await fetch(base + endpoint);
    expect(empty.headers.get('content-length')).toBe('0');
    expect(await empty.text()).toBe('');
  });

  it('serves the opened version if a deployment replaces the update under a download', async () => {
    const file = path.join(root, endpoint);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const previous = await open(...args);
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, 'replacement build');
      return previous;
    });
    const first = await fetch(base + endpoint);
    expect(first.headers.get('content-length')).toBe('9');
    expect(await first.text()).toBe('version 1');
    expect(await (await fetch(base + endpoint)).text()).toBe('replacement build');
  });

  it.each(['/assets/build.js', endpoint, '/updates/desktop/latest.json'])('isolates a disk failure for %s', async url => {
    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(Object.assign(new Error('disk failure'), { code: 'EIO' }));
    const res = await fetch(base + url);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).not.toContain(root);
    expect((await fetch(base + '/healthz')).ok).toBe(true);
  });

  it.each(['error', 'truncate', 'cancel'])('closes the file after a partial download (%s)', async mode => {
    const file = path.join(root, endpoint);
    fs.truncateSync(file, 16 * 1024 * 1024);
    let source: fs.ReadStream | undefined;
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const stream = handle.createReadStream.bind(handle);
      vi.spyOn(handle, 'createReadStream').mockImplementationOnce(options => {
        source = stream(options);
        if (mode === 'truncate') fs.truncateSync(file, 1);
        if (mode === 'error') source.once('data', () => source!.destroy(new Error('read failed')));
        return source;
      });
      return handle;
    });
    if (mode === 'cancel') {
      const res = await fetch(base + endpoint);
      await res.body!.cancel();
    } else {
      await expect(fetch(base + endpoint).then(res => res.arrayBuffer())).rejects.toThrow();
    }
    await vi.waitFor(() => expect(source?.closed).toBe(true));
    expect((await fetch(base + '/healthz')).ok).toBe(true);
  });
});
