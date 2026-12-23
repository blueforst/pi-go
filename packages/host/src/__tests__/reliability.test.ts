import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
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
    for (const raw of ['{"identity":', 'null', '{"identity":{}}']) {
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

  it('probes a silent process before releasing the worker slot and settling its RPCs', async () => {
    const piCommand = path.join(root, 'silent');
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
});
