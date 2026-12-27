import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { sha256Hex } from '@pi-go/protocol';
import { createDesktopBridge } from '../bridge.js';

const script = fileURLToPath(new URL('../../../scripts/release-update.mjs', import.meta.url));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };

it('publishes the embedded platform ID, preserves other platforms and rotates immutable URLs on rebuild', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'pi-go-release-'));
  try {
    const windows = 'windows-x86_64';
    const file = path.join(folder, 'Pi-Go x64-setup.exe');
    const publish = (platform: string, ...extra: string[]) => spawnSync(process.execPath, [
      script, 'publish-desktop', '--platform', platform, '--file', file, '--out', folder, ...extra
    ], { encoding: 'utf8', env });
    const read = () => JSON.parse(readFileSync(path.join(folder, 'desktop', 'manifest.json'), 'utf8'));
    const build = (buildId: string) => {
      const bytes = Buffer.from(buildId);
      writeFileSync(file, bytes);
      writeFileSync(file + '.pigo.json', JSON.stringify({ version: '0.1.0', buildId, sha256: sha256Hex(bytes) }));
    };

    build('win-1');
    const first = publish(windows);
    expect(first.status, first.stderr).toBe(0);
    const original = read().payload.platforms[windows];
    expect(original.url).toMatch(/^\/updates\/desktop\/[0-9a-f]{16}-Pi-Go_x64-setup.exe$/);
    expect(original.buildId).toEqual('win-1');

    const bridge = createDesktopBridge(vi.fn().mockResolvedValue(windows), {
      appBuildId: 'win-1', appVersion: '0.1.0', fetchImpl: async () => Response.json(read())
    });
    const check = () => bridge.checkAppUpdate('https://relay.test');
    expect(await check()).toMatchObject({ available: false, buildId: 'win-1' });
    build('arm-1');
    expect(publish('windows-aarch64').status).toBe(0);
    expect(read().payload.buildId).toBe('arm-1');
    expect(await check()).toMatchObject({ available: false, buildId: 'win-1' });

    build('win-2');
    expect(publish(windows).status).toBe(0);
    expect(await check()).toMatchObject({ available: true, buildId: 'win-2' });
    expect(read().payload.platforms[windows].url).not.toBe(original.url);
    expect(readFileSync(path.join(folder, original.url.slice('/updates/'.length)), 'utf8')).toBe('win-1');
    expect(publish(windows, '--build-id', 'wrong').status).not.toBe(0);
    writeFileSync(file, 'modified');
    expect(publish(windows).status).not.toBe(0);
    expect(read().payload.platforms[windows].buildId).toBe('win-2');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it('does not replace other platforms when the current manifest is temporarily inaccessible', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-go-publish-'));
  const methods: string[] = [];
  let code = 503;
  const server = createServer((req, res) => {
    methods.push(req.method!);
    req.resume();
    res.writeHead(req.method === 'GET' ? code : 200).end('{}');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Loopback address missing');
    const file = path.join(dir, 'test.exe');
    writeFileSync(file, 'local-test');
    const publish = () => promisify(execFile)(process.execPath, [
      script, 'publish-desktop', '--platform', 'windows-x86_64', '--build-id', 'test', '--file', file,
      '--relay', 'http://127.0.0.1:' + address.port, '--secret', 'local-only'
    ], { env });
    await expect(publish()).rejects.toThrow(/503/);
    expect(methods).toEqual(['GET']);
    code = 404;
    await publish();
    expect(methods).toEqual(['GET', 'GET', 'PUT', 'PUT']);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
