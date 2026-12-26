import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { HostStore } from '../store.js';

let root: string;
let store: HostStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-store-'));
  store = new HostStore(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const device = { id: 'new', name: 'Phone', publicKey: 'phone-key', platform: 'web' };

it.each(['devices', 'workspaces', 'session-meta'])('leaves damaged %s intact on mutation', name => {
  const filename = path.join(root, name + '.json');
  const write = () => {
    if (name === 'devices') return store.addOrUpdateDevice(device);
    if (name === 'workspaces') return store.addWorkspace(root);
    return store.setSessionMeta('s', { pinned: true });
  };
  for (const raw of ['{"truncated":', 'null', name === 'session-meta' ? '[]' : '[{}]']) {
    fs.writeFileSync(filename, raw);
    expect(write).toThrow('HOST_STORE_INVALID');
    expect(fs.readFileSync(filename, 'utf8')).toBe(raw);
  }
});

it('preserves registered devices when the disk temporarily fails to read them', () => {
  store.addOrUpdateDevice(device);
  const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('I/O error'), { code: 'EIO' });
  });
  expect(() => store.addOrUpdateDevice({ ...device, id: 'second', publicKey: 'another' })).toThrow('HOST_STORE_UNREADABLE');
  read.mockRestore();
  expect(store.listDevices().map(d => d.id)).toEqual(['new']);
});

it('does not replace CLI changes with the daemon startup config or expose settings after failed writes', async () => {
  const daemon = new PiGoHostDaemon({ store, forceMockPi: true });
  const update = (titleSummaryModel: string) => daemon['dispatchRpc']({
    id: 'settings', method: 'host.updateSettings', params: { titleSummaryModel }
  });
  try {
    const saved = store.loadOrCreateConfig();
    store.saveConfig({ ...saved, hostName: 'CLI rename', autoUpdate: false });
    await update('first');
    expect(store.loadOrCreateConfig()).toMatchObject({ hostName: 'CLI rename', autoUpdate: false, titleSummaryModel: 'first' });
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(update('second')).rejects.toThrow('disk full');
    expect(daemon.config.titleSummaryModel).toBe('first');
    expect(store.loadOrCreateConfig().titleSummaryModel).toBe('first');
    expect(fs.readdirSync(root).filter(f => f.includes('.tmp.'))).toEqual([]);
    fs.writeFileSync(store.configPath, '{');
    await expect(update('third')).rejects.toThrow('HOST_CONFIG_INVALID');
    expect(fs.readFileSync(store.configPath, 'utf8')).toBe('{');
  } finally {
    await daemon.stop();
  }
});

it('saves the fleet switch on top of the latest CLI changes and publishes only successful writes', async () => {
  const daemon = new PiGoHostDaemon({ store, forceMockPi: true });
  const update = (enabled: boolean) => daemon['dispatchRpc']({
    id: 'mode', method: 'devices.setFleetSync', params: { enabled }
  });
  try {
    const old = store.loadOrCreateConfig();
    store.saveConfig({ ...old, hostName: 'New name', titleSummaryModel: 'local/custom' });
    await update(false);
    expect(store.readConfig()).toMatchObject({
      hostName: 'New name', titleSummaryModel: 'local/custom', fleetDeviceSync: false
    });
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(update(true)).rejects.toThrow('disk full');
    expect(daemon.config.fleetDeviceSync).toBe(false);
    expect(store.readConfig()!.fleetDeviceSync).toBe(false);
    fs.writeFileSync(store.devicesPath, '{');
    await expect(update(true)).rejects.toThrow('HOST_STORE_INVALID');
    expect(store.readConfig()!.fleetDeviceSync).toBe(false);
    expect(daemon.config.fleetDeviceSync).toBe(false);
  } finally {
    await daemon.stop();
  }
});

it('keeps the Host alive and reports degraded health until a damaged device registry is repaired', async () => {
  store.loadOrCreateConfig({ listenPort: 0 });
  const daemon = new PiGoHostDaemon({ store, forceMockPi: true });
  try {
    const { listenPort } = await daemon.start();
    const health = () => fetch(`http://127.0.0.1:${listenPort}/healthz`);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.writeFileSync(store.devicesPath, '{');
    expect((await health()).status).toBe(503);
    expect(log).toHaveBeenCalled();
    fs.writeFileSync(store.devicesPath, '[]');
    expect((await health()).status).toBe(200);
  } finally {
    await daemon.stop();
  }
});

it('loads the winning identity if another process finishes first-run setup concurrently', () => {
  const other = new HostStore(path.join(root, 'other')).loadOrCreateConfig();
  vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
    fs.writeFileSync(store.configPath, JSON.stringify(other));
    throw Object.assign(new Error('exists'), { code: 'EEXIST' });
  });
  expect(store.loadOrCreateConfig({ hostName: 'test' })).toMatchObject({ identity: other.identity, hostName: 'test' });
  expect(fs.readdirSync(root).filter(f => f.includes('.init.'))).toEqual([]);
});

it('keeps credentials bound to the configured Relay when startup overrides are merged', () => {
  store.loadOrCreateConfig({ relayUrl: 'wss://relay.example/a/', relaySecret: 'first' });
  expect(store.loadOrCreateConfig({ relayUrl: 'https://relay.example/a' }).relaySecret).toBe('first');
  expect(() => store.loadOrCreateConfig({ relayUrl: 'https://relay.example/b' })).toThrow('RELAY_SECRET_REQUIRED');
  expect(store.readConfig()).toMatchObject({ relayUrl: 'https://relay.example/a', relaySecret: 'first' });
  expect(store.loadOrCreateConfig({ relayUrl: 'https://relay.example/b', relaySecret: 'next' }))
    .toMatchObject({ relayUrl: 'https://relay.example/b', relaySecret: 'next' });
});
