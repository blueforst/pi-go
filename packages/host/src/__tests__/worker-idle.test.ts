import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';

const idle = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

describe('Idle Pi process reclamation', () => {
  let root: string;
  let pool: SessionPool;

  beforeEach(() => {
    vi.useFakeTimers();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-idle-'));
  });

  afterEach(async () => {
    await pool?.stopAll();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function start(workerIdleMs?: number, maxWorkers = 10) {
    pool = new SessionPool({
      indexer: new ReadOnlySessionIndexer(root), maxWorkers, workerIdleMs, forceMock: true, onEvent() {}
    });
  }

  function attach(id: string, create = true) {
    const worker = pool.ensureWorker(id, root, { create });
    const proc = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, stdin: { end: vi.fn(), write: vi.fn((_raw: string) => true) },
      kill: vi.fn(() => { proc.emit('exit'); })
    });
    worker.proc = proc as unknown as NonNullable<typeof worker.proc>;
    const feed = (event: Record<string, unknown>) => pool['handleWorkerLine'](worker, event);
    function report(data: Record<string, unknown> = idle) {
      const request = JSON.parse(proc.stdin.write.mock.calls.at(-1)![0]);
      expect(request.type).toBe('get_state');
      feed({ type: 'response', command: 'get_state', id: request.id, success: true, data });
    }
    return { worker, proc, report, feed };
  }

  it('bounds processes still exiting across replacements, before evicting or creating a file', () => {
    start(0, 1);
    const first = attach('first');
    first.proc.kill.mockImplementation(() => {});
    try {
      const second = attach('second');
      expect(first.proc.kill).toHaveBeenCalledWith('SIGTERM');
      expect(pool.ensureWorker('second', root)).toBe(second.worker);
      const before = fs.readdirSync(root, { recursive: true });
      expect(() => attach('third')).toThrow('WORKER_POOL_BUSY');
      expect(fs.readdirSync(root, { recursive: true })).toEqual(before);
      expect(second.proc.kill).not.toHaveBeenCalled();
      first.proc.emit('exit');
      first.proc.emit('close');
      expect(attach('third').worker.terminated).toBe(false);
    } finally {
      first.proc.emit('close');
    }
  });

  it('counts delayed exits per process when the same ID restarts and frees old replay data', () => {
    start(0, 1);
    const a = attach('again');
    a.proc.kill.mockImplementation(() => {});
    a.feed({ type: 'agent_start' });
    a.feed({ type: 'agent_end' });
    a.worker.splitter.push(Buffer.from('{"partial":"'));
    pool.stopWorkerGracefully('again');
    const b = attach('again', false);
    b.proc.kill.mockImplementation(() => {});
    try {
      expect(b.worker.ring.maxSeq).toBe(a.worker.ring.maxSeq);
      expect(a.worker.ring.replaySince(0).mode).toBe('snapshot');
      expect(a.worker.splitter.flush()).toEqual([]);
      expect(pool.recycleIdleWorkers()).toEqual({ recycled: 1, activeRunning: 0 });
      expect(() => attach('again', false)).toThrow('WORKER_POOL_BUSY');
      b.proc.emit('close');
      const resumed = attach('again', false);
      a.proc.emit('exit');
      expect(pool.ensureWorker('again', root)).toBe(resumed.worker);
    } finally {
      pool.stopWorkerGracefully('again');
      a.proc.emit('close');
      b.proc.emit('close');
    }
  });

  it('waits for positive confirmation, stops only the idle process and restarts checking on reuse', () => {
    start(1000);
    const one = attach('first');
    one.feed({ type: 'agent_settled' });
    const seq = one.worker.ring.maxSeq;
    const original = fs.readFileSync(one.worker.sessionFile);
    vi.advanceTimersByTime(999);
    expect(one.proc.stdin.write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3001);
    expect(one.proc.stdin.write).toHaveBeenCalledOnce();
    expect(one.proc.kill).not.toHaveBeenCalled();
    one.report();
    expect(one.proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(fs.readFileSync(one.worker.sessionFile)).toEqual(original);
    expect(pool.activeWorkerCount).toBe(0);
    expect(pool.replay('first', 0)).toMatchObject({ mode: 'snapshot', maxSeq: seq });
    expect(vi.getTimerCount()).toBe(0);

    const restarted = attach('first', false);
    restarted.feed({ type: 'agent_settled' });
    expect(restarted.worker.ring.maxSeq).toBeGreaterThan(seq);
    expect(restarted.worker.streamId).not.toBe(one.worker.streamId);
    vi.advanceTimersByTime(1000);
    restarted.report();
    expect(pool.activeWorkerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not probe active turns, pending operations, dialogs, compaction, file writes or unsaved forks', () => {
    start(1000);
    const children = ['stream', 'rpc', 'dialog', 'compact', 'write', 'fork', 'free'].map(id => attach(id));
    children[0]!.worker.running = true;
    children[1]!.worker.pendingRpc.set('cmd', { resolve() {}, reject() {} });
    children[2]!.feed({ type: 'extension_ui_request', method: 'confirm', id: 'dlg' });
    children[3]!.worker.compacting = true;
    children[4]!.worker.writing = Promise.resolve();
    children[5]!.worker.unmaterializedFork = true;
    vi.advanceTimersByTime(5000);
    for (const child of children.slice(0, -1)) expect(child.proc.stdin.write).not.toHaveBeenCalled();
    children.at(-1)!.report();
    expect(pool.activeWorkerCount).toBe(6);
  });

  it('ignores late idle reports after new use and while Pi reports ongoing work', () => {
    start(1000);
    const { worker, proc, report, feed } = attach('first');
    vi.advanceTimersByTime(1000);
    pool.ensureWorker('first', root);
    report();
    vi.advanceTimersByTime(1000);
    feed({ type: 'agent_start' });
    report();
    expect(worker.running).toBe(true);
    feed({ type: 'agent_settled' });
    for (const state of [
      { isStreaming: true }, { isCompacting: true }, { pendingMessageCount: 2 },
      { pendingMessageCount: undefined }, { sessionId: 'different' }, { sessionFile: path.join(root, 'other') }
    ]) {
      vi.advanceTimersByTime(1000);
      report({ ...idle, ...state });
      expect(proc.kill).not.toHaveBeenCalled();
    }
    vi.advanceTimersByTime(1000);
    report({ ...idle, sessionId: worker.sessionId, sessionFile: worker.sessionFile });
    expect(proc.kill).toHaveBeenCalledOnce();
  });

  it('keeps extension display updates visible without postponing idle checks or losing a probe', () => {
    start(1000);
    const { worker, proc, report, feed } = attach('clock');
    const active = worker.lastActiveAt;
    for (const method of ['setTitle', 'setWidget', 'setStatus']) {
      vi.advanceTimersByTime(310);
      feed({ type: 'extension_ui_request', method, statusKey: 'magic-context', statusText: 'ready' });
    }
    expect(worker.lastMagicStatusLine).toBe('ready');
    expect(worker.ring.maxSeq).toBe(3);
    expect(worker.lastActiveAt).toBe(active);
    vi.advanceTimersByTime(70);
    expect(proc.stdin.write).toHaveBeenCalledOnce();
    feed({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'clock', statusText: 'tick' });
    report();
    expect(pool.activeWorkerCount).toBe(0);
  });

  it('keeps the live context if the session file disappears or is truncated', () => {
    start(1000);
    const { worker, proc, report, feed } = attach('first');
    const header = fs.readFileSync(worker.sessionFile);
    fs.appendFileSync(worker.sessionFile, '{"type":"message","message":{"role":"user","content":"test"}}\n');
    feed({ type: 'agent_settled' });
    const content = fs.readFileSync(worker.sessionFile);
    for (const replacement of [null, '', header, content.toString().replace('first', 'another')]) {
      if (replacement === null) fs.unlinkSync(worker.sessionFile);
      else fs.writeFileSync(worker.sessionFile, replacement);
      vi.advanceTimersByTime(1000);
      report();
      expect(proc.kill).not.toHaveBeenCalled();
    }
    fs.writeFileSync(worker.sessionFile, content);
    vi.advanceTimersByTime(1000);
    report();
    expect(pool.activeWorkerCount).toBe(0);
  });

  it('skips a damaged older session under pressure and during settings changes, then recovers', () => {
    start(0, 2);
    const oldest = attach('oldest');
    const file = oldest.worker.sessionFile;
    const header = fs.readFileSync(file);
    fs.appendFileSync(file, '{"type":"message","message":{"role":"user","content":"saved"}}\n');
    oldest.feed({ type: 'agent_settled' });
    const saved = fs.readFileSync(file);
    fs.writeFileSync(file, header);
    vi.advanceTimersByTime(1);
    const other = attach('other');
    const next = attach('next');
    expect(other.proc.kill).toHaveBeenCalledOnce();
    expect(oldest.proc.kill).not.toHaveBeenCalled();
    next.worker.running = true;
    const before = fs.readdirSync(root, { recursive: true });
    for (const replacement of [null, '', saved.toString().replace('oldest', 'another')]) {
      if (replacement === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, replacement);
      expect(() => attach('blocked')).toThrow(/WORKER_POOL_BUSY: .*会话文件/);
      expect(pool.recycleIdleWorkers().recycled).toBe(0);
      expect(oldest.proc.kill).not.toHaveBeenCalled();
      expect(next.proc.kill).not.toHaveBeenCalled();
    }
    expect(fs.readdirSync(root, { recursive: true })).toEqual(before);
    fs.writeFileSync(file, saved);
    expect(pool.recycleIdleWorkers().recycled).toBe(1);
    expect(oldest.proc.kill).toHaveBeenCalledOnce();
    expect(attach('blocked').worker.terminated).toBe(false);
  });

  it('keeps an unsaved fork when writing its header fails, without replacing an unrelated file', () => {
    start(0, 1);
    const original = attach('original');
    const dir = path.join(root, 'destination');
    const file = path.join(dir, 'fork.jsonl');
    expect(pool.rebindWorkerSession('original', 'fork', file)).toBe(true);
    fs.writeFileSync(dir, 'occupied');
    expect(() => attach('second')).toThrow('WORKER_POOL_BUSY');
    expect(original.worker.unmaterializedFork).toBe(true);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    fs.writeFileSync(file, '{"type":"session","id":"unrelated"}\n');
    expect(pool.recycleIdleWorkers().recycled).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"type":"session","id":"unrelated"}\n');
    expect(original.proc.kill).not.toHaveBeenCalled();
    fs.unlinkSync(file);
    attach('second');
    expect(original.proc.kill).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ id: 'fork', type: 'session', version: 3 });
  });

  it('refuses writes to a replaced file but allows read-only checks, abort and recovery', async () => {
    start(0, 1);
    const { worker } = attach('live');
    const file = worker.sessionFile;
    const header = fs.readFileSync(file, 'utf8');
    const wrong = header.replace('"live"', '"other"');
    fs.writeFileSync(file, wrong);
    for (const type of ['prompt', 'compact', 'fork', 'set_model', 'set_thinking_level', 'set_session_name']) {
      await expect(pool.sendRpc('live', root, { type, message: 'test' })).rejects.toThrow('SESSION_FILE_CHANGED');
    }
    await expect(pool.sendRpc('live', root, { type: 'get_state' })).resolves.toBeDefined();
    await expect(pool.sendRpc('live', root, { type: 'abort' })).resolves.toMatchObject({ aborted: true });
    expect(fs.readFileSync(file, 'utf8')).toBe(wrong);
    fs.unlinkSync(file);
    await expect(pool.sendRpc('live', root, { type: 'prompt', message: 'test' })).rejects.toThrow('SESSION_FILE_CHANGED');
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, header);
    await expect(pool.sendRpc('live', root, { type: 'prompt', message: 'test' })).resolves.toMatchObject({ disposition: 'started' });
  });

  it('supports disabling automatic release without affecting manual recycling', () => {
    vi.stubEnv('PI_GO_WORKER_IDLE_MS', '0');
    start();
    const { proc } = attach('first');
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(proc.stdin.write).not.toHaveBeenCalled();
    expect(pool.recycleIdleWorkers()).toEqual({ recycled: 1, activeRunning: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses a thirty minute default for invalid settings and clears the shared timer on shutdown', async () => {
    vi.stubEnv('PI_GO_WORKER_IDLE_MS', '-5');
    start();
    const a = attach('a');
    const b = attach('b');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(30 * 60_000 - 1);
    expect(a.proc.stdin.write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(b.proc.stdin.write).toHaveBeenCalledOnce();
    await pool.stopAll();
    expect(vi.getTimerCount()).toBe(0);
  });
});
