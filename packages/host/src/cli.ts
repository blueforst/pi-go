#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PiGoHostDaemon } from './daemon.js';
import { HostStore } from './store.js';
import { runHostSupervisor } from './supervisor.js';
import { HOST_UPDATE_EXIT_CODE, readHostReleaseIdentity, ReleaseStateManager } from './updater.js';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const store = new HostStore();

  if (cmd === 'supervisor') {
    const builtinEntry = fileURLToPath(import.meta.url);
    await runHostSupervisor({
      configDir: store.configDir,
      builtinEntryPath: builtinEntry,
      childArgs: ['daemon', ...args.slice(1)],
      onEvent: (evt) => {
        if (evt.type === 'spawn') {
          console.log(
            `[pi-go-supervisor] Starting host (${evt.releaseId}${evt.isPending ? `, pending attempt #${evt.attempt}` : ''})`
          );
        } else if (evt.type === 'promoted') {
          console.log(`[pi-go-supervisor] Promoted release ${evt.releaseId} to active`);
        } else if (evt.type === 'rollback') {
          console.warn(
            `[pi-go-supervisor] Rolling back failed release ${evt.failedReleaseId} -> ${evt.restoredReleaseId}`
          );
        } else if (evt.type === 'update_restart') {
          console.log(`[pi-go-supervisor] Switching from ${evt.releaseId} to newly staged update`);
        } else if (evt.type === 'crash') {
          console.warn(
            `[pi-go-supervisor] Host (${evt.releaseId}) exited unexpectedly (code=${evt.exitCode}, signal=${evt.signal})`
          );
        }
      }
    });
    return;
  }

  if (cmd === 'update') {
    const sub = args[1] || 'status';
    const cfg = store.loadOrCreateConfig();
    if (sub === 'trust-key' && args[2]) {
      const key = args[2].trim();
      const existing = new Set(cfg.updatePublicKeys ?? []);
      existing.add(key);
      store.saveConfig({ ...cfg, updatePublicKeys: [...existing] });
      console.log(`[pi-go] Added trusted release signing public key (${existing.size} total)`);
      return;
    }
    if (sub === 'untrust-key' && args[2]) {
      const key = args[2].trim();
      const next = (cfg.updatePublicKeys ?? []).filter((k) => k !== key);
      store.saveConfig({ ...cfg, updatePublicKeys: next });
      console.log(`[pi-go] Removed trusted release signing public key (${next.length} remaining)`);
      return;
    }
    if (sub === 'auto' && (args[2] === 'on' || args[2] === 'off')) {
      const enabled = args[2] === 'on';
      store.saveConfig({ ...cfg, autoUpdate: enabled });
      console.log(`[pi-go] Host auto-update set to: ${enabled ? 'enabled' : 'disabled'}`);
      return;
    }
    const id = readHostReleaseIdentity();
    const rel = new ReleaseStateManager(store.configDir).load();
    const keyCount = (cfg.updatePublicKeys ?? []).length;
    const trustMode = keyCount > 0 ? `signed (${keyCount} key(s))` : cfg.relayUrl && cfg.relaySecret ? 'relay-trusted (SHA-256)' : 'disabled';
    console.log(`Current Version  : v${id.version} (${id.buildId})`);
    console.log(`Trust Mode       : ${trustMode}`);
    console.log(`Auto Update      : ${cfg.autoUpdate !== false ? 'enabled' : 'disabled'} (governed by Relay Hub when connected)`);
    console.log(`Active Slot      : ${rel.active ? `${rel.active.releaseId} (${rel.active.installedAt})` : '(builtin)'}`);
    console.log(`Previous Slot    : ${rel.previous ? rel.previous.releaseId : '(none)'}`);
    if (rel.pending) console.log(`Pending Slot     : ${rel.pending.releaseId} (attempt ${rel.bootAttempt})`);
    if (rel.rollbackFrom) console.log(`Last Rollback    : ${rel.rollbackFrom}`);
    return;
  }

  if (cmd === 'init') {
    const relayUrl = getArg(args, '--relay');
    const relaySecret = getArg(args, '--secret');
    const hostName = getArg(args, '--name') || os.hostname();
    const portArg = getArg(args, '--port');
    const cfg = store.loadOrCreateConfig({
      hostName,
      ...(relayUrl ? { relayUrl } : {}),
      ...(relaySecret ? { relaySecret } : {}),
      ...(portArg ? { listenPort: Number(portArg) } : {})
    });
    console.log(`[pi-go] Initialized host "${cfg.hostName}"`);
    console.log(`  hostId : ${cfg.identity.id}`);
    console.log(`  config : ${store.configPath}`);
    if (cfg.relayUrl) console.log(`  relay  : ${cfg.relayUrl}`);
    return;
  }

  if (cmd === 'status') {
    const cfg = store.loadOrCreateConfig();
    const id = readHostReleaseIdentity();
    console.log(`Host Name       : ${cfg.hostName}`);
    console.log(`Host ID         : ${cfg.identity.id}`);
    console.log(`Version         : v${id.version} (${id.buildId})`);
    console.log(`Listen          : ${cfg.listenHost}:${cfg.listenPort}`);
    console.log(`Relay           : ${cfg.relayUrl || '(not configured - LAN/localhost only)'}`);
    console.log(`Trusted Devices : ${store.listDevices().length}`);
    console.log(`Workspaces      : ${store.listWorkspaces().length}`);
    return;
  }

  if (cmd === 'devices') {
    const sub = args[1] || 'list';
    if (sub === 'revoke' && args[2]) {
      const config = store.readConfig();
      const ok = store.revokeDevice(args[2], config?.fleetDeviceSync === false ? undefined : config?.relayUrl);
      console.log(ok ? `Revoked device ${args[2]}` : `Device not found: ${args[2]}`);
      return;
    }
    const devs = store.listDevices();
    if (devs.length === 0) {
      console.log('No trusted devices yet. Run `pi-go pair` to bind a device.');
      return;
    }
    for (const d of devs) {
      console.log(`${d.id}  ${d.name} (${d.platform})  added=${d.addedAt}`);
    }
    return;
  }

  if (cmd === 'workspaces') {
    const sub = args[1] || 'list';
    if (sub === 'add' && args[2]) {
      const ws = store.addWorkspace(args[2], getArg(args, '--name'));
      console.log(`Added workspace: ${ws.id} (${ws.name}) -> ${ws.path}`);
      return;
    }
    if (sub === 'remove' && args[2]) {
      const ok = store.removeWorkspace(args[2]);
      console.log(ok ? `Unbound workspace ${args[2]} (files untouched on disk)` : `Workspace not found: ${args[2]}`);
      return;
    }
    for (const w of store.listWorkspaces()) {
      console.log(`${w.id}  ${w.name}  ->  ${w.path}`);
    }
    return;
  }

  if (cmd === 'service' && args[1] === 'install') {
    const unit = `[Unit]
Description=Pi-Go Headless Host Supervisor
After=network-online.target

[Service]
ExecStart=${process.execPath} ${path.resolve(process.argv[1] || 'pi-go-host')} supervisor
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
    console.log('# Save to ~/.config/systemd/user/pi-go-host.service and run:');
    console.log('#   systemctl --user enable --now pi-go-host');
    console.log(unit);
    return;
  }

  if (cmd === 'daemon' || cmd === 'pair') {
    const rawFleetSync = process.env.PI_GO_FLEET_DEVICE_SYNC?.trim().toLowerCase();
    const fleetDeviceSync =
      rawFleetSync === 'false' || rawFleetSync === '0'
        ? false
        : rawFleetSync === 'true' || rawFleetSync === '1'
          ? true
          : undefined;
    const cfg = store.loadOrCreateConfig({
      ...(process.env.PI_GO_HOST_NAME ? { hostName: process.env.PI_GO_HOST_NAME } : {}),
      ...(process.env.PI_GO_RELAY_URL ? { relayUrl: process.env.PI_GO_RELAY_URL } : {}),
      ...(process.env.RELAY_SECRET ? { relaySecret: process.env.RELAY_SECRET } : {}),
      ...(process.env.PI_GO_LISTEN_PORT ? { listenPort: Number(process.env.PI_GO_LISTEN_PORT) } : {}),
      ...(fleetDeviceSync !== undefined ? { fleetDeviceSync } : {})
    });

    if (process.env.PI_GO_WORKSPACES) {
      const existingPaths = new Set(store.listWorkspaces().map((w) => path.resolve(w.path)));
      for (const rawEntry of process.env.PI_GO_WORKSPACES.split(',')) {
        const p = rawEntry.trim();
        if (p && !existingPaths.has(path.resolve(p))) {
          store.addWorkspace(p);
        }
      }
    }

    if (cmd === 'pair') {
      const localBase = `http://127.0.0.1:${cfg.listenPort}`;
      let daemonRunning = false;
      let degraded = false;
      try {
        const res = await fetch(`${localBase}/healthz`);
        daemonRunning = res.ok;
        degraded = res.status === 503;
      } catch {
        daemonRunning = false;
      }

      if (degraded) throw new Error('Host registry unavailable. Check the running daemon logs before pairing.');
      if (daemonRunning) {
        const ttlArg = Number(getArg(args, '--ttl') || 180);
        const startRes = await fetch(`${localBase}/__local/pair/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ttlSec: Number.isFinite(ttlArg) ? ttlArg : 180 })
        });
        const win = (await startRes.json()) as { code: string; expiresAt: number; pairLink: string };
        console.log(`[pi-go] One-Time Pairing Code (${Math.round((win.expiresAt - Date.now()) / 1000)}s) : ${win.code}`);
        console.log(`[pi-go] One-Click Pair Link        : ${win.pairLink}`);
        console.log(`[pi-go] Valid code auto-approves immediately and is consumed after single use.`);
        return;
      }
    }

    const rl = cmd === 'pair' ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
    const daemon = new PiGoHostDaemon({
      store,
      onUpdateExit: () => {
        rl?.close();
        process.exit(HOST_UPDATE_EXIT_CODE);
      },
      onPairRequest: (req) => {
        console.log(`\n[pi-go] Incoming pair request from "${req.deviceName}" (${req.platform}, IP ${req.clientIp})`);
        console.log(`[pi-go] 4-digit SAS security fingerprint: ${req.sasCode}`);
        if (rl) {
          rl.question('Approve this device? [y/N] ', (answer) => {
            const approved = answer.trim().toLowerCase() === 'y';
            try {
              if (daemon.decidePair(req.pendingId, approved)) {
                console.log(approved ? '[pi-go] Device approved and saved to devices.json' : '[pi-go] Device rejected');
              }
            } catch (error) {
              console.error('[pi-go] Cannot save device', error);
            }
          });
        }
      }
    });
    const info = await daemon.start();
    const rel = daemon.updater.getStatus();
    console.log(
      `[pi-go-host] Running headless daemon (${info.hostId}, v${rel.currentVersion}/${rel.currentBuildId}) on http://${info.listenHost}:${info.listenPort}`
    );

    if (cmd === 'pair') {
      const win = daemon.startPairWindow(60);
      console.log(`[pi-go] 60s Rolling Pairing Code : ${win.code}`);
      console.log(`[pi-go] One-Click Pair Link      : ${win.pairLink}`);
    }

    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      process.on(sig, () => {
        rl?.close();
        void daemon.stop().then(() => process.exit(0));
      });
    }
    return;
  }

  console.log('Usage: pi-go <init|supervisor|daemon|pair|status|update|devices|workspaces|service install>');
}

void main();
