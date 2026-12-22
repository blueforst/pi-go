import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('R09: SessionPool enforces maxWorkers concurrency limit and treats pending RPCs as busy', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('rejects new session without creating files when maxWorkers=1 and existing worker is running or has pending RPC', () => {
    const root = makeTempDir('pigo-r09-busy-');
    const ws = makeTempDir('pigo-r09-ws-');
    cleanups.push(() => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    });

    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({ maxWorkers: 1, indexer, forceMock: true, onEvent() {} });
    cleanups.push(() => pool.stopAll());

    const w1 = pool.ensureWorker('sess-1', ws, { create: true });
    expect(pool.activeWorkerCount).toBe(1);

    // Scenario 1: worker 1 is running -> sess-2 must be rejected BEFORE creating any file
    w1.running = true;
    expect(() => pool.ensureWorker('sess-2', ws, { create: true })).toThrow(/WORKER_POOL_BUSY|并发.*上限|忙碌/i);
    expect(pool.activeWorkerCount).toBe(1);
    expect(pool.hasWorker('sess-1')).toBe(true);
    expect(pool.hasWorker('sess-2')).toBe(false);
    expect(indexer.findSessionFile('sess-2')).toBeNull();
    // Same session still reuses its own worker
    expect(pool.ensureWorker('sess-1', ws)).toBe(w1);

    // Scenario 2: worker 1 is NOT running, but has an in-flight pending RPC -> still busy, must NOT be evicted
    w1.running = false;
    w1.pendingRpc.set('rpc-inflight', { resolve() {}, reject() {} });
    expect(() => pool.ensureWorker('sess-2', ws, { create: true })).toThrow(/WORKER_POOL_BUSY|并发.*上限|忙碌/i);
    expect(pool.activeWorkerCount).toBe(1);
    expect(pool.hasWorker('sess-1')).toBe(true);
    expect(w1.pendingRpc.has('rpc-inflight')).toBe(true);

    // Scenario 3: pending RPC completes -> worker 1 is idle -> sess-2 evicts w1 and stays at maxWorkers=1
    w1.pendingRpc.clear();
    const w2 = pool.ensureWorker('sess-2', ws, { create: true });
    expect(w2.sessionId).toBe('sess-2');
    expect(pool.activeWorkerCount).toBe(1);
    expect(pool.hasWorker('sess-1')).toBe(false);
    expect(pool.hasWorker('sess-2')).toBe(true);

    // Scenario 4: stopWorkerGracefully releases capacity -> sess-3 can start cleanly
    pool.stopWorkerGracefully('sess-2');
    expect(pool.activeWorkerCount).toBe(0);
    const w3 = pool.ensureWorker('sess-3', ws, { create: true });
    expect(w3.sessionId).toBe('sess-3');
    expect(pool.activeWorkerCount).toBe(1);
  });
});
