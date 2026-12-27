import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestCleanup } from './helpers/cleanup.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';
import { findRealPiBinary } from './helpers/find-pi.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSeedSession(root: string, id: string, cwd: string): string {
  const dir = path.join(root, 'existing');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id, cwd, timestamp: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({
      type: 'message',
      id: 'm1',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: 'persisted question' }
    }),
    JSON.stringify({
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'assistant', content: 'persisted answer' }
    })
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

describe('R06: never fall back to mock responses after Pi exit, missing binary, spawn failure, or stop', () => {
  const cleanups = new TestCleanup();

  afterEach(async () => {
    await cleanups.run();
  });

  it('rejects cleanly without writing mock replies when pi executable is missing', async () => {
    const root = makeTempDir('pigo-r06-missing-');
    const ws = makeTempDir('pigo-r06-ws-');
    cleanups.removeDirectories(root, ws);

    const indexer = new ReadOnlySessionIndexer(root);
    const id = randomUUID();
    const file = writeSeedSession(root, id, ws);
    const beforeContent = fs.readFileSync(file, 'utf8');

    const pool = new SessionPool({
      indexer,
      piCommand: path.join(root, 'does-not-exist-pi'),
      forceMock: false,
      onEvent() {}
    });
    cleanups.push(() => pool.stopAll());

    await expect(pool.sendRpc(id, ws, { type: 'prompt', message: 'hello' })).rejects.toThrow(
      /PI_UNAVAILABLE|未找到|不可用/i
    );
    expect(pool.hasWorker(id)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeContent);
  });

  it('rejects cleanly and removes worker on spawn/immediate-exit failure without writing mock replies', async () => {
    const root = makeTempDir('pigo-r06-fail-');
    const ws = makeTempDir('pigo-r06-ws-');
    const fakeScript = path.join(root, 'broken-pi.mjs');
    fs.writeFileSync(fakeScript, '#!/usr/bin/env node\nconsole.error("fatal pi boot error"); process.exit(1);\n', { mode: 0o755 });
    cleanups.removeDirectories(root, ws);

    const indexer = new ReadOnlySessionIndexer(root);
    const id = randomUUID();
    const file = writeSeedSession(root, id, ws);
    const beforeContent = fs.readFileSync(file, 'utf8');

    const pool = new SessionPool({
      indexer,
      piCommand: fakeScript,
      forceMock: false,
      onEvent() {}
    });
    cleanups.push(() => pool.stopAll());

    await expect(pool.sendRpc(id, ws, { type: 'get_state' })).rejects.toThrow(/fatal pi boot error|exited|PI_/i);
    // Wait a tick for exit handler
    await new Promise((r) => setTimeout(r, 50));
    expect(pool.hasWorker(id)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeContent);
  });

  it('retires only the worker with oversized output and keeps the file and other RPCs usable', async () => {
    const root = makeTempDir('pigo-oversize-');
    cleanups.removeDirectories(root);
    const piCommand = path.join(root, 'oversize.mjs');
    fs.writeFileSync(piCommand, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, type } = JSON.parse(line);
  if (type === 'prompt') process.stdout.write('{"type":"custom","text":"' + 'x'.repeat(2 ** 21));
  else console.log(JSON.stringify({ type: 'response', id, success: true, data: { pid: process.pid } }));
});
`, { mode: 0o755 });
    const indexer = new ReadOnlySessionIndexer(path.join(root, 'sessions'));
    const errors: string[] = [];
    const pool = new SessionPool({
      indexer, piCommand, forceMock: false, maxWorkers: 2,
      onEvent: (id, { event }) => { if (event.type === 'agent_error') errors.push(id); }
    });
    cleanups.push(() => pool.stopAll());
    vi.stubEnv('PI_GO_MAX_EVENT_MB', '1');
    try {
      const ok = pool.ensureWorker('other', root, { create: true });
      const noisy = pool.ensureWorker('noisy', root, { create: true });
      const before = fs.readFileSync(noisy.sessionFile);
      const closed = once(noisy.proc!, 'close');
      await expect(pool.sendRpc('noisy', root, { type: 'prompt', message: 'test' })).rejects.toThrow('PI_EVENT_TOO_LARGE');
      await closed;
      expect(errors).toEqual(['noisy']);
      expect(fs.readFileSync(noisy.sessionFile)).toEqual(before);
      await expect(pool.sendRpc('other', root, { type: 'get_state' })).resolves.toEqual({ pid: ok.proc!.pid });
      await expect(pool.sendRpc('noisy', root, { type: 'get_state' })).resolves.toMatchObject({ pid: expect.any(Number) });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])('drains a final Pi response without a newline before removing the worker (truncated=%s)', async truncated => {
    const root = makeTempDir('pigo-r06-last-');
    cleanups.removeDirectories(root);
    const piCommand = path.join(root, 'final.mjs');
    fs.writeFileSync(piCommand, `#!/usr/bin/env node
process.stdin.once('data', input => {
  const { id } = JSON.parse(String(input));
  const reply = JSON.stringify({ type: 'response', id, success: true, data: { value: '完成🐈' } });
  process.stdout.write(${truncated ? 'reply.slice(0, -1)' : 'reply'}, () => process.exit(0));
});
`, { mode: 0o755 });
    const pool = new SessionPool({
      indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')), piCommand, forceMock: false, onEvent() {}
    });
    cleanups.push(() => pool.stopAll());
    const worker = pool.ensureWorker('final', root, { create: true });
    const closed = once(worker.proc!, 'close');
    const response = pool.sendRpc('final', root, { type: 'get_state' });
    if (truncated) await expect(response).rejects.toThrow('PI_PROCESS_EXITED');
    else await expect(response).resolves.toEqual({ value: '完成🐈' });
    await closed;
    expect(worker.pendingRpc.size).toBe(0);
    expect(pool.hasWorker('final')).toBe(false);
  });

  it('settles in-flight RPC once on stopWorkerGracefully and prevents late exit from evicting a newly spawned worker', async () => {
    const root = makeTempDir('pigo-r06-stop-');
    const ws = makeTempDir('pigo-r06-ws-');
    // Stub RPC script that ignores SIGTERM briefly (100ms) so late exit arrives AFTER respawn
    const slowExitScript = path.join(root, 'slow-pi.mjs');
    fs.writeFileSync(
      slowExitScript,
      `#!/usr/bin/env node
process.on('SIGTERM', () => { setTimeout(() => process.exit(0), 120); });
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'ping_fast') {
      process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, success: true, data: { pid: process.pid } }) + '\\n');
    }
    // hang_forever intentionally never responds
  }
});
`,
      { mode: 0o755 }
    );
    cleanups.removeDirectories(root, ws);

    const indexer = new ReadOnlySessionIndexer(root);
    const id = randomUUID();
    const file = writeSeedSession(root, id, ws);
    const beforeContent = fs.readFileSync(file, 'utf8');

    const pool = new SessionPool({
      indexer,
      piCommand: slowExitScript,
      forceMock: false,
      onEvent() {}
    });
    cleanups.push(() => pool.stopAll());

    const firstPing = (await pool.sendRpc(id, ws, { type: 'ping_fast' })) as { pid: number };
    expect(firstPing.pid).toBeGreaterThan(0);

    let settleCount = 0;
    const inflight = pool
      .sendRpc(id, ws, { type: 'hang_forever' })
      .then(() => {
        settleCount += 1;
        return 'resolved';
      })
      .catch((err: Error) => {
        settleCount += 1;
        return `rejected:${err.message}`;
      });

    // Stop worker while inflight RPC is pending
    pool.stopWorkerGracefully(id);
    const inflightOutcome = await inflight;
    expect(inflightOutcome).toMatch(/^rejected:.*(PI_WORKER_STOPPED|停止)/i);
    expect(settleCount).toBe(1);

    // Immediately respawn a new worker BEFORE the old process finishes its 120ms delayed exit
    const secondPing = (await pool.sendRpc(id, ws, { type: 'ping_fast' })) as { pid: number };
    expect(secondPing.pid).toBeGreaterThan(0);
    expect(secondPing.pid).not.toBe(firstPing.pid);

    // Wait for old process's delayed exit to arrive (>120ms)
    await new Promise((r) => setTimeout(r, 220));
    expect(pool.hasWorker(id)).toBe(true);
    const thirdPing = (await pool.sendRpc(id, ws, { type: 'ping_fast' })) as { pid: number };
    expect(thirdPing.pid).toBe(secondPing.pid);
    expect(settleCount).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeContent);
  });

  const realPi = findRealPiBinary();
  it.skipIf(!realPi)(
    'real Pi CLI: after killing Pi process, next get_state respawns real Pi on original file and returns real state (never mock)',
    async () => {
      const root = makeTempDir('pigo-r06-real-');
      const agentDir = makeTempDir('pigo-r06-agent-');
      const ws = makeTempDir('pigo-r06-ws-');
      cleanups.removeDirectories(root, agentDir, ws);

      const indexer = new ReadOnlySessionIndexer(root);
      const id = randomUUID();
      const file = writeSeedSession(root, id, ws);
      const beforeContent = fs.readFileSync(file, 'utf8');

      const pool = new SessionPool({
        indexer,
        piCommand: realPi!,
        agentDir,
        forceMock: false,
        onEvent() {}
      });
      cleanups.push(() => pool.stopAll());

      const state1 = (await pool.sendRpc(id, ws, { type: 'get_state' })) as {
        sessionId?: string;
        sessionFile?: string;
        messageCount?: number;
      };
      expect(state1.sessionId).toBe(id);
      expect(path.resolve(state1.sessionFile ?? '')).toBe(path.resolve(file));
      expect(state1.messageCount).toBe(2);

      // Kill the underlying real Pi child process and wait for exit
      const worker1 = pool.ensureWorker(id, ws);
      const proc1 = worker1.proc;
      expect(proc1).not.toBeNull();
      const exited = new Promise<void>((resolve) => proc1!.once('exit', () => resolve()));
      proc1!.kill('SIGTERM');
      await exited;
      await new Promise((r) => setTimeout(r, 30));

      // Dead worker must have been removed from pool
      expect(pool.hasWorker(id)).toBe(false);

      // Next get_state must respawn real Pi on original file (NOT return mock { ok: true })
      const state2 = (await pool.sendRpc(id, ws, { type: 'get_state' })) as {
        sessionId?: string;
        sessionFile?: string;
        messageCount?: number;
      };
      expect(state2.sessionId).toBe(id);
      expect(path.resolve(state2.sessionFile ?? '')).toBe(path.resolve(file));
      expect(state2.messageCount).toBe(2);
      const afterText = fs.readFileSync(file, 'utf8');
      expect(afterText).not.toContain('当前宿主未检测到本机');
      const msgEntries = afterText
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { type?: string })
        .filter((e) => e.type === 'message');
      expect(msgEntries).toHaveLength(2);
    },
    15000
  );
});
