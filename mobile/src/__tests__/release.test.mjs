import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { validateRelayTrustedManifest, sha256Hex } from '@pi-go/protocol';
import { createZipBuffer, readBundleVersion } from '../../../scripts/web-bundle.mjs';
import { createMobileRelayUpdater } from '../updater.ts';

const script = fileURLToPath(new URL('../../../scripts/release-update.mjs', import.meta.url));
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
const store = 'https://apps.apple.com/app/id12345';
const version = buildId => ({ path: 'version.json', content: JSON.stringify({ version: '0.3.0', buildId }) });
const zip = buildId => createZipBuffer([
  { path: 'index.html', content: '<html></html>' },
  { path: 'assets/中文.png', content: 'png' },
  version(buildId)
]);

it('publishes the embedded build once and keeps immutable bundles with separate iOS and APK links', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'pi-go-mobile-'));
  try {
    const bundle = path.join(folder, '用户 测试.zip');
    const apk = path.join(folder, '安卓 测试.apk');
    const publish = (...extra) => spawnSync(process.execPath, [
      script, 'publish-mobile', '--bundle', bundle, '--apk', apk, '--ios-url', store, '--out', folder, ...extra
    ], { encoding: 'utf8', env });
    const read = () => JSON.parse(readFileSync(path.join(folder, 'mobile', 'manifest.json'), 'utf8'));
    const bytes = entry => readFileSync(path.join(folder, 'mobile', path.basename(entry.url)));
    writeFileSync(bundle, zip('mob-A'));
    writeFileSync(apk, 'apk-1');
    const first = publish();
    expect(first.status, first.stderr).toBe(0);
    expect(validateRelayTrustedManifest(read(), 'mobile').ok).toBe(true);
    const original = read().payload;
    expect(original).toMatchObject({ version: '0.3.0', buildId: 'mob-A', iosStoreUrl: store });
    expect(original.artifact).toEqual(original.platforms['web-bundle']);
    expect(original.platforms['ios-store']).toBeUndefined();
    for (const entry of [original.artifact, original.platforms['android-apk']]) {
      expect(entry.url).toMatch(/^\/updates\/mobile\/[0-9a-f]{16}-[\w.+-]+\.(zip|apk)$/);
      expect(sha256Hex(bytes(entry))).toBe(entry.sha256);
      expect(bytes(entry).byteLength).toBe(entry.size);
    }
    const updater = createMobileRelayUpdater({
      webVersion: '0.3.0', webBuildId: 'mob-A', fetchImpl: async () => Response.json(read())
    });
    const check = () => updater.checkAppUpdate('https://relay.test');
    expect(await check()).toMatchObject({ available: false });
    writeFileSync(bundle, zip('mob-B'));
    writeFileSync(apk, 'apk-2');
    expect(publish().status).toBe(0);
    const current = read().payload;
    expect(await check()).toMatchObject({ available: true, buildId: 'mob-B' });
    expect(current.artifact.url).not.toBe(original.artifact.url);
    expect(current.platforms['android-apk'].url).not.toBe(original.platforms['android-apk'].url);
    expect(bytes(original.artifact)).toEqual(zip('mob-A'));
    expect(bytes(original.platforms['android-apk']).toString()).toBe('apk-1');

    for (const extra of [['--build-id', 'wrong'], ['--version', '0.2.9']]) {
      expect(publish(...extra).stderr).toContain('differs from the embedded');
    }
    expect(read().payload).toEqual(current);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it('rejects ambiguous, oversized and malformed ZIP metadata, and supports old archives without metadata', async () => {
  await expect(readBundleVersion(createZipBuffer([version('A'), version('B')]))).rejects.toThrow('Duplicate');
  await expect(readBundleVersion(createZipBuffer([version('x'.repeat(65536))]))).rejects.toThrow('oversized');
  await expect(readBundleVersion(createZipBuffer([version('')]))).rejects.toThrow('Invalid');
  await expect(readBundleVersion(createZipBuffer([{ path: 'index.html', content: 'old' }]))).resolves.toBeUndefined();
  await expect(readBundleVersion(Buffer.from('broken'))).rejects.toThrow();
});
