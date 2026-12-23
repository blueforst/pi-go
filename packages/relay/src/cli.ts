#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bytesToBase64Url, randomBytes } from '@pi-go/protocol';
import { PiGoRelayServer } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '0.0.0.0';
const relaySecret = process.env.RELAY_SECRET || bytesToBase64Url(randomBytes(24));
const webDistDir = process.env.WEB_DIST_DIR || path.resolve(__dirname, '../../web/dist');
const updatesDir = process.env.UPDATES_DIR || path.resolve(__dirname, '../../../updates');
const dataDir = process.env.RELAY_DATA_DIR || undefined;

const server = new PiGoRelayServer({ port, host, relaySecret, webDistDir, updatesDir, dataDir });

server.start().then(({ port: boundPort, host: boundHost }) => {
  console.log(`[pi-go-relay] Listening on http://${boundHost}:${boundPort}`);
  console.log(`[pi-go-relay] Serving Web UI from: ${webDistDir}`);
  console.log(`[pi-go-relay] Serving Updates from: ${updatesDir}`);
  if (server.hub.policyPath) {
    console.log(`[pi-go-relay] Host Hub policy file: ${server.hub.policyPath}`);
  }
  if (!process.env.RELAY_SECRET) {
    console.log(`[pi-go-relay] Generated ephemeral RELAY_SECRET=${relaySecret}`);
  }
  console.log(`[pi-go-relay] Connect host with: pi-go init --relay wss://<your-domain> --secret <RELAY_SECRET>`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void server.stop().then(() => process.exit(0));
  });
}
