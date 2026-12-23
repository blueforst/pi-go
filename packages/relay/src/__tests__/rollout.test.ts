import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { RelayHostHub, type HubHostView } from '../hub.js';
import type { HostHubTelemetry } from '@pi-go/protocol';

const target = { version: '2.0.0', buildId: 'new', signed: false };
function host(hostId: string, overrides: Partial<HostHubTelemetry> = {}): HubHostView {
  return {
    hostId, hostName: hostId, hostSignPub: 'pub', online: true, connectedAt: '', lastSeenAt: '',
    allowedClientsCount: 1, telemetry: {
      hostVersion: '1.0.0', hostBuildId: 'old', managedBySupervisor: true, trustMode: 'relay',
      updateState: 'idle', autoUpdate: true, activeWorkerCount: 0, ...overrides
    }
  };
}

it('dispatches each parallel update once and does not retry failed releases on every telemetry event', () => {
  const hub = new RelayHostHub();
  hub.updatePolicy({ rolloutStrategy: 'parallel' });
  const hosts = [host('a'), host('b')];
  expect(hub.evaluateRollout(hosts, target)).toHaveLength(2);
  expect(hub.evaluateRollout(hosts, target)).toHaveLength(0);
  expect(hub.evaluateRollout([host('a', { updateState: 'error' }), host('b')], target)).toHaveLength(0);
  expect(hub.getActiveRollout()?.failedHostIds).toEqual(['a']);
  expect(hub.evaluateRollout(hosts, { ...target, buildId: 'fixed' })).toHaveLength(2);
});

it('skips disabled and standalone hosts so they cannot block the rolling queue', () => {
  const hub = new RelayHostHub();
  const hosts = [host('disabled', { updateState: 'disabled' }), host('single', { managedBySupervisor: false }), host('ready')];
  expect(hub.evaluateRollout(hosts, target).map(i => i.hostId)).toEqual(['ready']);
});

it('keeps the rolling slot while a long job is running but releases a lost host', () => {
  vi.useFakeTimers();
  try {
    const hub = new RelayHostHub();
    expect(hub.evaluateRollout([host('a'), host('b')], target)[0]?.hostId).toBe('a');
    vi.advanceTimersByTime(310_000);
    expect(hub.evaluateRollout([host('a', { updateState: 'waiting_idle', activeWorkerCount: 1 }), host('b')], target)).toHaveLength(0);
    vi.advanceTimersByTime(310_000);
    expect(hub.evaluateRollout([host('b')], target)[0]?.hostId).toBe('b');
    expect(hub.getActiveRollout()?.failedHostIds).toEqual(['a']);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps an acknowledged rollback from immediately tripping the same breaker again', () => {
  const hub = new RelayHostHub();
  const failed = host('a', { rollbackFrom: '2.0.0-new' });
  const hosts = [failed, host('b'), host('c')];
  expect(hub.evaluateRollout(hosts, target)).toHaveLength(0);
  expect(hub.getActiveRollout()?.paused).toBe(true);
  hub.updatePolicy({ clearCircuitBreaker: true });
  expect(hub.evaluateRollout(hosts, target).map(i => i.hostId)).toEqual(['b']);
  expect(hub.evaluateRollout(hosts, target)).toHaveLength(0);
  expect(hub.getActiveRollout()?.paused).toBe(false);
  expect(hub.evaluateRollout([failed, host('b', { rollbackFrom: '2.0.0-new' }), host('c')], target)).toHaveLength(0);
  expect(hub.getActiveRollout()?.paused).toBe(true);
});

it('rejects invalid selections and flags before dispatching any fleet commands', async () => {
  const { PiGoRelayServer } = await import('../server.js');
  const relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'local' });
  const { port } = await relay.start();
  const send = vi.spyOn(relay, 'sendHubCommand');
  try {
    const post = (endpoint: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/hub/${endpoint}`, {
      method: 'POST', headers: { 'x-relay-secret': 'local', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    for (const hostIds of [[], [' '], 'one', ['a', 0]]) {
      const response = await post('hosts/command', { hostIds, command: { action: 'pi_update' } });
      expect(response.status).toBe(400);
      expect((await post('rollout', { hostIds })).status).toBe(400);
    }
    expect((await post('rollout', { force: 'false' })).status).toBe(400);
    expect((await post('hosts/command', { command: { action: 'host_apply_update', force: 'false' } })).status).toBe(400);
    expect(send).not.toHaveBeenCalled();
    expect((await post('hosts/command', { command: { action: 'pi_inspect' } })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    send.mockRestore();
    await relay.stop();
  }
});

it('preserves damaged policy files and pauses automatic rollouts without taking the Relay offline', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-hub-policy-'));
  const policyPath = path.join(dataDir, 'policy.json');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const raw of ['{', '{}', '{"hostUpdateMode":"invalid"}']) {
      fs.writeFileSync(policyPath, raw);
      const hub = new RelayHostHub({ dataDir });
      expect(hub.getPolicy().hostUpdateMode).toBe('paused');
      expect(hub.evaluateRollout([host('a')], target)).toHaveLength(0);
      expect(() => hub.updatePolicy({ hostUpdateMode: 'auto' })).toThrow('HUB_POLICY_UNAVAILABLE');
      expect(fs.readFileSync(policyPath, 'utf8')).toBe(raw);
    }
    fs.writeFileSync(policyPath, JSON.stringify(new RelayHostHub().getPolicy()));
    expect(new RelayHostHub({ dataDir }).evaluateRollout([host('a')], target)).toHaveLength(1);
  } finally {
    log.mockRestore();
    fs.rmSync(dataDir, { force: true, recursive: true });
  }
});

it('reports a failed admin policy save and keeps the previous policy in memory', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-hub-save-'));
  const hub = new RelayHostHub({ dataDir });
  const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
  try {
    const previous = hub.getPolicy();
    expect(() => hub.updatePolicy({ hostUpdateMode: 'manual' })).toThrow('disk full');
    expect(hub.getPolicy()).toEqual(previous);
    expect(fs.readdirSync(dataDir)).toEqual([]);
  } finally {
    rename.mockRestore();
    fs.rmSync(dataDir, { force: true, recursive: true });
  }
});
