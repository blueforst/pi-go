import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRelayManifest, sha256Hex, utf8ToBytes, type RelayHubPolicy } from '@pi-go/protocol';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { runHostSupervisor, type SupervisorEvent } from '../supervisor.js';
import { packTarGz } from '../tarball.js';
import { HostUpdater, ReleaseStateManager, type HostUpdaterOptions } from '../updater.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-update-recovery-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(root, { force: true, recursive: true });
});

it.each([
  ['silent', 'setTimeout(() => process.exit(0), 650)'],
  ['exits early', 'process.exit(0)']
])('rolls back a candidate that never reports healthy (%s)', async (_, code) => {
  const releases = new ReleaseStateManager(root);
  const pending = {
    releaseId: '2.0.0-next', version: '2.0.0', buildId: 'next', entryPath: 'entry.mjs',
    installedAt: new Date().toISOString(), sha256: '0'.repeat(64)
  };
  fs.mkdirSync(releases.getSlotDir(pending.releaseId), { recursive: true });
  fs.writeFileSync(releases.resolveEntryPath(pending), code);
  releases.save({ pending, bootAttempt: 0, updatedAt: pending.installedAt });
  const builtinEntryPath = path.join(root, 'builtin.mjs');
  fs.writeFileSync(builtinEntryPath, 'process.exit(0)');
  const events: SupervisorEvent[] = [];
  await runHostSupervisor({
    configDir: root, builtinEntryPath, maxBootAttempts: 2, healthFallbackMs: 200,
    crashBackoffMs: 0, onEvent: event => events.push(event)
  });
  expect(events.filter(e => e.type === 'promoted')).toHaveLength(0);
  expect(events.filter(e => e.type === 'spawn').map(e => e.releaseId)).toEqual([pending.releaseId, pending.releaseId, 'builtin']);
  expect(releases.load().rollbackFrom).toBe(pending.releaseId);
});

function releaseFixture() {
  vi.useFakeTimers();
  vi.stubEnv('PI_GO_UPDATE_REQUIRE_SIGNED', '');
  const bytes = packTarGz([{ path: 'entry.mjs', content: utf8ToBytes('process.exit(0)') }]);
  const manifest = createRelayManifest({
    schemaVersion: 1, target: 'host', version: '2.0.0', buildId: 'next', publishedAt: new Date().toISOString(),
    artifact: { url: '/updates/host/bundle.tar.gz', sha256: sha256Hex(bytes), size: bytes.length }
  });
  return { bytes, manifest };
}

function setup(managedBySupervisor = true, intercept?: (url: string, options?: RequestInit) => Promise<Response> | undefined) {
  const { bytes, manifest } = releaseFixture();
  const restart = vi.fn();
  const confirm = vi.fn<NonNullable<HostUpdaterOptions['confirmRelayRestart']>>(async () => true);
  const state = { active: 0, published: true, piUpdating: false, buildId: manifest.payload.buildId, blocker: '', auto: true };
  const updater = new HostUpdater({
    configDir: root, getRelayUrl: () => 'https://relay.test', getTrustedPublicKeys: () => [],
    getAutoUpdate: () => state.auto, isRelayTrusted: () => true, managedBySupervisor,
    getActiveWorkerCount: () => state.active, isPiUpdating: () => state.piUpdating,
    getRestartBlocker: () => state.blocker,
    confirmRelayRestart: confirm,
    currentIdentity: { version: '1.0.0', buildId: 'old' },
    pollIntervalMs: 0, idleWaitPollMs: 100, restartDelayMs: 50, onRequestRestart: restart,
    fetchImpl: async (url, options) => intercept?.(String(url), options) ?? (String(url).endsWith('.json')
      ? state.published
        ? Response.json({ ...manifest, payload: { ...manifest.payload, buildId: state.buildId } })
        : new Response(null, { status: 404 })
      : new Response(Buffer.from(bytes)))
  });
  return { updater, state, restart, confirm };
}

it('protects a prompt during cold lookup, a pending upload and a damaged session across the restart deadline', async () => {
  const { bytes, manifest } = releaseFixture();
  const store = new HostStore(path.join(root, 'host'));
  store.loadOrCreateConfig({ relayUrl: 'https://relay.test', relaySecret: 'local-test' });
  const ws = store.addWorkspace(root, 'ws');
  const indexer = new ReadOnlySessionIndexer(path.join(root, 'sessions'));
  const file = indexer.createSessionFile('first', root);
  let proceed!: () => void;
  const hold = new Promise<void>(resolve => { proceed = resolve; });
  vi.spyOn(indexer, 'withSessionLookup').mockImplementationOnce(async (_id, run) => {
    await hold;
    return run();
  });
  const exit = vi.fn();
  const host = new PiGoHostDaemon({
    store, indexer, managedBySupervisor: true, forceMockPi: true, onUpdateExit: exit,
    currentReleaseIdentity: { version: '1.0.0', buildId: 'old' },
    piConfig: new PiConfigManager(path.join(root, 'agent')),
    fetchImpl: async url => String(url).endsWith('.json') ? Response.json(manifest) : new Response(Buffer.from(bytes))
  });
  const status = () => host.updater.getStatus();
  try {
    expect((await host.updater.applyStagedUpdate()).state).toBe('restarting');
    const pending = host['dispatchRpc']({
      id: 'send', method: 'sessions.prompt', params: { sessionId: 'first', text: 'hello' }
    });
    await vi.advanceTimersByTimeAsync(260);
    expect(status()).toMatchObject({ state: 'waiting_idle', activeWorkerCount: 0 });
    expect(status().waitingReason).toContain('会话');
    const params = { target: { workspaceId: ws.id }, name: 'draft', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const upload = await host['dispatchRpc']({ id: 'begin', method: 'attachments.begin', params }) as { uploadId: string };
    proceed();
    await expect(pending).resolves.toMatchObject({ disposition: 'started' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(status().waitingReason).toContain('附件');
    const saved = fs.readFileSync(file);
    fs.writeFileSync(file, '');
    await host['dispatchRpc']({ id: 'cancel', method: 'attachments.cancel', params: upload });
    await vi.advanceTimersByTimeAsync(3000);
    expect(status().waitingReason).toContain('会话文件');
    expect(exit).not.toHaveBeenCalled();
    expect(host.updater.releases.load().pending).toBeUndefined();
    fs.writeFileSync(file, saved);
    await vi.advanceTimersByTimeAsync(3500);
    expect(exit).toHaveBeenCalledOnce();
    expect(host.updater.releases.load().pending?.buildId).toBe('next');
  } finally {
    proceed();
    await host.stop();
  }
});

it('cancels a partial package on stop without writing it or scheduling a restart', async () => {
  const cancel = vi.fn();
  let reached!: () => void;
  const reading = new Promise<void>(resolve => { reached = resolve; });
  const { updater, restart } = setup(true, url => url.endsWith('.json') ? undefined :
    Promise.resolve(new Response(new ReadableStream({
      pull() { reached(); },
      cancel
    }))));
  const applying = updater.applyStagedUpdate();
  await reading;
  updater.stop();
  await applying;
  expect(cancel).toHaveBeenCalledOnce();
  expect(fs.existsSync(updater.releases.releasesDir)).toBe(false);
  expect(restart).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects late responses from a previous Host lifetime after restarting', async () => {
  let respond!: (res: Response) => void;
  let first = true;
  const late = new Promise<Response>(resolve => { respond = resolve; });
  const { updater, restart } = setup(true, () => {
    if (!first) return;
    first = false;
    return late;
  });
  const old = updater.applyStagedUpdate();
  updater.stop();
  updater.start();
  const current = await updater.checkForUpdate({ applyIfAvailable: false });
  expect(current.stagedBuildId).toBe('next');
  respond(new Response(null, { status: 404 }));
  await old;
  await vi.advanceTimersByTimeAsync(100);
  expect(updater.getStatus()).toMatchObject({ state: 'staged', stagedBuildId: 'next' });
  expect(restart).not.toHaveBeenCalled();
  updater.stop();
});

it.each(['checking', 'downloading', 'waiting_idle', 'restarting'])(
  'honors disabling automatic updates while %s without deleting the staged build', async phase => {
    let disabled = false;
    const { updater, state, restart } = setup(true, () => {
      if (!disabled && updater.getStatus().state === phase) disable();
      return undefined;
    });
    function disable() {
      disabled = true;
      state.auto = false;
      updater.onConfigChanged();
    }
    if (phase === 'waiting_idle') state.active = 1;
    await updater.checkForUpdate();
    if (phase === 'waiting_idle' || phase === 'restarting') {
      expect(updater.getStatus().state).toBe(phase);
      disable();
    }
    state.active = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(updater.getStatus()).toMatchObject({ autoUpdate: false, state: 'staged', stagedBuildId: 'next' });
    expect(updater.releases.load().pending).toBeUndefined();
    expect(restart).not.toHaveBeenCalled();
    state.auto = true;
    updater.onConfigChanged();
    await vi.advanceTimersByTimeAsync(300);
    expect(restart).toHaveBeenCalledOnce();
    updater.stop();
  }
);

it('keeps an explicit install request across a settings change and a manual refresh', async () => {
  const { updater, state, restart } = setup();
  state.active = 1;
  await updater.applyStagedUpdate();
  state.auto = false;
  updater.onConfigChanged();
  expect((await updater.checkForUpdate({ applyIfAvailable: false })).state).toBe('waiting_idle');
  state.active = 0;
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).toHaveBeenCalledOnce();
  updater.stop();
});

function policy(hostUpdateMode: RelayHubPolicy['hostUpdateMode']): RelayHubPolicy {
  return { hostUpdateMode, rolloutStrategy: 'rolling', pauseOnRollback: true, piAutoUpdate: false, updatedAt: new Date().toISOString() };
}

it('lets Relay take over a local automatic wait and requires explicit dispatch even in auto mode', async () => {
  const { updater, state, restart } = setup();
  state.active = 1;
  await updater.checkForUpdate();
  expect(updater.getStatus().state).toBe('waiting_idle');
  updater.setRelayPolicy(policy('auto'));
  state.active = 0;
  expect((await updater.checkForUpdate()).state).toBe('staged');
  await vi.advanceTimersByTimeAsync(500);
  expect(restart).not.toHaveBeenCalled();
  await updater.checkForUpdate({ applyIfAvailable: true });
  await vi.advanceTimersByTimeAsync(200);
  expect(restart).toHaveBeenCalledOnce();
  updater.stop();
});

it.each(['version', 'buildId', 'sha256'])('requires the exact release scheduled by Relay even under force (%s)', async key => {
  const { updater, restart } = setup();
  updater.setRelayPolicy(policy('auto'));
  const rollout = { automatic: false, version: '2.0.0', buildId: 'next', [key]: 'changed' };
  const status = await updater.checkForUpdate({ rollout, applyIfAvailable: true, force: true });
  expect(status).toMatchObject({ state: 'staged', lastError: expect.stringContaining('清单已变更') });
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.releases.load().pending).toBeUndefined();
  updater.stop();
});

it.each([0, 1])('cancels an automatic rollout on manual policy, but permits a fresh manual one (busy=%i)', async active => {
  const { updater, state, restart } = setup();
  const rollout = { version: '2.0.0', buildId: 'next', automatic: true };
  updater.setRelayPolicy(policy('auto'));
  state.active = active;
  const before = await updater.checkForUpdate({ applyIfAvailable: true, rollout });
  expect(before.state).toBe(active ? 'waiting_idle' : 'restarting');
  updater.setRelayPolicy(policy('manual'));
  state.active = 0;
  await vi.advanceTimersByTimeAsync(500);
  expect(updater.getStatus().state).toBe('staged');
  expect(restart).not.toHaveBeenCalled();
  await updater.checkForUpdate({ applyIfAvailable: true, rollout: { ...rollout, automatic: false } });
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).toHaveBeenCalledOnce();
  updater.stop();
});

it.each([false, undefined])('keeps the running version if the final Relay check is not affirmative (%s)', async allowed => {
  const { updater, confirm, restart } = setup();
  updater.setRelayPolicy(policy('auto'));
  confirm.mockResolvedValueOnce(allowed);
  const rollout = { version: '2.0.0', buildId: 'next', automatic: true };
  await updater.checkForUpdate({ applyIfAvailable: true, rollout });
  await vi.advanceTimersByTimeAsync(300);
  expect(confirm).toHaveBeenCalledOnce();
  expect(restart).not.toHaveBeenCalled();
  expect(updater.releases.load().pending).toBeUndefined();
  expect(updater.getStatus().lastError).toContain('Relay');
  updater.stop();
});

it('rechecks activity after Relay answers and asks again after the task finishes', async () => {
  const { updater, state, confirm, restart } = setup();
  updater.setRelayPolicy(policy('auto'));
  confirm.mockImplementationOnce(async () => { state.active = 1; return true; });
  const rollout = { version: '2.0.0', buildId: 'next', automatic: true };
  await updater.checkForUpdate({ applyIfAvailable: true, rollout });
  await vi.advanceTimersByTimeAsync(300);
  expect(updater.getStatus().state).toBe('waiting_idle');
  expect(restart).not.toHaveBeenCalled();
  state.active = 0;
  await vi.advanceTimersByTimeAsync(300);
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(restart).toHaveBeenCalledOnce();
  updater.stop();
});

it.each([0, 55])('accepts a newer dispatch while an earlier automatic restart is pending (%i ms)', async elapsed => {
  const { updater, state, confirm, restart } = setup();
  updater.setRelayPolicy(policy('auto'));
  let respond: ((result: boolean) => void) | undefined;
  if (elapsed) confirm.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  const rollout = { version: '2.0.0', buildId: 'next', automatic: true };
  await updater.checkForUpdate({ applyIfAvailable: true, rollout });
  await vi.advanceTimersByTimeAsync(elapsed);
  state.buildId = 'newer';
  const newer = { ...rollout, buildId: state.buildId };
  await updater.checkForUpdate({ applyIfAvailable: true, rollout: newer });
  if (elapsed) expect(confirm.mock.calls[0]?.[1].aborted).toBe(true);
  respond?.(true);
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).toHaveBeenCalledOnce();
  expect(updater.releases.load().pending?.buildId).toBe('newer');
  updater.stop();
});

it('rechecks idle status at the actual restart and switches once after the new job completes', async () => {
  const { updater, state, restart } = setup();
  expect((await updater.applyStagedUpdate()).state).toBe('restarting');
  state.active = 1;
  await vi.advanceTimersByTimeAsync(200);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.releases.load().pending).toBeUndefined();
  expect(updater.getStatus().state).toBe('waiting_idle');
  state.active = 0;
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).toHaveBeenCalledTimes(1);
  expect(updater.releases.load().pending?.buildId).toBe('next');
  updater.stop();
});

it('updates the waiting reason while an upload finishes and rechecks a withdrawn release before exit', async () => {
  const { updater, state, restart } = setup();
  expect((await updater.applyStagedUpdate()).state).toBe('restarting');
  state.blocker = 'upload';
  await vi.advanceTimersByTimeAsync(150);
  expect(updater.getStatus()).toMatchObject({ state: 'waiting_idle', waitingReason: 'upload', activeWorkerCount: 0 });
  state.blocker = 'writing';
  await vi.advanceTimersByTimeAsync(100);
  expect(updater.getStatus().waitingReason).toBe('writing');
  state.published = false;
  state.blocker = '';
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.releases.load().pending).toBeUndefined();
  expect(updater.getStatus().waitingReason).toBeUndefined();
  expect(updater.getStatus().stagedVersion).toBeUndefined();
  updater.stop();
});

it('does not exit a standalone daemon even on a forced apply', async () => {
  const { updater, restart } = setup(false);
  const status = await updater.applyStagedUpdate({ force: true });
  await vi.advanceTimersByTimeAsync(200);
  expect(restart).not.toHaveBeenCalled();
  expect(status.lastError).toMatch(/supervisor/i);
  expect(updater.releases.load().pending).toBeUndefined();
  updater.stop();
});

it('discards a withdrawn manifest before applying a previously downloaded release', async () => {
  const { updater, state, restart } = setup();
  expect((await updater.checkForUpdate({ applyIfAvailable: false })).state).toBe('staged');
  state.published = false;
  await updater.applyStagedUpdate();
  await vi.advanceTimersByTimeAsync(200);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.getStatus().stagedVersion).toBeUndefined();
  expect(updater.getStatus().availableVersion).toBeUndefined();
  updater.stop();
});

it('respects a circuit breaker arriving while a worker is still busy', async () => {
  const { updater, state, restart } = setup();
  state.active = 1;
  expect((await updater.applyStagedUpdate()).state).toBe('waiting_idle');
  updater.setRelayPolicy({
    hostUpdateMode: 'auto', rolloutStrategy: 'parallel', pauseOnRollback: true,
    pausedReleaseId: '2.0.0-next', piAutoUpdate: false, updatedAt: new Date().toISOString()
  });
  state.active = 0;
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.releases.load().pending).toBeUndefined();
  updater.stop();
});

it('waits for Pi installation and never silently substitutes a different build during the wait', async () => {
  const { updater, state, restart } = setup();
  state.piUpdating = true;
  expect((await updater.applyStagedUpdate()).state).toBe('waiting_idle');
  state.buildId = 'replacement';
  state.piUpdating = false;
  await vi.advanceTimersByTimeAsync(300);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.getStatus()).toMatchObject({ state: 'staged', stagedBuildId: 'replacement' });
  expect(updater.releases.load().pending).toBeUndefined();
  updater.stop();
});

it('reports a disk failure while committing the restart without taking the daemon offline', async () => {
  const { updater, restart } = setup();
  await updater.applyStagedUpdate();
  vi.spyOn(updater.releases, 'save').mockImplementationOnce(() => { throw new Error('disk full'); });
  await vi.advanceTimersByTimeAsync(100);
  expect(updater.getStatus()).toMatchObject({ state: 'error', lastError: expect.stringContaining('disk full') });
  expect(restart).not.toHaveBeenCalled();
  updater.stop();
});

function installed(releases: ReleaseStateManager, buildId: string) {
  const slot = {
    releaseId: '1.0.0-' + buildId, version: '1.0.0', buildId, entryPath: 'entry.mjs',
    installedAt: new Date().toISOString(), sha256: 'a'.repeat(64)
  };
  const dir = releases.getSlotDir(slot.releaseId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify(slot));
  fs.writeFileSync(releases.resolveEntryPath(slot), 'process.exit(0)');
  return slot;
}

it.each([
  '{"active":',
  '[]',
  '{"active":{"releaseId":"../bad"},"bootAttempt":0}',
  '{"bootAttempt":-2}'
])('preserves installed slots and refuses to update over invalid release state (%s)', async raw => {
  const { updater, restart } = setup();
  const releases = updater.releases;
  const previous = installed(releases, 'previous');
  fs.writeFileSync(releases.statePath, raw);
  await updater.applyStagedUpdate({ force: true });
  await vi.advanceTimersByTimeAsync(200);
  expect(fs.existsSync(releases.resolveEntryPath(previous))).toBe(true);
  expect(fs.readFileSync(releases.statePath, 'utf8')).toBe(raw);
  expect(updater.getStatus()).toMatchObject({ state: 'error', lastError: expect.stringContaining('state.json') });
  expect(restart).not.toHaveBeenCalled();
  updater.stop();
});

it('does not lose the last known good slot if state is damaged before the final idle check', async () => {
  const { updater, restart } = setup();
  const releases = updater.releases;
  const active = installed(releases, 'old');
  releases.save({ active, bootAttempt: 0, updatedAt: active.installedAt });
  expect((await updater.applyStagedUpdate()).state).toBe('restarting');
  fs.writeFileSync(releases.statePath, 'truncated');
  await vi.advanceTimersByTimeAsync(100);
  expect(fs.readFileSync(releases.statePath, 'utf8')).toBe('truncated');
  expect(restart).not.toHaveBeenCalled();
  expect(updater.getStatus().state).toBe('error');
  updater.stop();
});

it('can serve from the builtin Host while keeping an unreadable release registry for repair', async () => {
  const releases = new ReleaseStateManager(root);
  fs.mkdirSync(releases.releasesDir);
  fs.writeFileSync(releases.statePath, 'interrupted write');
  const builtinEntryPath = path.join(root, 'builtin.mjs');
  fs.writeFileSync(builtinEntryPath, 'process.exit(0)');
  const events: SupervisorEvent[] = [];
  await runHostSupervisor({ configDir: root, builtinEntryPath, onEvent: e => events.push(e) });
  expect(events).toEqual([
    expect.objectContaining({ type: 'state_error', message: expect.stringContaining('state.json') }),
    expect.objectContaining({ type: 'spawn', releaseId: 'builtin' })
  ]);
  expect(() => releases.save({ bootAttempt: 0, updatedAt: new Date().toISOString() })).toThrow('state.json');
  expect(fs.readFileSync(releases.statePath, 'utf8')).toBe('interrupted write');
});

it.each(['attempt', 'promotion', 'rollback'])('keeps a known good Host running when saving %s fails', async phase => {
  const releases = new ReleaseStateManager(root);
  const previous = installed(releases, 'good');
  const pending = installed(releases, 'new');
  fs.writeFileSync(releases.resolveEntryPath(pending),
    'process.send({type:"pigo_host_healthy"});setTimeout(() => process.exit(1), 1500)');
  releases.save({ previous, pending, bootAttempt: phase === 'rollback' ? 2 : 0, updatedAt: pending.installedAt });
  const original = ReleaseStateManager.prototype.save;
  vi.spyOn(ReleaseStateManager.prototype, 'save').mockImplementation(function (this: ReleaseStateManager, next) {
    if (phase === 'promotion' && next.pending) return original.call(this, next);
    throw new Error('disk full');
  });
  const events: SupervisorEvent[] = [];
  await runHostSupervisor({
    configDir: root, builtinEntryPath: path.join(root, 'builtin.mjs'), healthConfirmDelayMs: 20,
    crashBackoffMs: 0, onEvent: e => events.push(e), signal: AbortSignal.timeout(3_000)
  });
  expect(events.filter(e => e.type === 'state_error')).toEqual([{ type: 'state_error', message: 'disk full' }]);
  expect(events.filter(e => e.type === 'spawn').map(e => e.releaseId)).toEqual(
    phase === 'promotion' ? [pending.releaseId, previous.releaseId] : [previous.releaseId]);
  expect(events.some(e => e.type === 'promoted' || e.type === 'rollback')).toBe(false);
  expect(releases.load()).toMatchObject({ previous, pending });
});

it('bounds shutdown even if the daemon ignores termination', async () => {
  const builtinEntryPath = path.join(root, 'builtin.mjs');
  const ready = path.join(root, 'ready');
  fs.writeFileSync(builtinEntryPath,
    'import fs from "node:fs"; process.on("SIGTERM", () => {}); fs.writeFileSync(' +
    JSON.stringify(ready) + ', "ready"); setTimeout(() => process.exit(0), 4500)');
  const controller = new AbortController();
  const running = runHostSupervisor({
    configDir: root, builtinEntryPath, shutdownGraceMs: 80, signal: controller.signal
  });
  try {
    await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 2000 });
  } finally {
    controller.abort();
  }
  const start = Date.now();
  await running;
  expect(Date.now() - start).toBeLessThan(2_000);
});

it('rechecks a staged entry after acknowledgement and can retry the same build', async () => {
  const { updater, restart } = setup();
  expect((await updater.applyStagedUpdate()).state).toBe('restarting');
  const entry = path.join(updater.releases.getSlotDir('2.0.0-next'), 'entry.mjs');
  fs.unlinkSync(entry);
  await vi.advanceTimersByTimeAsync(100);
  expect(restart).not.toHaveBeenCalled();
  expect(updater.getStatus().state).toBe('error');
  expect(updater.releases.load().pending).toBeUndefined();
  expect((await updater.applyStagedUpdate()).state).toBe('restarting');
  await vi.advanceTimersByTimeAsync(100);
  expect(fs.existsSync(entry)).toBe(true);
  expect(restart).toHaveBeenCalledTimes(1);
  updater.stop();
});

it('restores an earlier download if committing a replacement fails', async () => {
  const first = setup();
  await first.updater.checkForUpdate({ applyIfAvailable: false });
  first.updater.stop();
  const { updater } = setup();
  const dir = updater.releases.getSlotDir('2.0.0-next');
  const original = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (path.basename(String(from)) === 'next' && to === dir) throw new Error('disk full');
    return original(from, to);
  });
  const result = await updater.checkForUpdate({ applyIfAvailable: false });
  spy.mockRestore();
  expect(result).toMatchObject({ state: 'error', lastError: expect.stringContaining('disk full') });
  expect(fs.readFileSync(path.join(dir, 'entry.mjs'), 'utf8')).toBe('process.exit(0)');
  expect(fs.readdirSync(updater.releases.releasesDir)).toEqual(['2.0.0-next']);
  updater.stop();
});

it('prunes only recognizable unreferenced releases', async () => {
  const { updater } = setup();
  const releases = updater.releases;
  const active = installed(releases, 'old');
  const previous = installed(releases, 'previous');
  const expired = installed(releases, 'expired');
  releases.save({ active, previous, bootAttempt: 0, updatedAt: active.installedAt });
  const other = path.join(releases.releasesDir, 'manual-backup');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'release.json'), JSON.stringify(expired));
  expect((await updater.checkForUpdate({ applyIfAvailable: false })).state).toBe('staged');
  expect(fs.existsSync(other)).toBe(true);
  expect(fs.existsSync(releases.resolveEntryPath(active))).toBe(true);
  expect(fs.existsSync(releases.resolveEntryPath(previous))).toBe(true);
  expect(fs.existsSync(releases.resolveEntryPath(expired))).toBe(false);
  updater.stop();
});

it('leaves a colliding user directory untouched when staging a release', async () => {
  const { updater, restart } = setup();
  const dir = updater.releases.getSlotDir('2.0.0-next');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'preserve');
  await updater.applyStagedUpdate();
  await vi.advanceTimersByTimeAsync(100);
  expect(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8')).toBe('preserve');
  expect(updater.getStatus().state).toBe('error');
  expect(restart).not.toHaveBeenCalled();
  updater.stop();
});
