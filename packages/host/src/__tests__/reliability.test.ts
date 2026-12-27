import { EventEmitter, once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiGoHostDaemon } from '../daemon.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { SessionPool } from '../session-pool.js';
import { OperationLog } from '../operations.js';

describe('Host recovery', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-recovery-'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { force: true, recursive: true });
  });

  it('refuses to replace a damaged or unreadable identity', () => {
    const store = new HostStore(root);
    const old = store.loadOrCreateConfig();
    const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    });
    expect(() => store.loadOrCreateConfig()).toThrow('HOST_CONFIG_UNREADABLE');
    read.mockRestore();
    expect(store.loadOrCreateConfig().identity).toEqual(old.identity);
    const other = new HostStore(path.join(root, 'other')).loadOrCreateConfig().identity;
    const mixed = JSON.stringify({ ...old, identity: { ...old.identity, privateKey: other.privateKey } });
    for (const raw of ['{"identity":', 'null', '{"identity":{}}', mixed]) {
      fs.writeFileSync(store.configPath, raw);
      expect(() => store.loadOrCreateConfig({ hostName: 'new' })).toThrow('HOST_CONFIG_INVALID');
      expect(fs.readFileSync(store.configPath, 'utf8')).toBe(raw);
    }
  });

  it('coalesces in-flight writes, remembers results and isolates devices', async () => {
    const log = new OperationLog();
    const req = {
      method: 'sessions.create' as const, id: '1', operationId: 'o',
      params: { workspaceId: 'ws', prompt: 'test' }
    };
    let done!: (result: unknown) => void;
    const create = vi.fn(() => new Promise(resolve => { done = resolve; }));
    const first = log.execute('A', req, create);
    const second = log.execute('A', { ...req, id: '2' }, create);
    await Promise.resolve();
    expect(create).toHaveBeenCalledTimes(1);
    expect(log.status('A', 'o').state).toBe('pending');
    expect(log.status('B', 'o').state).toBe('unknown');
    done({ sessionId: 's' });
    expect(await first).toEqual(await second);
    expect(await log.execute('A', req, create)).toMatchObject({ sessionId: 's' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(log.status('A', 'o')).toEqual({ state: 'accepted', sessionId: 's' });
    await expect(log.execute('A', { ...req, params: { ...req.params, prompt: 'other' } }, create))
      .rejects.toThrow('OPERATION_CONFLICT');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    expect(log.status('A', 'o').state).toBe('unknown');
  });

  it('recovers a handled disposition without retaining the extension output', async () => {
    const log = new OperationLog();
    const result = { disposition: 'handled', data: 'not part of the receipt' };
    await log.execute('A', {
      id: 'create', operationId: 'one', method: 'sessions.create', params: { workspaceId: 'ws', prompt: '/command' }
    }, async () => ({ sessionId: 's', result }));
    await log.execute('A', {
      id: 'prompt', operationId: 'two', method: 'sessions.prompt', params: { sessionId: 's', text: '/command' }
    }, async () => result);
    for (const id of ['one', 'two']) {
      expect(log.status('A', id)).toEqual({ state: 'accepted', sessionId: 's', disposition: 'handled' });
    }
  });

  function attachWorker(pool: SessionPool, create = true) {
    const worker = pool.ensureWorker('shutdown', root, { create });
    const proc = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, stdin: { end: vi.fn() }, kill: vi.fn()
    });
    worker.proc = proc as unknown as NonNullable<typeof worker.proc>;
    return proc;
  }

  it('waits for both the replaced and current Pi on Host shutdown and prevents late spawns', async () => {
    const store = new HostStore(path.join(root, 'host'));
    store.loadOrCreateConfig();
    const host = new PiGoHostDaemon({
      store, indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')),
      piConfig: new PiConfigManager(path.join(root, 'agent')), forceMockPi: true
    });
    const old = attachWorker(host.pool);
    host.pool.stopWorkerGracefully('shutdown');
    const current = attachWorker(host.pool, false);
    let closed = false;
    const closing = host.stop().then(() => { closed = true; });
    try {
      expect(old.kill).toHaveBeenCalledWith('SIGTERM');
      expect(current.kill).toHaveBeenCalledWith('SIGTERM');
      current.emit('exit');
      await new Promise(resolve => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(() => host.pool.ensureWorker('late', root, { create: true })).toThrow(/HOST_STOPPING/);
      old.emit('close');
      await closing;
      expect(closed).toBe(true);
      expect(host.pool.activeWorkerCount).toBe(0);
      expect(old.listenerCount('exit')).toBe(0);
    } finally {
      old.emit('close');
      current.emit('exit');
      await closing;
    }
  });

  it('bounds shutdown time if a retiring process never acknowledges SIGTERM', async () => {
    vi.useFakeTimers();
    const indexer = new ReadOnlySessionIndexer(path.join(root, 'sessions'));
    const pool = new SessionPool({ indexer, forceMock: true, onEvent() {} });
    const proc = attachWorker(pool);
    try {
      let stopped = false;
      const closing = pool.stopAll().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(1999);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(stopped).toBe(true);
      expect(proc.kill).toHaveBeenCalledTimes(1);
    } finally {
      proc.emit('close');
      vi.useRealTimers();
    }
  });

  it('blocks reuse and mutation after a watchdog timeout until the old process really exits', async () => {
    vi.useFakeTimers();
    const indexer = new ReadOnlySessionIndexer(path.join(root, 'sessions'));
    const pool = new SessionPool({ indexer, maxWorkers: 1, forceMock: true, rpcIdleMs: 50, probeMs: 25, onEvent() {} });
    const worker = pool.ensureWorker('timeout', root, { create: true });
    const proc = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, stdin: { write: vi.fn(), end: vi.fn() }, kill: vi.fn()
    });
    try {
      worker.proc = proc as unknown as NonNullable<typeof worker.proc>;
      worker.pendingRpc.set('rpc-1', { resolve: vi.fn(), reject: vi.fn() });
      pool['watchWorker'](worker);
      await vi.advanceTimersByTimeAsync(76);
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(worker.pendingRpc.size).toBe(0);
      expect(pool.activeWorkerCount).toBe(0);
      expect(pool.isStoppingForFileChange('timeout')).toBe(true);
      expect(() => pool.ensureWorker('timeout', root)).toThrow('SESSION_BUSY');
      expect(pool.ensureWorker('other', root, { create: true }).sessionId).toBe('other');
      proc.emit('exit');
      await vi.advanceTimersByTimeAsync(0);
      expect(pool.isStoppingForFileChange('timeout')).toBe(false);
      expect(pool.busyWorkerCount).toBe(0);
      expect(pool.ensureWorker('timeout', root).sessionId).toBe('timeout');
    } finally {
      proc.emit('exit');
      pool.stopAll();
      vi.useRealTimers();
    }
  });

  it('closes the Pi process after a pipe failure and settles pending work exactly once', async () => {
    const piCommand = path.join(root, 'pipe-failure.mjs');
    fs.writeFileSync(piCommand, '#!/usr/bin/env node\nprocess.stdin.resume()\n', { mode: 0o755 });
    const events: string[] = [];
    const pool = new SessionPool({
      piCommand, forceMock: false, indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')),
      onEvent(_, event) { events.push(String(event.event.type)); }
    });
    const worker = pool.ensureWorker('pipe', root, { create: true });
    const proc = worker.proc!;
    const closed = once(proc, 'close');
    try {
      const result = pool.sendRpc('pipe', root, { type: 'get_state' });
      proc.stdin.emit('error', new Error('pipe unavailable'));
      proc.stdin.emit('error', new Error('pipe closed'));
      await expect(result).rejects.toThrow('PI_PIPE_ERROR');
      expect(proc.killed).toBe(true);
      await closed;
      expect(pool.busyWorkerCount).toBe(0);
      expect(events).toEqual(['agent_error']);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
      await closed;
      pool.stopAll();
    }
  });

  it('releases a pending dialog if Pi closes stdout while staying alive', async () => {
    const piCommand = path.join(root, 'no-output.mjs');
    fs.writeFileSync(piCommand, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.once('data', () => {
  console.log(JSON.stringify({ type: 'extension_ui_request', id: 'q', method: 'confirm' }));
  if (process.platform !== 'win32') process.stdout.end();
});
`, { mode: 0o755 });
    const resolved = vi.fn();
    const pool = new SessionPool({
      piCommand, forceMock: false, indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')),
      onUiRequestResolved: resolved, onEvent() {}
    });
    const worker = pool.ensureWorker('dialog', root, { create: true });
    const proc = worker.proc!;
    const closed = once(proc, 'close');
    const result = pool.sendRpc('dialog', root, { type: 'prompt', message: 'test' }).catch(err => err.message);
    try {
      await vi.waitFor(() => expect(worker.pendingUiRequests.has('q')).toBe(true), { timeout: 2000 });
      // Windows can retain the child's duplicate stdout handle until exit.
      if (process.platform === 'win32') proc.stdout.push(null);
      await vi.waitFor(() => expect(worker.terminated).toBe(true), { timeout: 2000 });
      expect(await result).toContain('PI_PIPE_ERROR');
      await closed;
      expect(resolved).toHaveBeenCalledTimes(1);
      expect(resolved).toHaveBeenCalledWith({ sessionId: 'dialog', requestId: 'q' });
      expect(pool.busyWorkerCount).toBe(0);
      expect(pool.hasWorker('dialog')).toBe(false);
    } finally {
      await pool.stopAll();
      await closed;
    }
  });

  it('probes a silent process before releasing the worker slot and settling its RPCs', async () => {
    const piCommand = path.join(root, 'silent.mjs');
    fs.writeFileSync(piCommand, '#!/usr/bin/env node\nprocess.stdin.resume()\n', { mode: 0o755 });
    const pool = new SessionPool({
      piCommand, maxWorkers: 1, rpcIdleMs: 100, probeMs: 100, forceMock: false,
      indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')), onEvent() {}
    });
    try {
      const worker = pool.ensureWorker('first', root, { create: true });
      const write = vi.spyOn(worker.proc!.stdin, 'write');
      await expect(pool.sendRpc('first', root, { type: 'prompt', message: 'test' })).rejects.toThrow('PI_WORKER_TIMEOUT');
      expect(write.mock.calls.some(([chunk]) => String(chunk).includes('get_state'))).toBe(true);
      expect(worker.pendingRpc.size).toBe(0);
      expect(pool.activeWorkerCount).toBe(0);
      expect(pool.ensureWorker('second', root, { create: true }).sessionId).toBe('second');
    } finally {
      pool.stopAll();
    }
  });

  describe('when Pi answers health checks but loses the original reply', () => {
    const idle = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
    const interval = 50 + 25;

    function setup() {
      vi.useFakeTimers();
      const busy: number[] = [];
      const pool = new SessionPool({
        indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')),
        forceMock: true, rpcIdleMs: 50, probeMs: 25, maxWorkers: 1, onEvent() {},
        onPendingRpcChange: () => busy.push(pool.busyWorkerCount)
      });
      const worker = pool.ensureWorker('test', root, { create: true });
      const receive = (event: Record<string, unknown>) => pool['handleWorkerLine'](worker, event);
      const health = vi.fn((): unknown => idle);
      const commands: string[] = [];
      const write = (line: string) => {
        const { type, id } = JSON.parse(line);
        commands.push(type);
        if (id.startsWith('health-')) {
          receive({ type: 'response', command: type, id, success: true, data: health() });
        }
      };
      const proc = Object.assign(new EventEmitter(), {
        exitCode: null, signalCode: null, stdin: { write, end: vi.fn() }, kill: vi.fn()
      });
      worker.proc = proc as unknown as NonNullable<typeof worker.proc>;
      worker.mockMode = false;
      const send = (type: string) => pool.sendRpc('test', root, { type }).catch((err: Error) => err.message);
      const close = async () => {
        const done = pool.stopAll();
        proc.emit('exit');
        await done;
        vi.useRealTimers();
      };
      return { pool, worker, health, commands, send, receive, busy, close };
    }

    const ack = { type: 'response', id: 'rpc-1', command: 'prompt', success: true, data: { disposition: 'started' } };

    it('holds the slot continuously from a started reply through delayed agent_start and settlement', async () => {
      const { pool, worker, send, receive, health, busy, close } = setup();
      try {
        const result = send('prompt');
        receive(ack);
        expect(await result).toEqual(ack.data);
        expect(busy).toEqual([1, 1]);
        expect(pool.getRunningSessionIds().has('test')).toBe(true);
        expect(pool.recycleIdleWorkers()).toEqual({ recycled: 0, activeRunning: 1 });
        expect(pool.restartBlocker()).toBeTruthy();
        expect(() => pool.ensureWorker('other', root, { create: true })).toThrow('WORKER_POOL_BUSY');
        health.mockReturnValue({ ...idle, isStreaming: true });
        await vi.advanceTimersByTimeAsync(400_000);
        expect(worker.terminated).toBe(false);
        receive({ type: 'agent_start' });
        health.mockReturnValue(idle);
        await vi.advanceTimersByTimeAsync(400_000);
        expect(pool.busyWorkerCount).toBe(1);
        receive({ type: 'agent_settled' });
        expect(pool.busyWorkerCount).toBe(0);
      } finally {
        await close();
      }
    });

    it.each(['handled', 'queued', 'late', 'failed'])('does not invent a run on a %s response', async disposition => {
      const { pool, send, receive, close } = setup();
      try {
        const result = send('prompt');
        if (disposition === 'late') {
          receive({ type: 'agent_start' });
          receive({ type: 'agent_settled' });
          receive(ack);
        } else {
          receive({ ...ack, success: disposition !== 'failed', data: { disposition } });
        }
        await result;
        expect(pool.busyWorkerCount).toBe(0);
      } finally {
        await close();
      }
    });

    it('recovers a promised start only after repeated confirmed idle checks, without resending', async () => {
      const { pool, worker, send, commands, receive, health, close } = setup();
      try {
        const result = send('prompt');
        receive(ack);
        await result;
        await vi.advanceTimersByTimeAsync(240_025);
        expect(health).toHaveBeenCalledTimes(2);
        health.mockReturnValueOnce({ ...idle, pendingMessageCount: 1 });
        for (let i = 0; i < 4; i++) {
          receive({ type: 'extension_ui_request', id: 'clock', method: 'setStatus', statusText: 'tick' });
          await vi.advanceTimersByTimeAsync(120_000);
          expect(worker.terminated).toBe(i === 3);
        }
        expect(commands).toEqual(['prompt', ...Array(6).fill('get_state')]);
        expect(pool.isStoppingForFileChange('test')).toBe(true);
      } finally {
        await close();
      }
    });

    it('reclaims a stalled model change without replaying it, keeping the old file locked until exit', async () => {
      const { pool, worker, send, commands, close } = setup();
      try {
        const result = send('set_model');
        await vi.advanceTimersByTimeAsync(interval * 3 - 1);
        expect(worker.terminated).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(commands).toEqual(['set_model', 'get_state', 'get_state', 'get_state']);
        expect(worker.terminated).toBe(true);
        expect(await result).toContain('PI_WORKER_TIMEOUT');
        expect(worker.pendingRpc.size).toBe(0);
        expect(pool.isStoppingForFileChange('test')).toBe(true);
        expect(pool.ensureWorker('other', root, { create: true }).sessionId).toBe('other');
      } finally {
        await close();
      }
    });

    it('does not reuse the long streaming grace period after the agent settles', async () => {
      const { health, receive, send, close } = setup();
      try {
        receive({ type: 'agent_start' });
        await vi.advanceTimersByTimeAsync(interval);
        expect(health).not.toHaveBeenCalled();
        receive({ type: 'agent_settled' });
        void send('get_state');
        await vi.advanceTimersByTimeAsync(interval);
        expect(health).toHaveBeenCalledOnce();
      } finally {
        await close();
      }
    });

    it('still checks stalled control commands while an extension redraws its status bar', async () => {
      const { worker, health, send, receive, close } = setup();
      try {
        const result = send('set_model');
        for (let i = 0; i < 9; i++) {
          await vi.advanceTimersByTimeAsync(24);
          receive({ type: 'extension_ui_request', id: 's' + i, method: 'setStatus', statusText: 'tick' });
        }
        await vi.advanceTimersByTimeAsync(9);
        expect(health).toHaveBeenCalledTimes(3);
        expect(worker.terminated).toBe(true);
        expect(await result).toContain('PI_WORKER_TIMEOUT');
      } finally {
        await close();
      }
    });

    it('treats widget output as progress during a long extension command', async () => {
      const { worker, health, send, receive, close } = setup();
      try {
        const result = send('prompt');
        for (let i = 0; i < 12; i++) {
          await vi.advanceTimersByTimeAsync(40);
          receive({ type: 'extension_ui_request', id: 's' + i, method: 'setWidget', content: ['busy'] });
        }
        expect(health).not.toHaveBeenCalled();
        expect(worker.terminated).toBe(false);
        receive({ type: 'response', id: 'rpc-1', command: 'prompt', success: true, data: 'ok' });
        expect(await result).toBe('ok');
      } finally {
        await close();
      }
    });

    it('requires consecutive, complete idle states and accepts a result in the final probe window', async () => {
      const { worker, health, send, receive, close } = setup();
      try {
        const result = send('set_session_name');
        for (const state of [{}, { ...idle, isStreaming: true }, { ...idle, isCompacting: true },
          { ...idle, pendingMessageCount: 1 }]) {
          await vi.advanceTimersByTimeAsync(interval * 2);
          health.mockReturnValueOnce(state);
          await vi.advanceTimersByTimeAsync(interval);
        }
        await vi.advanceTimersByTimeAsync(interval * 3 - 1);
        expect(health).toHaveBeenCalledTimes(15);
        receive({ type: 'response', command: 'set_session_name', id: 'rpc-1', success: true, data: 'done' });
        await vi.advanceTimersByTimeAsync(interval * 4);
        expect(await result).toBe('done');
        expect(worker.terminated).toBe(false);
      } finally {
        await close();
      }
    });

    it.each(['prompt', 'compact', 'agent_start', 'extension_ui_request'])(
      'protects a concurrent %s even when Pi reports an empty queue', async type => {
        const { worker, health, send, receive, close } = setup();
        try {
          void send('get_state');
          await vi.advanceTimersByTimeAsync(interval * 3 - 1);
          if (type === 'prompt' || type === 'compact') void send(type);
          else receive({ type, id: 'dialog', method: 'confirm' });
          await vi.advanceTimersByTimeAsync(type === 'agent_start' || type === 'compact' ? 500_000 : interval * 6);
          expect(worker.terminated).toBe(false);
          expect(worker.pendingRpc.has('rpc-1')).toBe(true);
          if (type === 'extension_ui_request') expect(health).toHaveBeenCalledTimes(3);
          else expect(health.mock.calls.length).toBeGreaterThan(5);
        } finally {
          await close();
        }
      }
    );
  });
});
