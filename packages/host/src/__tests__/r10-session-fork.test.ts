import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function findRealPiBinary(): string | null {
  const candidates = [
    process.env.PI_BIN,
    '/home/antigravity/.local/pi-cli/node_modules/.bin/pi',
    '/usr/local/bin/pi',
    '/usr/bin/pi'
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // keep trying
    }
  }
  return null;
}

describe('R10 (Host): sessions.fork resolves entryId via get_fork_messages, handles cancel, and rebinds worker to new session', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupHost(opts?: { realPi?: string }) {
    const cfgDir = makeTempDir('pigo-r10-cfg-');
    const agentDir = makeTempDir('pigo-r10-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-r10-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    if (opts?.realPi) {
      store.loadOrCreateConfig({ piCommand: opts.realPi });
    }
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);
    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer,
      forceMockPi: !opts?.realPi
    });
    cleanups.push(() => {
      void daemon.stop();
    });

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    return { daemon, store, indexer, ws, wsDir, sessDir, dispatch };
  }

  it('rejects fork on empty session with no forkable messages', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    indexer.createSessionFile('sess-empty', ws.path);

    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      if (cmd.type === 'get_fork_messages') return { messages: [] };
      throw new Error(`Unexpected command: ${String(cmd.type)}`);
    });

    await expect(
      dispatch({ id: 'f1', method: 'sessions.fork', params: { sessionId: 'sess-empty' } })
    ).rejects.toThrow(/FORK_NO_MESSAGES|没有.*分叉/i);
  });

  it('handles cancelled fork without rebinding worker or changing sessionId', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    indexer.createSessionFile('sess-cancel', ws.path);
    daemon.pool.ensureWorker('sess-cancel', ws.path);

    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      if (cmd.type === 'get_fork_messages') return { messages: [{ entryId: 'e1', text: 'first prompt' }] };
      if (cmd.type === 'fork') {
        expect(cmd.entryId).toBe('e1');
        return { text: 'first prompt', cancelled: true };
      }
      throw new Error(`Unexpected command: ${String(cmd.type)}`);
    });

    const res = (await dispatch({
      id: 'f2',
      method: 'sessions.fork',
      params: { sessionId: 'sess-cancel' }
    })) as { ok: boolean; cancelled: boolean; sessionId: string };

    expect(res).toMatchObject({ ok: true, cancelled: true, sessionId: 'sess-cancel' });
    expect(daemon.pool.hasWorker('sess-cancel')).toBe(true);
  });

  it('rebinds worker to forked sessionId so future events emit under new sessionId and old session stays intact', async () => {
    const { daemon, indexer, ws, sessDir, dispatch } = setupHost();
    const oldFile = indexer.createSessionFile('sess-orig', ws.path);
    const newFile = path.join(sessDir, 'forked_sess-new.jsonl');
    fs.writeFileSync(
      newFile,
      JSON.stringify({ type: 'session', version: 3, id: 'sess-new', cwd: ws.path, timestamp: new Date().toISOString() }) +
        '\n'
    );

    const w = daemon.pool.ensureWorker('sess-orig', ws.path);
    const emitted: Array<{ sessionId: string; event: Record<string, unknown> }> = [];
    vi.spyOn(daemon as unknown as { broadcastToPeers: (m: unknown) => void }, 'broadcastToPeers').mockImplementation(
      (m) => {
        const msg = m as { type?: string; sessionId?: string; event?: Record<string, unknown> };
        if (msg.type === 'session_event' && msg.sessionId && msg.event) {
          emitted.push({ sessionId: msg.sessionId, event: msg.event });
        }
      }
    );

    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      if (cmd.type === 'fork') {
        expect(cmd.entryId).toBe('m-user-2');
        return { text: 'second question', cancelled: false };
      }
      if (cmd.type === 'get_state') {
        return { sessionId: 'sess-new', sessionFile: newFile };
      }
      return { ok: true };
    });

    const res = (await dispatch({
      id: 'f3',
      method: 'sessions.fork',
      params: { sessionId: 'sess-orig', entryId: 'm-user-2' }
    })) as { ok: boolean; cancelled: boolean; sessionId: string; oldSessionId: string; text?: string };

    expect(res).toMatchObject({
      ok: true,
      cancelled: false,
      sessionId: 'sess-new',
      oldSessionId: 'sess-orig',
      text: 'second question'
    });
    expect(daemon.pool.hasWorker('sess-orig')).toBe(false);
    expect(daemon.pool.hasWorker('sess-new')).toBe(true);
    expect(w.sessionId).toBe('sess-new');
    expect(path.resolve(w.sessionFile)).toBe(path.resolve(newFile));
    expect(fs.existsSync(oldFile)).toBe(true);

    // Events emitted from this worker must now carry sess-new, not sess-orig
    (daemon.pool as unknown as { emitEvent: (worker: unknown, ev: Record<string, unknown>) => void }).emitEvent(w, {
      type: 'message_delta',
      delta: 'forked reply'
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.sessionId).toBe('sess-new');
  });

  const realPi = findRealPiBinary();
  it.skipIf(!realPi)(
    'real Pi CLI: forks from valid entryId via get_fork_messages and switches worker to new sessionId while keeping old history',
    async () => {
      const { daemon, ws, sessDir, dispatch } = setupHost({ realPi: realPi! });
      const oldId = randomUUID();
      const dir = path.join(sessDir, 'real');
      fs.mkdirSync(dir, { recursive: true });
      const oldFile = path.join(dir, `2026-01-01_${oldId}.jsonl`);
      fs.writeFileSync(
        oldFile,
        [
          JSON.stringify({ type: 'session', version: 3, id: oldId, cwd: ws.path, timestamp: '2026-01-01T00:00:00.000Z' }),
          JSON.stringify({
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp: '2026-01-01T00:00:01.000Z',
            message: { role: 'user', content: 'original forkable prompt' }
          }),
          JSON.stringify({
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp: '2026-01-01T00:00:02.000Z',
            message: { role: 'assistant', content: 'original assistant answer' }
          })
        ].join('\n') + '\n',
        'utf8'
      );

      const res = (await dispatch({
        id: 'f-real',
        method: 'sessions.fork',
        params: { sessionId: oldId }
      })) as { ok: boolean; cancelled: boolean; sessionId: string; oldSessionId: string; text?: string };

      expect(res.ok).toBe(true);
      expect(res.cancelled).toBe(false);
      expect(res.oldSessionId).toBe(oldId);
      expect(res.sessionId).toBeTruthy();
      expect(res.sessionId).not.toBe(oldId);
      expect(res.text).toBe('original forkable prompt');
      expect(daemon.pool.hasWorker(res.sessionId)).toBe(true);
      expect(daemon.pool.hasWorker(oldId)).toBe(false);

      // Original session remains readable with original history
      const oldSnap = (await dispatch({
        id: 'g-old',
        method: 'sessions.get',
        params: { sessionId: oldId }
      })) as { mode: string; entries?: unknown[] };
      expect(oldSnap.mode).toBe('snapshot');
      expect((oldSnap.entries?.length ?? 0) >= 3).toBe(true);
    },
    15000
  );
});
