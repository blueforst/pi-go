// After pnpm build: node --import tsx scripts/check-desktop.mjs
// REQUIRE_REAL_PI=1 also verifies offline RPC against the installed Pi CLI.
// Real local Host, WebSockets and private Relay. No account, model or external service needed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

async function until(check, label) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() >= end) throw new Error('Timeout: ' + label);
    await delay(15);
  }
}

const desktopRuntimeDir = join(homedir(), '.pi-go', 'runtime', 'pi');
const root = mkdtempSync(join(tmpdir(), 'pi-go-desktop-'));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, PI_OFFLINE: '1', PI_GO_AUTO_UPDATE: '0', PI_CODING_AGENT_DIR: join(root, 'agent')
});

async function checkRealPi() {
  const { PiRuntimeManager, ReadOnlySessionIndexer, SessionPool } = await import('../packages/host/dist/index.js');
  const cwd = join(root, '中文项目 & 100%');
  const agentDir = join(root, '隔离目录 & %TEMP%');
  mkdirSync(cwd);
  const manager = new PiRuntimeManager({ configDir: join(root, 'config'), desktopRuntimeDir });
  const runtime = await manager.inspect(process.env.PI_BIN || 'pi', { checkLatest: false });
  assert(runtime.binaryPath && runtime.currentVersion, 'Expected a working Pi CLI. Check PI_BIN or PATH.');
  const pool = new SessionPool({
    indexer: new ReadOnlySessionIndexer(join(agentDir, 'sessions')),
    agentDir, piCommand: runtime.binaryPath, forceMock: false, onEvent() {}
  });
  try {
    const id = randomUUID();
    pool.ensureWorker(id, cwd, { create: true });
    const result = await pool.sendRpc(id, cwd, { type: 'get_state' });
    assert.equal(result.sessionId, id);
    assert.equal(result.isStreaming, false);
    console.log('PASS offline Pi ' + runtime.currentVersion + ' RPC in a workspace with Chinese and shell characters');
  } finally {
    await pool.stopAll();
  }
}

async function checkDesktop() {
  const { PiGoHostDaemon, HostStore, PiConfigManager, ReadOnlySessionIndexer } = await import('../packages/host/dist/index.js');
  const { PiGoRelayServer } = await import('../packages/relay/dist/index.js');
  const { generateIdentityKeyPair, hashShortCode, parsePairingLink } = await import('../packages/protocol/dist/index.js');
  const { PiGoTransport } = await import('../packages/web/src/lib/transport.ts');
  const relaySecret = randomUUID();
  const relay = new PiGoRelayServer({ host: '127.0.0.1', port: 0, relaySecret });
  const desktop = new PiGoTransport();
  const peer = new PiGoTransport();
  const stranger = new PiGoTransport();
  const store = new HostStore(join(root, 'config'));
  const startHost = () => new PiGoHostDaemon({
    store, piConfig: new PiConfigManager(join(root, 'agent')),
    indexer: new ReadOnlySessionIndexer(join(root, 'agent', 'sessions')), forceMockPi: true
  });
  let host;
  try {
    const relayUrl = 'http://127.0.0.1:' + (await relay.start()).port;
    const { identity } = store.loadOrCreateConfig({ listenHost: '127.0.0.1', listenPort: 0, relayUrl, relaySecret });
    host = startHost();
    const { listenPort } = await host.start();
    const base = 'http://127.0.0.1:' + listenPort;
    const direct = 'ws://127.0.0.1:' + listenPort + '/ws/direct';
    const endpoint = base + '/__local/pair/desktop';
    await until(() => relay.getHubSnapshot().hosts.length === 1, 'Relay registration');
    const cliEntry = fileURLToPath(new URL('../packages/host/dist/cli.js', import.meta.url));
    const pair = configDir => promisify(execFile)(process.execPath, [cliEntry, 'pair', '--ttl', '75'], {
      timeout: 10_000,
      env: { ...process.env, PIGO_CONFIG_DIR: configDir, PI_GO_LISTEN_PORT: String(listenPort), PI_GO_HOST_NAME: 'ignored' }
    });
    const other = new HostStore(join(root, 'different-host'));
    other.loadOrCreateConfig({ listenPort });
    const before = readFileSync(store.configPath, 'utf8');
    await assert.rejects(pair(other.configDir), e => e.stderr.includes('HOST_ID_MISMATCH'));
    assert.equal(relay.shortCodes.codes.size, 0, 'another Host was asked to issue a pairing link');
    const { stdout } = await pair(store.configDir);
    assert.equal(readFileSync(store.configPath, 'utf8'), before, 'pair rewrote the running Host configuration');
    assert(!stdout.includes('Pairing Code'));
    const cli = parsePairingLink(/One-Click Pair Link\s*:\s*(\S+)/.exec(stdout)?.[1] ?? '');
    assert(cli && cli.expectedHostSignPub === identity.publicKey && cli.relayUrl === relayUrl);
    await until(() => relay.shortCodes.codes.has(cli.credentialHash), 'CLI pairing link registration');
    const browser = await fetch(endpoint, { method: 'POST', headers: { Origin: 'http://localhost' } });
    assert.equal(browser.status, 403);
    const response = await fetch(endpoint, { method: 'POST' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const pairing = await response.json();
    assert.equal(pairing.hostSignPub, identity.publicKey);
    const client = generateIdentityKeyPair();
    const localOptions = {
      relayUrl: direct, credentialHash: hashShortCode(pairing.code), expectedHostSignPub: pairing.hostSignPub,
      identity: client, deviceName: 'local desktop', platform: 'desktop-tauri'
    };
    const errors = [];
    await desktop.pair({ ...localOptions, callbacks: { onError: msg => errors.push(msg) } });
    await until(() => desktop.isConnected || errors.length, 'desktop handshake');
    assert.deepEqual(errors, []);
    const info = await desktop.rpc({ method: 'host.info' });
    assert.equal(info.hostId, identity.id);
    assert.equal(relay.shortCodes.codes.has(hashShortCode(pairing.code)), false);
    assert.equal(relay.shortCodes.codes.has(cli.credentialHash), true);
    const workspace = join(root, '项目 & files 100%');
    mkdirSync(workspace);
    const dirs = await desktop.rpc({ method: 'directoryPicker.list', params: { path: root } });
    assert(dirs.directories.some(d => d.path === workspace));
    const result = await desktop.rpc({ method: 'workspaces.add', params: { path: workspace } });
    assert.equal(result.workspace.name, '项目 & files 100%');
    let rejection = '';
    await stranger.pair({
      ...localOptions, identity: generateIdentityKeyPair(), callbacks: { onError: msg => { rejection = msg; } }
    });
    await until(() => rejection || stranger.isConnected, 'second use of desktop code');
    assert.match(rejection, /未授权/);
    assert.equal(store.listDevices().length, 1);
    await peer.pair({
      ...cli, identity: generateIdentityKeyPair(),
      deviceName: 'other device', platform: 'web', callbacks: { onError: console.error }
    });
    await until(() => peer.isConnected, 'independent CLI pairing through the Relay');
    assert.equal(store.listDevices().length, 2);
    console.log('PASS desktop-only code, independent CLI pairing, encrypted directory and workspace RPCs');

    peer.disconnect();
    await host.stop();
    await until(() => !desktop.isConnected, 'desktop disconnect');
    store.loadOrCreateConfig({ listenPort, fleetDeviceSync: false });
    host = startHost();
    await host.start();
    desktop.checkConnection();
    await until(() => desktop.isConnected, 'trusted local reconnect after Host restart');
    assert.equal((await desktop.rpc({ method: 'workspaces.list' })).workspaces[0].path, workspace);
    await promisify(execFile)(process.execPath, [cliEntry, 'devices', 'revoke', client.id], {
      timeout: 10_000, env: { ...process.env, PIGO_CONFIG_DIR: store.configDir }
    });
    await until(() => !desktop.isConnected, 'CLI revocation of a connected desktop without fleet sync');
    assert(!store.isDeviceTrusted(client.publicKey));
    desktop.checkConnection();
    assert.equal(desktop.state, 'disconnected');
    desktop.disconnect();
    rejection = '';
    await desktop.connectTrustedViaRelay({
      relayUrl: direct, hostId: identity.id, expectedHostSignPub: identity.publicKey,
      identity: client, watchedHostIds: [identity.id], callbacks: { onError: msg => { rejection = msg; } }
    });
    await until(() => rejection || desktop.isConnected, 'revoked device rejection');
    assert.match(rejection, /未授权/);
    desktop.checkConnection();
    assert.equal(desktop.state, 'disconnected');
    console.log('PASS trusted reconnect, CLI removal of a live desktop and rejection after revocation');
  } finally {
    for (const wire of [desktop, peer, stranger]) wire.disconnect();
    await host?.stop();
    await relay.stop();
  }
}

try {
  if (process.env.REQUIRE_REAL_PI === '1') await checkRealPi();
  await checkDesktop();
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
