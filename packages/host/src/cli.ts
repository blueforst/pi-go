#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PiGoHostDaemon } from './daemon.js';
import { HostStore } from './store.js';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'status';
  const store = new HostStore();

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
    console.log(`Host Name       : ${cfg.hostName}`);
    console.log(`Host ID         : ${cfg.identity.id}`);
    console.log(`Listen          : ${cfg.listenHost}:${cfg.listenPort}`);
    console.log(`Relay           : ${cfg.relayUrl || '(not configured - LAN/localhost only)'}`);
    console.log(`Trusted Devices : ${store.listDevices().length}`);
    console.log(`Workspaces      : ${store.listWorkspaces().length}`);
    return;
  }

  if (cmd === 'devices') {
    const sub = args[1] || 'list';
    if (sub === 'revoke' && args[2]) {
      const ok = store.revokeDevice(args[2]);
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
Description=Pi-Go Headless Host Daemon
After=network-online.target

[Service]
ExecStart=${process.execPath} ${path.resolve(process.argv[1] || 'pi-go-host')} daemon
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
    const cfg = store.loadOrCreateConfig({
      ...(process.env.PI_GO_HOST_NAME ? { hostName: process.env.PI_GO_HOST_NAME } : {}),
      ...(process.env.PI_GO_RELAY_URL ? { relayUrl: process.env.PI_GO_RELAY_URL } : {}),
      ...(process.env.RELAY_SECRET ? { relaySecret: process.env.RELAY_SECRET } : {}),
      ...(process.env.PI_GO_LISTEN_PORT ? { listenPort: Number(process.env.PI_GO_LISTEN_PORT) } : {})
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
      try {
        const res = await fetch(`${localBase}/healthz`);
        daemonRunning = res.ok;
      } catch {
        daemonRunning = false;
      }

      if (daemonRunning) {
        const startRes = await fetch(`${localBase}/__local/pair/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ttlSec: 60 })
        });
        const win = (await startRes.json()) as { code: string; expiresAt: number; pairLink: string };
        console.log(`[pi-go] Attached to running daemon on ${localBase}`);
        console.log(`[pi-go] 60s Rolling Pairing Code : ${win.code}`);
        console.log(`[pi-go] One-Click Pair Link      : ${win.pairLink}`);
        console.log(`[pi-go] Waiting for incoming pairing request (Ctrl+C to exit)...`);

        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const seen = new Set<string>();
        let asking = false;
        const timer = setInterval(() => {
          if (asking) return;
          void fetch(`${localBase}/__local/pair/pending`)
            .then((r) => r.json() as Promise<{ pending: Array<{ pendingId: string; deviceName: string; platform: string; clientIp: string; sasCode: string }> }>)
            .then(({ pending }) => {
              const next = pending.find((p) => !seen.has(p.pendingId));
              if (!next) return;
              seen.add(next.pendingId);
              asking = true;
              console.log(`\n[pi-go] Incoming pair request from "${next.deviceName}" (${next.platform}, IP ${next.clientIp})`);
              console.log(`[pi-go] 4-digit SAS security fingerprint: ${next.sasCode}`);
              rl.question('Approve this device? [y/N] ', (answer) => {
                const approve = answer.trim().toLowerCase() === 'y';
                void fetch(`${localBase}/__local/pair/decide`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ pendingId: next.pendingId, approve })
                }).then(() => {
                  console.log(approve ? '[pi-go] Device approved and saved to devices.json' : '[pi-go] Device rejected');
                  clearInterval(timer);
                  rl.close();
                  process.exit(0);
                });
              });
            })
            .catch(() => {});
        }, 500);

        process.on('SIGINT', () => {
          clearInterval(timer);
          rl.close();
          process.exit(0);
        });
        return;
      }
    }

    const rl = cmd === 'pair' ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
    const daemon = new PiGoHostDaemon({
      store,
      onPairRequest: (req) => {
        console.log(`\n[pi-go] Incoming pair request from "${req.deviceName}" (${req.platform}, IP ${req.clientIp})`);
        console.log(`[pi-go] 4-digit SAS security fingerprint: ${req.sasCode}`);
        if (rl) {
          rl.question('Approve this device? [y/N] ', (answer) => {
            const approved = answer.trim().toLowerCase() === 'y';
            daemon.decidePair(req.pendingId, approved);
            console.log(approved ? '[pi-go] Device approved and saved to devices.json' : '[pi-go] Device rejected');
          });
        }
      }
    });
    const info = await daemon.start();
    console.log(`[pi-go-host] Running headless daemon (${info.hostId}) on http://${info.listenHost}:${info.listenPort}`);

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

  console.log('Usage: pi-go <init|daemon|pair|status|devices|workspaces|service install>');
}

void main();
