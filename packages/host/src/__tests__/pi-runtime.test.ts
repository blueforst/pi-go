import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PI_PACKAGE, type PiRuntimeInfo, type PiUpdateResult } from '@pi-go/protocol';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { PiRuntimeManager, type ExecRunner } from '../pi-runtime.js';
import { writeInstalledPi } from './helpers/pi-install.js';

const roots: string[] = [];
const binName = process.platform === 'win32' ? 'pi.cmd' : 'pi';
const spec = DEFAULT_PI_PACKAGE + '@1.12.0';

function writePi(root: string, version: string) {
  return writeInstalledPi(root, version.replace(/^v/, ''), version);
}

function fixture(install: (where: string) => void | Promise<void>, latest = '1.12.0', canActivate?: () => boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-runtime-'));
  roots.push(root);
  const desktopRuntimeDir = path.join(root, 'desktop');
  const desktopPi = writePi(desktopRuntimeDir, '1.10.0');
  const execRunner = vi.fn<ExecRunner>(async (bin, args, opts) => {
    if (args[0] === 'view') return { stdout: latest, stderr: '' };
    if (args[0] === '--version') return { stdout: fs.readFileSync(bin, 'utf8'), stderr: '' };
    const prefix = args[args.indexOf('--prefix') + 1]!;
    expect(opts?.cwd).toBe(prefix);
    await install(prefix);
    return { stdout: 'installed', stderr: '' };
  });
  const onActivated = vi.fn();
  const manager = new PiRuntimeManager({ configDir: root, desktopRuntimeDir, execRunner, canActivate, onActivated });
  return { root, manager, desktopPi, execRunner, onActivated };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('managed Pi activation', () => {
  it('reports the exact source of the next Pi command without changing its precedence', async () => {
    const { manager, desktopPi, root } = fixture(() => {});
    const custom = writePi(path.join(root, 'override'), '1.9.0');
    vi.stubEnv('PI_BIN', custom);
    expect(await manager.inspect()).toMatchObject({
      source: 'desktop', binaryPath: desktopPi, managed: true, currentVersion: '1.10.0'
    });
    const local = writePi(manager.managedDir, '1.12.0');
    expect(await manager.inspect()).toMatchObject({
      source: 'host', binaryPath: local, managed: true, currentVersion: '1.12.0'
    });
    expect(await manager.inspect(custom)).toMatchObject({ source: 'custom', binaryPath: custom, managed: false });
    fs.unlinkSync(local);
    fs.unlinkSync(desktopPi);
    expect(manager.resolveExecutable()).toMatchObject({ source: 'env', path: custom, managed: false });
    vi.stubEnv('PI_BIN', '');
    vi.stubEnv('PATH', path.dirname(custom));
    expect(manager.resolveExecutable()).toMatchObject({ source: 'path', path: custom, managed: false });
  });

  it('identifies the selected Pi package even when an unrelated Host manifest remains', async () => {
    const { manager, root } = fixture(() => {});
    const name = '@mariozechner/pi-coding-agent';
    const file = path.join(root, 'separate', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '0.73.1', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'separate', 'package.json'), JSON.stringify({ name, version: '0.73.1' }));
    fs.mkdirSync(manager.managedDir);
    fs.writeFileSync(path.join(manager.managedDir, 'package.json'), JSON.stringify({ dependencies: { [DEFAULT_PI_PACKAGE]: '*' } }));
    expect(await manager.inspect(file)).toMatchObject({ source: 'custom', packageName: name, currentVersion: '0.73.1' });
  });

  it.each(['failed install', 'missing binary', 'broken version', 'wrong version'])(
    'keeps the live runtime intact after %s', async fault => {
      const { manager, root } = fixture(where => {
        if (fault !== 'missing binary') writePi(where, fault === 'wrong version' ? '1.13.0' : 'broken');
        if (fault === 'failed install') throw new Error('offline');
      });
      const old = writePi(manager.managedDir, '1.11.0');
      const result = await manager.installOrUpdate('pi', { packageSpec: spec });
      expect(result.ok).toBe(false);
      expect(result.previousVersion).toBe('1.11.0');
      expect(fs.readFileSync(old, 'utf8')).toBe('1.11.0');
      expect(fs.readdirSync(root).sort()).toEqual(['desktop', 'pi-runtime']);
    }
  );

  it.each(['version', 'name', 'missing', 'malformed'])('keeps the installed Pi when staged package metadata is wrong (%s)', async fault => {
    const { manager } = fixture(where => {
      writePi(where, '1.12.0');
      const file = path.join(where, 'node_modules', DEFAULT_PI_PACKAGE, 'package.json');
      if (fault === 'missing') fs.unlinkSync(file);
      else fs.writeFileSync(file, fault === 'malformed' ? '{' : JSON.stringify({
        name: fault === 'name' ? 'other-pi' : DEFAULT_PI_PACKAGE,
        version: fault === 'version' ? '1.13.0' : '1.12.0'
      }));
    });
    const old = writePi(manager.managedDir, '1.11.0');
    const result = await manager.installOrUpdate();
    expect(result).toMatchObject({ ok: false, previousVersion: '1.11.0', error: expect.stringContaining('包信息') });
    expect(fs.readFileSync(old, 'utf8')).toBe('1.11.0');
  });

  it('checks the staged package for a prerelease tag and ignores unrelated diagnostics', async () => {
    const { manager } = fixture(where => {
      writeInstalledPi(where, '1.13.0-beta.2', 'npm notice 11.3.0\nPi version: v1.13.0-beta.2 (dev)');
    });
    expect(await manager.installOrUpdate('pi', { packageSpec: DEFAULT_PI_PACKAGE + '@beta' }))
      .toMatchObject({ ok: true, currentVersion: '1.13.0-beta.2' });
  });

  it('does not count an old desktop installation as a successful new install', async () => {
    const { manager, desktopPi } = fixture(() => {});
    const result = await manager.installOrUpdate();
    expect(result.ok).toBe(false);
    expect(manager.resolveExecutable()?.path).toBe(desktopPi);
    expect(fs.existsSync(manager.managedDir)).toBe(false);
  });

  it('refreshes workers after publishing the new bin and before asynchronous cleanup', async () => {
    const { manager, onActivated } = fixture(where => { writePi(where, '1.12.0'); });
    const bin = writePi(manager.managedDir, '1.11.0');
    const cleanup = vi.spyOn(fs.promises, 'rm');
    const seen: string[] = [];
    onActivated.mockImplementation(() => seen.push(fs.readFileSync(bin, 'utf8')));
    expect(await manager.installOrUpdate()).toMatchObject({ ok: true });
    expect(seen).toEqual(['1.12.0']);
    expect(onActivated.mock.invocationCallOrder[0]).toBeLessThan(cleanup.mock.invocationCallOrder[0]!);
  });

  it('restores the prior runtime if activation fails after moving the old directory', async () => {
    const { manager, root, onActivated } = fixture(where => { writePi(where, '1.12.0'); });
    const old = writePi(manager.managedDir, '1.11.0');
    const original = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync')
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => { throw new Error('disk locked'); })
      .mockImplementation(original);
    const result = await manager.installOrUpdate();
    expect(rename).toHaveBeenCalledTimes(3);
    expect(onActivated).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('disk locked') });
    expect(fs.readFileSync(old, 'utf8')).toBe('1.11.0');
    expect(fs.readdirSync(root).sort()).toEqual(['desktop', 'pi-runtime']);
  });

  it('does not attribute an in-flight install to a different version', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let preparing!: () => void;
    const started = new Promise<void>(resolve => { preparing = resolve; });
    const { manager } = fixture(async where => {
      writePi(where, 'v1.12.0');
      preparing();
      await gate;
    });
    const old = writePi(manager.managedDir, '1.11.0');
    const first = manager.installOrUpdate('pi', { packageSpec: spec });
    const second = manager.installOrUpdate('pi', { packageSpec: DEFAULT_PI_PACKAGE + '@1.14.0' });
    await started;
    release();
    expect(fs.readFileSync(old, 'utf8')).toBe('1.11.0');
    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatchObject({ ok: true, currentVersion: '1.12.0', binaryPath: old });
    expect(b).toMatchObject({ ok: false, packageSpec: DEFAULT_PI_PACKAGE + '@1.14.0' });
    expect(fs.readFileSync(old, 'utf8')).toBe('v1.12.0');
  });

  it('does not run a second installer in the same Host profile', async () => {
    let started!: () => void;
    const preparing = new Promise<void>(resolve => { started = resolve; });
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const { manager, root, execRunner } = fixture(async where => {
      writePi(where, '1.12.0');
      started();
      await wait;
    });
    const other = () => new PiRuntimeManager({ configDir: root, execRunner });
    writePi(manager.managedDir, '1.11.0');
    const first = manager.installOrUpdate();
    await preparing;
    try {
      expect((await other().inspect()).currentVersion).toBe('1.11.0');
      expect(await other().installOrUpdate()).toMatchObject({ ok: false, error: expect.stringContaining('正在安装') });
    } finally {
      resume();
      await first;
    }
    expect((await other().inspect()).currentVersion).toBe('1.12.0');
    expect(execRunner.mock.calls.filter(([, args]) => args[0] === 'install')).toHaveLength(1);
  });

  it('preserves the backup path if the original name cannot be restored', async () => {
    const { manager, root } = fixture(where => { writePi(where, '1.12.0'); });
    writePi(manager.managedDir, '1.11.0');
    const original = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(original)
      .mockImplementation(() => { throw new Error('locked'); });
    const result = await manager.installOrUpdate();
    const temp = fs.readdirSync(root).find(entry => entry.startsWith('.pi-runtime-update-'))!;
    const backup = path.join(root, temp, 'previous');
    expect(result.ok).toBe(false);
    expect(result.error).toContain(backup);
    expect(fs.readFileSync(path.join(backup, 'node_modules', '.bin', binName), 'utf8')).toBe('1.11.0');
    vi.restoreAllMocks();
    const restarted = new PiRuntimeManager({ configDir: root });
    expect(restarted.resolveExecutable()?.source).toBe('host');
    await vi.waitFor(() => expect(fs.existsSync(path.join(root, temp))).toBe(false));
  });

  it('recovers a previous process with the same PID without touching other directories', async () => {
    const { root, execRunner } = fixture(() => {});
    const stage = (id?: string) => {
      const dir = fs.mkdtempSync(path.join(root, '.pi-runtime-update-'));
      if (id) fs.writeFileSync(path.join(dir, '.pi-go-host-install-v1'), id);
      writePi(path.join(dir, 'previous'), '1.11.0');
      writePi(path.join(dir, 'next'), '1.12.0');
      return dir;
    };
    const unrelated = [stage(), stage('pi'), stage('1'.repeat(100)), stage('0-extra')];
    const stale = stage(process.pid + '-1000000000000');
    const manager = new PiRuntimeManager({ configDir: root, execRunner });
    expect(await manager.inspect()).toMatchObject({ source: 'host', currentVersion: '1.11.0' });
    await vi.waitFor(() => expect(fs.existsSync(stale)).toBe(false));
    const ambiguous = stage('0');
    const restart = new PiRuntimeManager({ configDir: root, execRunner });
    expect((await restart.inspect()).currentVersion).toBe('1.11.0');
    for (const dir of [...unrelated, ambiguous]) {
      expect(fs.readdirSync(dir)).toEqual(expect.arrayContaining(['previous', 'next']));
    }
  });

  it('leaves unexpected files at the managed path intact', async () => {
    const { manager } = fixture(where => { writePi(where, '1.12.0'); });
    fs.writeFileSync(manager.managedDir, 'keep');
    expect(await manager.installOrUpdate()).toMatchObject({ ok: false });
    expect(fs.readFileSync(manager.managedDir, 'utf8')).toBe('keep');
  });

  it('rechecks busy sessions just before changing the installed directory', async () => {
    let busy = false;
    const { manager } = fixture(where => {
      writePi(where, '1.12.0');
      busy = true;
    }, undefined, () => !busy);
    const old = writePi(manager.managedDir, '1.11.0');
    const result = await manager.installOrUpdate();
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('会话') });
    expect(fs.readFileSync(old, 'utf8')).toBe('1.11.0');
  });

  it('does not claim a managed update can replace an explicit custom command', async () => {
    const { manager, desktopPi, execRunner } = fixture(() => {});
    const result = await manager.installOrUpdate(desktopPi);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('piCommand') });
    expect(execRunner).not.toHaveBeenCalled();
  });

  it('does not report an unknown latest version as current', async () => {
    const { manager } = fixture(() => {}, '<html>gateway unavailable</html>');
    const info = await manager.inspect('pi', { checkLatest: true });
    expect(info.latestVersion).toBeUndefined();
    expect(info.updateAvailable).toBeUndefined();
    expect(info.error).toBeTruthy();
  });
});

it('retains update telemetry through a concurrent command and late inspection', async () => {
  const { root } = fixture(() => {});
  const daemon = new PiGoHostDaemon({
    store: new HostStore(root),
    piConfig: new PiConfigManager(path.join(root, 'agent')),
    indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')),
    forceMockPi: true
  });
  const rpc = (method: string) => (daemon as unknown as {
    dispatchRpc: (r: { method: string }) => Promise<unknown>
  }).dispatchRpc({ method });
  const info: PiRuntimeInfo = { managed: true, installed: true, packageName: DEFAULT_PI_PACKAGE, checkedAt: 'now' };
  let oldReply!: (value: PiRuntimeInfo) => void;
  const probe = new Promise<PiRuntimeInfo>(resolve => { oldReply = resolve; });
  vi.spyOn(daemon.piRuntime, 'inspect').mockReturnValueOnce(probe)
    .mockResolvedValue({ ...info, currentVersion: '1.12.0' });
  let finish!: (value: PiUpdateResult) => void;
  const update = new Promise<PiUpdateResult>(resolve => { finish = resolve; });
  const install = vi.spyOn(daemon.piRuntime, 'installOrUpdate').mockReturnValue(update);
  try {
    const stale = rpc('host.piInfo');
    const current = rpc('host.updatePi');
    const other = await rpc('host.updatePi');
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining('正在更新') });
    expect(install).toHaveBeenCalledOnce();
    expect(daemon.buildHubTelemetry().piUpdating).toBe(true);
    finish({ ok: true, packageSpec: spec, currentVersion: '1.12.0', output: '' });
    await current;
    oldReply({ ...info, currentVersion: '1.11.0' });
    await stale;
    expect(daemon.buildHubTelemetry().piUpdating).toBeFalsy();
    expect(daemon.buildHubTelemetry().piVersion).toBe('1.12.0');
  } finally {
    await daemon.stop();
  }
});
