// Real npm, synthetic Pi packages and a loopback-only registry. All installation
// paths, npm configs and caches are disposable, including when run on Windows.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliCommand } from '../packages/host/dist/cli-command.js';
import { PiRuntimeManager } from '../packages/host/dist/pi-runtime.js';
import { packTarGz } from '../packages/host/dist/tarball.js';
import { DEFAULT_PI_PACKAGE as name } from '../packages/protocol/dist/index.js';

const archives = new Map();
const versions = {};
const root = mkdtempSync(join(tmpdir(), 'Pi 更新 & 100% '));
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url);
  if (req.method === 'GET' && path === '/' + name) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name, versions, 'dist-tags': { latest: '1.3.0', next: '1.2.1' } }));
  } else if (req.method === 'GET' && archives.has(path)) {
    res.setHeader('content-type', 'application/octet-stream');
    res.end(archives.get(path));
  } else {
    res.writeHead(404).end();
  }
});

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const registry = 'http://127.0.0.1:' + server.address().port + '/';
  for (const version of ['1.1.0', '1.2.0', '1.2.1', '1.3.0']) {
    const manifest = { name, version, bin: { pi: './cli.js' } };
    const reported = version === '1.2.1' ? '1.1.0' : version;
    const body = version === '1.2.0' ? 'process.exitCode = 1;' : 'console.log(' + JSON.stringify(reported) + ');';
    const bytes = packTarGz([
      { path: 'package/package.json', content: Buffer.from(JSON.stringify(manifest)) },
      { path: 'package/cli.js', mode: 0o755, content: Buffer.from('#!/usr/bin/env node\n' + body + '\n') }
    ]);
    const filename = version + '.tgz';
    archives.set('/' + filename, bytes);
    const dist = { tarball: registry + filename, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') };
    versions[version] = { ...manifest, dist };
  }
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_/i.test(key)) delete process.env[key];
  }
  const config = join(root, 'user.npmrc');
  writeFileSync(config, 'registry=' + registry + '\n@earendil-works:registry=' + registry + '\n');
  Object.assign(process.env, {
    PI_BIN: process.execPath,
    npm_config_userconfig: config, npm_config_globalconfig: join(root, 'global.npmrc'),
    npm_config_cache: join(root, 'cache'), npm_config_fetch_retries: '0',
    npm_config_update_notifier: 'false', npm_config_ignore_scripts: 'true',
    npm_config_registry: registry, NO_PROXY: '127.0.0.1,localhost'
  });
  const start = () => new PiRuntimeManager({ configDir: root, desktopRuntimeDir: join(root, 'empty') });
  let manager = start();
  const install = version => manager.installOrUpdate('pi', { packageSpec: name + '@' + version });
  const checkActive = async version => {
    const bin = manager.resolveExecutable()?.path;
    assert(bin && bin.startsWith(manager.managedDir));
    const { file, args } = cliCommand(bin, ['--version']);
    assert.equal(execFileSync(file, args, { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim(), version);
    assert.equal((await manager.inspect()).currentVersion, version);
  };
  const first = await install('1.1.0');
  assert(first.ok, first.error);
  await checkActive('1.1.0');
  const broken = await install('1.2.0');
  assert(!broken.ok && broken.error.includes('无法启动'), broken.error);
  await checkActive('1.1.0');
  const mismatch = await install('next');
  assert(!mismatch.ok && mismatch.error.includes('1.2.1') && mismatch.error.includes('1.1.0'), mismatch.error);
  await checkActive('1.1.0');
  const missing = await install('1.9.0');
  assert(!missing.ok);
  await checkActive('1.1.0');
  for (const [phase, expected] of [['prepare', '1.1.0'], ['backup', '1.1.0'], ['publish', '1.3.0']]) {
    const child = fork(new URL('./fixtures/interrupt-pi-install.mjs', import.meta.url), [root, phase], { timeout: 45_000 });
    const exited = once(child, 'exit');
    if (phase === 'prepare') {
      try {
        const [stage] = await once(child, 'message', { signal: AbortSignal.timeout(10_000) });
        const other = await start().installOrUpdate();
        assert(!other.ok && other.error.includes('正在安装'), other.error);
        assert.equal(readFileSync(join(stage, 'partial'), 'utf8'), 'incomplete');
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
    } else {
      const [exit] = await exited;
      assert.equal(exit, 41, 'installer must exit at the ' + phase + ' boundary');
    }
    manager = start();
    await checkActive(expected);
    const staged = () => readdirSync(root).some(name => name.startsWith('.pi-runtime-update-'));
    for (let i = 0; i < 60 && staged(); i++) await delay(50);
    assert(!staged(), 'cleanup after ' + phase);
  }
  const last = await install('latest');
  assert(last.ok, last.error);
  await checkActive('1.3.0');
  console.log('PASS', process.platform, 'real npm with local fixtures, broken/missing versions, mismatched tag, rollback, interrupted backup & publish, activation');
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
