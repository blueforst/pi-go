import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  generateIdentityKeyPair,
  sha256Hex,
  signUpdateManifest,
  utf8ToBytes
} from '@pi-go/protocol';
import { PiGoRelayServer } from '@pi-go/relay';
import { extractTarGzSafely, packTarGz } from '../tarball.js';
import { runHostSupervisor, type SupervisorEvent } from '../supervisor.js';
import { HOST_UPDATE_EXIT_CODE, HostUpdater, ReleaseStateManager } from '../updater.js';
import { writeInstalledPi } from './helpers/pi-install.js';

describe('Host self-update: tarball security, signed Relay auto-update, idle wait, and supervisor rollback', () => {
  const tempDirs: string[] = [];
  let relay: PiGoRelayServer | null = null;

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (relay) {
      await relay.stop();
      relay = null;
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('packs and safely extracts tar.gz including long paths while rejecting traversal entries', () => {
    const outDir = makeTempDir('pigo-tar-');
    const longPath =
      'packages/host/node_modules/@very-long-scope-name/sub-package-with-a-very-long-directory-name/dist/nested/deeply/index.mjs';
    const archive = packTarGz([
      { path: 'packages/host/dist/cli.js', content: utf8ToBytes('console.log("ok");\n'), mode: 0o755 },
      { path: longPath, content: utf8ToBytes('export const ok = true;\n') }
    ]);

    const files = extractTarGzSafely(archive, outDir);
    expect(files).toContain('packages/host/dist/cli.js');
    expect(files).toContain(longPath);
    expect(fs.readFileSync(path.join(outDir, longPath), 'utf8')).toBe('export const ok = true;\n');

    expect(() =>
      packTarGz([{ path: '../outside.txt', content: utf8ToBytes('evil') }])
    ).toThrow(/Path traversal/i);
  });

  it('verifies Ed25519 manifest + SHA-256 from Relay, waits for busy workers, and requests restart once idle', async () => {
    const root = makeTempDir('pigo-host-upd-');
    const updatesDir = path.join(root, 'updates');
    const configDir = path.join(root, 'config');
    fs.mkdirSync(path.join(updatesDir, 'host'), { recursive: true });

    const signer = generateIdentityKeyPair();
    const attacker = generateIdentityKeyPair();

    const bundleBytes = packTarGz([
      { path: 'packages/host/dist/cli.js', content: utf8ToBytes('console.log("v0.2.0");\n'), mode: 0o755 }
    ]);
    fs.writeFileSync(path.join(updatesDir, 'host', 'pi-go-host-0.2.0.tar.gz'), bundleBytes);

    const validManifest = signUpdateManifest(
      {
        schemaVersion: 1,
        target: 'host',
        version: '0.2.0',
        buildId: 'b2',
        publishedAt: '2026-12-23T12:00:00.000Z',
        notes: 'Auto update test',
        artifact: {
          url: '/updates/host/pi-go-host-0.2.0.tar.gz',
          sha256: sha256Hex(bundleBytes),
          size: bundleBytes.byteLength
        }
      },
      signer
    );
    fs.writeFileSync(path.join(updatesDir, 'host', 'manifest.json'), JSON.stringify(validManifest));

    relay = new PiGoRelayServer({
      port: 0,
      host: '127.0.0.1',
      relaySecret: 'upd-test-secret',
      updatesDir,
      updatePollMs: 0
    });
    const { port } = await relay.start();
    const relayUrl = `ws://127.0.0.1:${port}`;

    // 1. Rejects untrusted signing key
    const untrustedUpdater = new HostUpdater({
      configDir: path.join(root, 'cfg-untrusted'),
      getRelayUrl: () => relayUrl,
      getTrustedPublicKeys: () => [attacker.publicKey],
      getAutoUpdate: () => true,
      getActiveWorkerCount: () => 0,
      managedBySupervisor: true,
      currentIdentity: { version: '0.1.0', buildId: 'b1' },
      pollIntervalMs: 0
    });
    const untrustedStatus = await untrustedUpdater.checkForUpdate({ applyIfAvailable: true });
    expect(untrustedStatus.state).toBe('error');
    expect(untrustedStatus.lastError).toMatch(/UNTRUSTED_KEY/);

    // 2. Trusted key downloads, verifies, waits while worker is busy, then restarts when idle
    let activeWorkers = 1;
    let restartRequested = false;
    const updater = new HostUpdater({
      configDir,
      getRelayUrl: () => relayUrl,
      getTrustedPublicKeys: () => [signer.publicKey],
      getAutoUpdate: () => true,
      getActiveWorkerCount: () => activeWorkers,
      managedBySupervisor: true,
      currentIdentity: { version: '0.1.0', buildId: 'b1' },
      pollIntervalMs: 0,
      idleWaitPollMs: 40,
      restartDelayMs: 20,
      onRequestRestart: () => {
        restartRequested = true;
      }
    });

    const whileBusy = await updater.checkForUpdate({ applyIfAvailable: true });
    expect(whileBusy.state).toBe('waiting_idle');
    expect(whileBusy.stagedVersion).toBe('0.2.0');
    expect(restartRequested).toBe(false);

    // Mark workers idle -> updater should automatically promote to pending and request restart
    activeWorkers = 0;
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3_000;
      const timer = setInterval(() => {
        if (restartRequested) {
          clearInterval(timer);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error('Timed out waiting for idle restart'));
        }
      }, 25);
    });

    expect(updater.getStatus().state).toBe('restarting');
    const savedState = new ReleaseStateManager(configDir).load();
    expect(savedState.pending?.version).toBe('0.2.0');
    expect(savedState.pending?.buildId).toBe('b2');
    updater.stop();
  });

  it('supervisor switches on exit code 42, promotes healthy pending release, and auto-rolls back broken release', async () => {
    const root = makeTempDir('pigo-sup-');
    const configDir = path.join(root, 'config');
    const releases = new ReleaseStateManager(configDir);
    const bootLog = path.join(root, 'boots.log');

    const builtinEntry = path.join(root, 'builtin.mjs');
    const v2Dir = releases.getSlotDir('0.2.0-b2');
    const v3Dir = releases.getSlotDir('0.3.0-b3');
    fs.mkdirSync(v2Dir, { recursive: true });
    fs.mkdirSync(v3Dir, { recursive: true });

    // Built-in writes boot log, stages v2 pending, and exits with HOST_UPDATE_EXIT_CODE (42)
    fs.writeFileSync(
      builtinEntry,
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(bootLog)}, 'builtin\\n');
fs.mkdirSync(${JSON.stringify(releases.releasesDir)}, { recursive: true });
fs.writeFileSync(${JSON.stringify(releases.statePath)}, JSON.stringify({
  pending: {
    releaseId: '0.2.0-b2',
    version: '0.2.0',
    buildId: 'b2',
    entryPath: 'entry.mjs',
    installedAt: new Date().toISOString(),
    sha256: '0'.repeat(64)
  },
  bootAttempt: 0,
  updatedAt: new Date().toISOString()
}));
process.exit(${HOST_UPDATE_EXIT_CODE});
`
    );

    // v2 sends pigo_host_healthy, waits to be promoted, then on first run stages broken v3 and exits 42;
    // on second run (after rollback!) stays alive briefly and exits cleanly with 0.
    const v2Marker = path.join(root, 'v2-ran-once');
    fs.writeFileSync(
      path.join(v2Dir, 'entry.mjs'),
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(bootLog)}, 'v2\\n');
process.send?.({ type: 'pigo_host_healthy', version: '0.2.0', buildId: 'b2' });
if (!fs.existsSync(${JSON.stringify(v2Marker)})) {
  fs.writeFileSync(${JSON.stringify(v2Marker)}, '1');
  // Wait for supervisor to promote v2 to active, then stage broken v3 and trigger update restart (42)
  const deadline = Date.now() + 5000;
  const stageAfterPromotion = () => {
    const cur = JSON.parse(fs.readFileSync(${JSON.stringify(releases.statePath)}, 'utf8'));
    if (cur.active?.releaseId !== '0.2.0-b2') {
      if (Date.now() > deadline) throw new Error('v2 was not promoted');
      return setTimeout(stageAfterPromotion, 25);
    }
    fs.writeFileSync(${JSON.stringify(releases.statePath)}, JSON.stringify({
      active: cur.active,
      previous: cur.active,
      pending: {
        releaseId: '0.3.0-b3',
        version: '0.3.0',
        buildId: 'b3',
        entryPath: 'entry.mjs',
        installedAt: new Date().toISOString(),
        sha256: '1'.repeat(64)
      },
      bootAttempt: 0,
      updatedAt: new Date().toISOString()
    }));
    process.exit(${HOST_UPDATE_EXIT_CODE});
  };
  stageAfterPromotion();
} else {
  // Back on v2 after automatic rollback of v3 -> exit cleanly
  setTimeout(() => process.exit(0), 60);
}
`
    );

    // v3 is broken and crashes immediately on boot
    fs.writeFileSync(
      path.join(v3Dir, 'entry.mjs'),
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(bootLog)}, 'v3-crash\\n');
process.exit(1);
`
    );

    const events: SupervisorEvent[] = [];
    await runHostSupervisor({
      configDir,
      builtinEntryPath: builtinEntry,
      childArgs: [],
      maxBootAttempts: 2,
      healthConfirmDelayMs: 60,
      healthFallbackMs: 5_000,
      crashBackoffMs: 30,
      onEvent: (evt) => events.push(evt)
    });

    const boots = fs.readFileSync(bootLog, 'utf8').trim().split('\n');
    expect(boots).toEqual(['builtin', 'v2', 'v3-crash', 'v3-crash', 'v2']);
    expect(events.some((e) => e.type === 'promoted' && e.releaseId === '0.2.0-b2')).toBe(true);
    expect(
      events.some((e) => e.type === 'rollback' && e.failedReleaseId === '0.3.0-b3' && e.restoredReleaseId === '0.2.0-b2')
    ).toBe(true);

    const finalState = releases.load();
    expect(finalState.active?.releaseId).toBe('0.2.0-b2');
    expect(finalState.pending).toBeUndefined();
    expect(finalState.rollbackFrom).toBe('0.3.0-b3');
  }, 20_000);

  it('PiRuntimeManager inspects, installs/updates managed Pi kernel, and rejects disallowed packages', async () => {
    const { PiRuntimeManager } = await import('../pi-runtime.js');
    const root = makeTempDir('pigo-pi-rt-');
    const configDir = path.join(root, 'cfg');
    const desktopPiDir = path.join(root, 'desktop-pi');

    let installedVersion = '1.10.0';
    const mgr = new PiRuntimeManager({
      configDir,
      desktopRuntimeDir: desktopPiDir,
      execRunner: async (cmd, args) => {
        if (args[0] === '--version') {
          return { stdout: `pi ${installedVersion}\n`, stderr: '' };
        }
        if (args[0] === 'view') {
          return { stdout: '1.12.0\n', stderr: '' };
        }
        if (args[0] === 'install') {
          const stage = args[args.indexOf('--prefix') + 1]!;
          writeInstalledPi(stage, '1.12.0', '#!/bin/sh\necho 1.12.0\n');
          fs.writeFileSync(
            path.join(stage, 'package.json'),
            JSON.stringify({ dependencies: { '@earendil-works/pi-coding-agent': '^1.12.0' } })
          );
          installedVersion = '1.12.0';
          return { stdout: `added 42 packages (${cmd})`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
    });

    // Rejects arbitrary/unsafe package spec
    const bad = await mgr.installOrUpdate('pi', { packageSpec: 'malicious-pkg@1.0.0' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/不允许/);

    // Installs managed Pi kernel cleanly
    const res = await mgr.installOrUpdate('pi', { packageSpec: '@earendil-works/pi-coding-agent@latest' });
    expect(res.ok).toBe(true);
    expect(res.currentVersion).toBe('1.12.0');
    expect(res.binaryPath).toContain(path.join('pi-runtime', 'node_modules', '.bin'));

    // Subsequent inspect resolves managed binary and detects up-to-date version
    const info = await mgr.inspect('pi', { checkLatest: true });
    expect(info.installed).toBe(true);
    expect(info.managed).toBe(true);
    expect(info.currentVersion).toBe('1.12.0');
    expect(info.latestVersion).toBe('1.12.0');
    expect(info.updateAvailable).toBe(false);
  });

  it('connects PiGoHostDaemon to Relay Hub in zero-key relay-trusted mode, reports telemetry, runs Pi update, and auto-updates via remote publish', async () => {
    const { createRelayManifest } = await import('@pi-go/protocol');
    const { PiGoHostDaemon } = await import('../daemon.js');
    const { HostStore } = await import('../store.js');

    const root = makeTempDir('pigo-hub-e2e-');
    const updatesDir = path.join(root, 'updates');
    const dataDir = path.join(root, 'hub-data');
    const hostCfgDir = path.join(root, 'host-cfg');
    const secret = 'e2e-relay-hub-secret';

    relay = new PiGoRelayServer({
      port: 0,
      host: '127.0.0.1',
      relaySecret: secret,
      updatesDir,
      dataDir,
      updatePollMs: 0
    });
    const { port } = await relay.start();
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { authorization: `Bearer ${secret}` };
    const confirmation = vi.spyOn(relay.hub, 'confirmAutomaticRestart');

    const store = new HostStore(hostCfgDir);
    store.loadOrCreateConfig({
      hostName: 'hub-managed-node',
      relayUrl: `ws://127.0.0.1:${port}`,
      relaySecret: secret,
      listenPort: 0
    });

    let piVer = '1.11.0';
    let updateExitTriggered = false;
    const daemon = new PiGoHostDaemon({
      store,
      forceMockPi: true,
      managedBySupervisor: true,
      currentReleaseIdentity: { version: '0.1.0', buildId: 'b1' },
      updatePollIntervalMs: 0,
      onUpdateExit: () => {
        updateExitTriggered = true;
      },
      piExecRunner: async (_cmd, args) => {
        if (args[0] === '--version') return { stdout: `pi ${piVer}\n`, stderr: '' };
        if (args[0] === 'view') return { stdout: '1.12.0\n', stderr: '' };
        if (args[0] === 'install') {
          writeInstalledPi(args[args.indexOf('--prefix') + 1]!, '1.12.0', '#!/bin/sh\necho 1.12.0\n');
          piVer = '1.12.0';
          return { stdout: 'added 10 packages', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      }
    });

    try {
      await daemon.start();

      // Wait until Host registers with Relay and receives hub_policy
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5_000;
        const timer = setInterval(async () => {
          const snap = relay!.getHubSnapshot();
          if (snap.hosts.length === 1 && daemon.updater.getStatus().relayManaged) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(timer);
            reject(new Error('Timed out waiting for host registration & hub_policy'));
          }
        }, 30);
      });

      const snap = relay.getHubSnapshot();
      expect(snap.hosts[0]?.hostName).toBe('hub-managed-node');
      expect(snap.hosts[0]?.telemetry?.trustMode).toBe('relay');
      expect(snap.hosts[0]?.telemetry?.managedBySupervisor).toBe(true);
      expect(daemon.updater.getStatus().state).toBe('idle');

      // Execute remote Pi kernel update via Relay Hub Admin API
      const piCmdRes = await fetch(`${base}/api/hub/hosts/command`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ command: { action: 'pi_update', packageSpec: '@earendil-works/pi-coding-agent@latest' } })
      });
      expect(piCmdRes.status).toBe(200);
      const piCmdBody = (await piCmdRes.json()) as {
        ok: boolean;
        results: Array<{ ok: boolean; telemetry?: { piVersion?: string } }>;
      };
      expect(piCmdBody.ok).toBe(true);
      expect(piCmdBody.results[0]?.ok).toBe(true);
      expect(piCmdBody.results[0]?.telemetry?.piVersion).toBe('1.12.0');

      // Remote publish an unsigned Relay-trusted Host bundle -> Relay rolling scheduler updates the Host automatically!
      const bundle = packTarGz([
        { path: 'packages/host/dist/cli.js', content: utf8ToBytes('console.log("v0.2.0");\n'), mode: 0o755 }
      ]);
      const upArt = await fetch(`${base}/api/hub/publish/host/pi-go-host-0.2.0-hub2.tar.gz`, {
        method: 'PUT',
        headers: { ...authHeaders, 'x-sha256': sha256Hex(bundle) },
        body: bundle
      });
      expect(upArt.status).toBe(200);

      const relayManifest = createRelayManifest({
        schemaVersion: 1,
        target: 'host',
        version: '0.2.0',
        buildId: 'hub2',
        publishedAt: '2026-12-23T12:20:00.000Z',
        artifact: {
          url: '/updates/host/pi-go-host-0.2.0-hub2.tar.gz',
          sha256: sha256Hex(bundle),
          size: bundle.byteLength
        }
      });
      const upMan = await fetch(`${base}/api/hub/publish/host/manifest.json`, {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(relayManifest)
      });
      expect(upMan.status).toBe(200);

      // Host should automatically download, SHA-256 verify, stage pending slot, and trigger update restart exit
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5_000;
        const timer = setInterval(() => {
          if (updateExitTriggered) {
            clearInterval(timer);
            resolve();
          } else if (Date.now() > deadline) {
            clearInterval(timer);
            reject(new Error(`Timed out waiting for update restart (state=${daemon.updater.getStatus().state}, err=${daemon.updater.getStatus().lastError})`));
          }
        }, 30);
      });

      const relState = new ReleaseStateManager(hostCfgDir).load();
      const expected = { version: '0.2.0', buildId: 'hub2', sha256: sha256Hex(bundle) };
      expect(confirmation).toHaveBeenCalledOnce();
      expect(confirmation).toHaveBeenCalledWith(
        snap.hosts[0]!.hostId, expect.objectContaining(expected), expect.objectContaining(expected)
      );
      expect(relState.pending?.version).toBe('0.2.0');
      expect(relState.pending?.buildId).toBe('hub2');
    } finally {
      confirmation.mockRestore();
      await daemon.stop();
    }
  });
});
