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

  it('reserves the worker across retries and automatic compaction until Pi settles', () => {
    const root = makeTempDir('pigo-settle-');
    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({ indexer, maxWorkers: 1, forceMock: true, onEvent() {} });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }), () => pool.stopAll());
    const worker = pool.ensureWorker('first', root, { create: true });
    const feed = (event: Record<string, unknown>) => pool['handleWorkerLine'](worker, JSON.stringify(event));

    // Legacy agents finish on agent_end, unless an automatic retry follows.
    feed({ type: 'agent_start' });
    feed({ type: 'agent_end', willRetry: true });
    expect(pool.busyWorkerCount).toBe(1);
    feed({ type: 'auto_retry_end', success: false, finalError: 'cancelled' });
    expect(pool.busyWorkerCount).toBe(0);
    feed({ type: 'agent_start' });
    feed({ type: 'agent_end', willRetry: false });
    expect(pool.busyWorkerCount).toBe(0);

    // A standalone CLI can also advertise settlement by emitting the event.
    feed({ type: 'agent_settled' });
    feed({ type: 'agent_start' });
    feed({ type: 'agent_end', willRetry: false });
    feed({ type: 'auto_compaction_start' });
    expect(pool.getRunningSessionIds().has('first')).toBe(true);
    expect(pool.recycleIdleWorkers()).toEqual({ recycled: 0, activeRunning: 1 });
    expect(() => pool.ensureWorker('second', root, { create: true })).toThrow('WORKER_POOL_BUSY');
    const replay = pool.replay('first', 6);
    expect(replay.mode === 'delta' && replay.events[1]?.event).toMatchObject({ type: 'agent_end', awaitingSettlement: true });
    feed({ type: 'auto_compaction_end', willRetry: false });
    feed({ type: 'agent_settled' });
    expect(pool.busyWorkerCount).toBe(0);
    expect(pool.ensureWorker('second', root, { create: true }).sessionId).toBe('second');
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
    expect(pool.busyWorkerCount).toBe(1);
    expect(() => pool.ensureWorker('sess-2', ws, { create: true })).toThrow(/WORKER_POOL_BUSY|并发.*上限|忙碌/i);
    expect(pool.activeWorkerCount).toBe(1);
    expect(pool.hasWorker('sess-1')).toBe(true);
    expect(w1.pendingRpc.has('rpc-inflight')).toBe(true);

    // Scenario 3: pending RPC completes -> worker 1 is idle -> sess-2 evicts w1 and stays at maxWorkers=1
    w1.pendingRpc.clear();
    expect(pool.busyWorkerCount).toBe(0);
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

  it('protects worker waiting on pending extension UI dialog from eviction until answered, cancelled, or timed out', async () => {
    const root = makeTempDir('pigo-r09-ui-');
    const ws = makeTempDir('pigo-r09-ui-ws-');
    cleanups.push(() => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    });

    const resolvedIds: string[] = [];
    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({
      maxWorkers: 1,
      indexer,
      forceMock: true,
      onEvent() {},
      onUiRequestResolved: (info) => resolvedIds.push(info.requestId)
    });
    cleanups.push(() => pool.stopAll());

    const feedLine = (w: unknown, obj: Record<string, unknown>) =>
      (pool as unknown as { handleWorkerLine: (worker: unknown, line: string) => void }).handleWorkerLine(
        w,
        JSON.stringify(obj)
      );

    // 1) Confirm dialog pending (worker not running and zero pendingRpc) -> blocks eviction until answered
    const w1 = pool.ensureWorker('sess-ui-1', ws, { create: true });
    feedLine(w1, { type: 'extension_ui_request', id: 'ui-confirm-1', method: 'confirm', title: 'Proceed?' });

    expect(() => pool.ensureWorker('sess-ui-2', ws, { create: true })).toThrow(/WORKER_POOL_BUSY|忙碌|扩展/i);
    expect(pool.hasWorker('sess-ui-1')).toBe(true);
    expect(indexer.findSessionFile('sess-ui-2')).toBeNull();

    // Answering the dialog succeeds (never UI_REQUEST_WORKER_GONE) and frees pool capacity
    const ans = pool.respondExtensionUi('sess-ui-1', 'ui-confirm-1', { confirmed: true });
    expect(ans.handled).toBe(true);
    expect(resolvedIds).toContain('ui-confirm-1');

    const w2 = pool.ensureWorker('sess-ui-2', ws, { create: true });
    expect(w2.sessionId).toBe('sess-ui-2');
    expect(pool.hasWorker('sess-ui-1')).toBe(false);

    // 2) Pending dialog settled via cancel -> frees capacity
    feedLine(w2, { type: 'extension_ui_request', id: 'ui-cancel-2', method: 'input', title: 'Enter token' });
    expect(() => pool.ensureWorker('sess-ui-3', ws, { create: true })).toThrow(/WORKER_POOL_BUSY/i);
    const cancelled = pool.respondExtensionUi('sess-ui-2', 'ui-cancel-2', { cancelled: true });
    expect(cancelled.handled).toBe(true);

    const w3 = pool.ensureWorker('sess-ui-3', ws, { create: true });
    expect(w3.sessionId).toBe('sess-ui-3');
    expect(pool.hasWorker('sess-ui-2')).toBe(false);

    // 3) Pending dialog settled via timeout -> frees capacity automatically
    feedLine(w3, {
      type: 'extension_ui_request',
      id: 'ui-timeout-3',
      method: 'confirm',
      title: 'Auto timeout',
      timeout: 50
    });
    expect(() => pool.ensureWorker('sess-ui-4', ws, { create: true })).toThrow(/WORKER_POOL_BUSY/i);

    await new Promise((r) => setTimeout(r, 80));
    expect(resolvedIds).toContain('ui-timeout-3');

    const w4 = pool.ensureWorker('sess-ui-4', ws, { create: true });
    expect(w4.sessionId).toBe('sess-ui-4');
    expect(pool.hasWorker('sess-ui-3')).toBe(false);
  });

  it.each([4, 1])(
    'C1: keeps per-session seq strictly monotonic and rotates streamId after pool eviction (maxWorkers=%i)',
    async (maxWorkers) => {
      const root = makeTempDir(`pigo-c1-cap${maxWorkers}-`);
      const ws = makeTempDir(`pigo-c1-ws${maxWorkers}-`);
      cleanups.push(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(ws, { recursive: true, force: true });
      });

      const emittedA: Array<{ seq: number; streamId?: string; type: unknown }> = [];
      const indexer = new ReadOnlySessionIndexer(root);
      const pool = new SessionPool({
        maxWorkers,
        indexer,
        forceMock: true,
        onEvent: (sid, buf) => {
          if (sid === 'sess-A') {
            emittedA.push({ seq: buf.seq, streamId: buf.streamId, type: buf.event.type });
          }
        }
      });
      cleanups.push(() => pool.stopAll());

      // Turn 1 & Turn 2 on session A -> emits seq 1..6
      pool.ensureWorker('sess-A', ws, { create: true });
      await pool.sendRpc('sess-A', ws, { type: 'prompt', message: 'turn 1' });
      await pool.sendRpc('sess-A', ws, { type: 'prompt', message: 'turn 2' });
      expect(emittedA.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      const oldStreamId = emittedA[0]!.streamId;
      expect(oldStreamId).toBeTruthy();

      // Create `maxWorkers` other sessions so A is evicted from the pool
      for (let i = 1; i <= maxWorkers; i++) {
        const other = `sess-other-${i}`;
        pool.ensureWorker(other, ws, { create: true });
        await pool.sendRpc(other, ws, { type: 'prompt', message: `other ${i}` });
      }
      expect(pool.hasWorker('sess-A')).toBe(false);

      // Return to A and send Turn 3 -> seq MUST continue strictly above 6 with a brand-new streamId!
      await pool.sendRpc('sess-A', ws, { type: 'prompt', message: 'turn 3' });
      const turn3Events = emittedA.slice(6);
      expect(turn3Events.map((e) => e.seq)).toEqual([7, 8, 9]);
      expect(turn3Events.map((e) => e.type)).toEqual(['agent_start', 'message_delta', 'agent_end']);
      expect(turn3Events[0]!.streamId).toBeTruthy();
      expect(turn3Events[0]!.streamId).not.toBe(oldStreamId);

      // Replay asking for old streamId forces snapshot instead of mixing streams
      const staleReplay = pool.replay('sess-A', 6, oldStreamId);
      expect(staleReplay.mode).toBe('snapshot');
      expect(staleReplay.streamId).toBe(turn3Events[0]!.streamId);
    }
  );
});
