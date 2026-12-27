import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestCleanup } from './helpers/cleanup.js';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { findRealPiBinary } from './helpers/find-pi.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('R10 (Host): sessions.fork resolves entryId via get_fork_messages, handles cancel, and rebinds worker to new session', () => {
  const cleanups = new TestCleanup();

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanups.run();
  });

  function setupHost(opts?: { realPi?: string }) {
    const cfgDir = makeTempDir('pigo-r10-cfg-');
    const agentDir = makeTempDir('pigo-r10-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-r10-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.removeDirectories(cfgDir, agentDir, wsDir);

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
    cleanups.push(() => daemon.stop());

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

  it.each(['fork-error', 'lost-state', 'missing', 'old-id', 'old-file', 'outside', 'wrong-parent', 'worker-exit'])(
    'detaches an uncertain fork without retrying the write or reusing the process (%s)', async problem => {
      const { daemon, indexer, ws, dispatch } = setupHost();
      const file = indexer.createSessionFile('original', ws.path);
      const saved = fs.readFileSync(file);
      const worker = daemon.pool.ensureWorker('original', ws.path);
      const target = path.join(path.dirname(file), 'branch.jsonl');
      if (problem === 'wrong-parent') {
        fs.writeFileSync(target, JSON.stringify({ type: 'session', id: 'branch', parentSession: 'unrelated' }) + '\n');
      }
      const send = vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_id, _cwd, cmd) => {
        if (cmd.type === 'fork') {
          if (problem === 'fork-error') throw new Error('lost fork reply');
          if (problem === 'worker-exit') daemon.pool.stopWorkerGracefully('original');
          return { text: 'second question', cancelled: false };
        }
        if (problem === 'lost-state') throw new Error('lost state');
        if (problem === 'missing') return {};
        return {
          sessionId: problem === 'old-id' ? 'original' : 'branch',
          sessionFile: problem === 'old-file' ? file : problem === 'outside' ? path.join(ws.path, 'other.jsonl') : target
        };
      });
      await expect(dispatch({
        id: 'uncertain', method: 'sessions.fork', params: { sessionId: 'original', entryId: 'u2' }
      })).rejects.toThrow(/lost|FORK_UNCONFIRMED/);
      const calls = send.mock.calls.map(([, , command]) => command.type);
      expect(calls).toEqual(['fork-error', 'worker-exit'].includes(problem) ? ['fork'] : ['fork', 'get_state']);
      send.mockRestore();
      expect(daemon.pool.hasWorker('original')).toBe(false);
      expect(daemon.pool.hasWorker('branch')).toBe(false);
      expect(fs.readFileSync(file)).toEqual(saved);
      const restored = daemon.pool.ensureWorker('original', ws.path);
      expect(restored.streamId).not.toBe(worker.streamId);
      expect(restored.sessionFile).toBe(file);
      expect(fs.existsSync(target)).toBe(problem === 'wrong-parent');
    }
  );

  it('keeps the source reserved until lookup completes and never replaces a live branch worker', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    const file = indexer.createSessionFile('original', ws.path);
    const pool = daemon.pool;
    const source = pool.ensureWorker('original', ws.path);
    const branch = pool.ensureWorker('branch', ws.path, { create: true });
    branch.running = true;
    fs.writeFileSync(branch.sessionFile, JSON.stringify({ type: 'session', id: 'branch', parentSession: file }) + '\n');
    const request = { id: 'busy', method: 'sessions.fork', params: { sessionId: 'original', entryId: 'u2' } };
    const send = vi.spyOn(pool, 'sendRpc').mockImplementation(async (_id, _cwd, cmd) =>
      cmd.type === 'fork' ? { cancelled: false } : { sessionId: 'branch', sessionFile: branch.sessionFile }
    );
    source.running = true;
    await expect(dispatch(request)).rejects.toThrow('SESSION_BUSY');
    expect(send).not.toHaveBeenCalled();
    source.running = false;
    const find = indexer.findSessionFile.bind(indexer);
    vi.spyOn(indexer, 'findSessionFile').mockImplementation(id => {
      if (id === 'branch') {
        expect(pool.busyWorkerCount).toBe(2);
        expect(pool.recycleIdleWorkers().recycled).toBe(0);
      }
      return find(id);
    });
    await expect(dispatch(request)).rejects.toThrow('FORK_UNCONFIRMED');
    expect(source.reloadPending).toBe(true);
    expect(pool.hasWorker('original')).toBe(false);
    expect(pool.getActiveWorkerInfo('branch')).toMatchObject({ streamId: branch.streamId, running: true });
    expect(pool.busyWorkerCount).toBe(1);
  });

  it('rebinds worker to forked sessionId so future events emit under new sessionId and old session stays intact', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    const oldFile = indexer.createSessionFile('sess-orig', ws.path);
    const newFile = path.join(path.dirname(oldFile), 'forked_sess-new.jsonl');
    fs.writeFileSync(
      newFile,
      JSON.stringify({ type: 'session', version: 3, id: 'sess-new', cwd: ws.path, parentSession: oldFile, timestamp: new Date().toISOString() }) +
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

  it('allows follow-up sessions.prompt and lists forked session even before Pi writes new JSONL to disk, while still rejecting unknown IDs', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    const oldFile = indexer.createSessionFile('sess-1turn', ws.path);
    const oldContentBefore = fs.readFileSync(oldFile, 'utf8');
    const unmaterializedFile = path.join(path.dirname(oldFile), '2026-12-22_sess-fork-lazy.jsonl');
    expect(fs.existsSync(unmaterializedFile)).toBe(false);

    daemon.pool.ensureWorker('sess-1turn', ws.path);

    const promptCalls: Array<{ sid: string; cwd: string; cmd: Record<string, unknown> }> = [];
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (sid, cwd, cmd) => {
      if (cmd.type === 'get_fork_messages') return { messages: [{ entryId: 'u1', text: 'first prompt' }] };
      if (cmd.type === 'fork') return { text: 'first prompt', cancelled: false };
      if (cmd.type === 'get_state') return { sessionId: 'sess-fork-lazy', sessionFile: unmaterializedFile };
      if (cmd.type === 'prompt') {
        promptCalls.push({ sid, cwd, cmd });
        return { disposition: 'started' };
      }
      return { ok: true };
    });

    const forkRes = (await dispatch({
      id: 'f-lazy',
      method: 'sessions.fork',
      params: { sessionId: 'sess-1turn' }
    })) as { ok: boolean; sessionId: string; workspaceId?: string };

    expect(forkRes.ok).toBe(true);
    expect(forkRes.sessionId).toBe('sess-fork-lazy');
    expect(forkRes.workspaceId).toBe(ws.id);
    expect(fs.existsSync(unmaterializedFile)).toBe(false);

    // sessions.list must include the newly forked live session alongside the original
    const listRes = (await dispatch({ id: 'l-lazy', method: 'sessions.list', params: {} })) as {
      sessions: Array<{ id: string; workspaceId: string }>;
    };
    const listedFork = listRes.sessions.find((s) => s.id === 'sess-fork-lazy');
    expect(listedFork).toBeDefined();
    expect(listedFork?.workspaceId).toBe(ws.id);
    expect(listRes.sessions.some((s) => s.id === 'sess-1turn')).toBe(true);

    // Follow-up prompt on the unmaterialized fork must reach pool.sendRpc with trusted cwd
    await expect(
      dispatch({
        id: 'p-lazy',
        method: 'sessions.prompt',
        params: { sessionId: 'sess-fork-lazy', text: 'continue after first-turn fork' }
      })
    ).resolves.toMatchObject({ disposition: 'started' });
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.sid).toBe('sess-fork-lazy');
    expect(path.resolve(promptCalls[0]!.cwd)).toBe(path.resolve(ws.path));

    // R03 unknown ID rejection must remain strict
    await expect(
      dispatch({
        id: 'p-unknown',
        method: 'sessions.prompt',
        params: { sessionId: 'sess-totally-unknown', text: 'should fail' }
      })
    ).rejects.toThrow(/SESSION_NOT_FOUND|不存在/i);

    // Original session file remains untouched
    expect(fs.readFileSync(oldFile, 'utf8')).toBe(oldContentBefore);
  });

  const realPi = findRealPiBinary();
  it.skipIf(!realPi)(
    'real Pi CLI: forks from first user message (unmaterialized file), lists new session, allows follow-up prompt, and keeps old history',
    async () => {
      const { daemon, ws, sessDir, dispatch } = setupHost({ realPi: realPi! });
      const oldId = randomUUID();
      const dir = path.join(sessDir, 'real');
      fs.mkdirSync(dir, { recursive: true });
      const oldFile = path.join(dir, `2026-01-01_${oldId}.jsonl`);
      const originalRaw =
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
        ].join('\n') + '\n';
      fs.writeFileSync(oldFile, originalRaw, 'utf8');

      const res = (await dispatch({
        id: 'f-real',
        method: 'sessions.fork',
        params: { sessionId: oldId }
      })) as { ok: boolean; cancelled: boolean; sessionId: string; oldSessionId: string; sessionFile?: string; text?: string };

      expect(res.ok).toBe(true);
      expect(res.cancelled).toBe(false);
      expect(res.oldSessionId).toBe(oldId);
      expect(res.sessionId).toBeTruthy();
      expect(res.sessionId).not.toBe(oldId);
      expect(res.text).toBe('original forkable prompt');
      expect(daemon.pool.hasWorker(res.sessionId)).toBe(true);
      expect(daemon.pool.hasWorker(oldId)).toBe(false);

      // Even before Pi flushes the new file to disk, sessions.list must include the forked session
      const listRes = (await dispatch({ id: 'l-real', method: 'sessions.list', params: {} })) as {
        sessions: Array<{ id: string; workspaceId: string }>;
      };
      expect(listRes.sessions.some((s) => s.id === res.sessionId && s.workspaceId === ws.id)).toBe(true);
      expect(listRes.sessions.some((s) => s.id === oldId)).toBe(true);

      // Follow-up sessions.prompt must pass resolveSessionCwd and reach pool.sendRpc (intercepted before network inference)
      const origSendRpc = daemon.pool.sendRpc.bind(daemon.pool);
      const intercepted: Array<{ sid: string; cwd: string; type: unknown; message: unknown }> = [];
      vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (sid, cwd, cmd, opts) => {
        if (cmd.type === 'prompt') {
          intercepted.push({ sid, cwd, type: cmd.type, message: cmd.message });
          return { disposition: 'started' };
        }
        return origSendRpc(sid, cwd, cmd, opts);
      });

      const followUp = await dispatch({
        id: 'p-real-fork',
        method: 'sessions.prompt',
        params: { sessionId: res.sessionId, text: 'follow up on first-message fork' }
      });
      expect(followUp).toMatchObject({ disposition: 'started' });
      expect(intercepted).toHaveLength(1);
      expect(intercepted[0]?.sid).toBe(res.sessionId);
      expect(path.resolve(intercepted[0]!.cwd)).toBe(path.resolve(ws.path));

      // Unknown session ID must still be rejected by R03
      await expect(
        dispatch({
          id: 'p-real-unknown',
          method: 'sessions.prompt',
          params: { sessionId: 'sess-unknown-r03', text: 'must reject' }
        })
      ).rejects.toThrow(/SESSION_NOT_FOUND|不存在/i);

      // Original session remains readable with original messages intact
      expect(fs.readFileSync(oldFile, 'utf8').startsWith(originalRaw)).toBe(true);
      const oldSnap = (await dispatch({
        id: 'g-old',
        method: 'sessions.get',
        params: { sessionId: oldId }
      })) as { mode: string; entries?: Array<{ type?: string; id?: string; message?: { role?: string; content?: unknown } }> };
      expect(oldSnap.mode).toBe('snapshot');
      const oldMessages = (oldSnap.entries ?? []).filter((e) => e.type === 'message');
      expect(oldMessages.map((e) => e.id)).toEqual(['u1', 'a1']);
    },
    15000
  );

  it.skipIf(!realPi)(
    'B1 (real Pi CLI, maxWorkers=1): evicting an unmaterialized first-turn fork persists its v3 header so list, reopen, and follow-up prompt all succeed',
    async () => {
      const cfgDir = makeTempDir('pigo-b1-cfg-');
      const agentDir = makeTempDir('pigo-b1-agent-');
      const sessDir = path.join(agentDir, 'sessions');
      const wsDir = makeTempDir('pigo-b1-ws-');
      fs.mkdirSync(sessDir, { recursive: true });
      cleanups.removeDirectories(cfgDir, agentDir, wsDir);

      const store = new HostStore(cfgDir);
      store.loadOrCreateConfig({ piCommand: realPi!, maxConcurrentWorkers: 1 });
      const ws = store.addWorkspace(wsDir, 'repo');
      const indexer = new ReadOnlySessionIndexer(sessDir);
      const daemon = new PiGoHostDaemon({
        store,
        piConfig: new PiConfigManager(agentDir),
        indexer,
        forceMockPi: false
      });
      cleanups.push(() => daemon.stop());
      const dispatch = (req: Record<string, unknown>) =>
        (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

      const oldId = randomUUID();
      const dir = path.join(sessDir, 'real');
      fs.mkdirSync(dir, { recursive: true });
      const oldFile = path.join(dir, `2026-01-01_${oldId}.jsonl`);
      const originalRaw =
        [
          JSON.stringify({ type: 'session', version: 3, id: oldId, cwd: ws.path, timestamp: '2026-01-01T00:00:00.000Z' }),
          JSON.stringify({
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp: '2026-01-01T00:00:01.000Z',
            message: { role: 'user', content: 'only user prompt' }
          }),
          JSON.stringify({
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            timestamp: '2026-01-01T00:00:02.000Z',
            message: { role: 'assistant', content: 'only assistant answer' }
          })
        ].join('\n') + '\n';
      fs.writeFileSync(oldFile, originalRaw, 'utf8');

      // 1. Fork from 1st user message -> Pi returns new sessionId with unmaterialized file
      const forkRes = (await dispatch({
        id: 'b1-fork',
        method: 'sessions.fork',
        params: { sessionId: oldId }
      })) as { ok: boolean; sessionId: string; sessionFile?: string };
      expect(forkRes.ok).toBe(true);
      const forkId = forkRes.sessionId;
      expect(forkId).not.toBe(oldId);
      expect(forkRes.sessionFile && fs.existsSync(forkRes.sessionFile)).toBe(false);

      // 2. Trigger pool capacity eviction (maxWorkers=1) by opening original session oldId before prompting forkId
      const origState = (await daemon.pool.sendRpc(oldId, ws.path, { type: 'get_state' })) as { sessionId?: string };
      expect(origState.sessionId).toBe(oldId);
      expect(daemon.pool.hasWorker(forkId)).toBe(false);

      // 3. Eviction persisted the unmaterialized fork header on disk -> forkId MUST still appear in sessions.list!
      expect(forkRes.sessionFile && fs.existsSync(forkRes.sessionFile)).toBe(true);
      const listAfterEvict = (await dispatch({ id: 'b1-list', method: 'sessions.list', params: {} })) as {
        sessions: Array<{ id: string; workspaceId: string }>;
      };
      expect(listAfterEvict.sessions.some((s) => s.id === forkId && s.workspaceId === ws.id)).toBe(true);
      expect(listAfterEvict.sessions.some((s) => s.id === oldId)).toBe(true);

      // 4. Returning to forkId reopens real Pi on the persisted fork file cleanly (messageCount === 0, same sessionId)
      const reopenedState = (await daemon.pool.sendRpc(forkId, ws.path, { type: 'get_state' })) as {
        sessionId?: string;
        messageCount?: number;
      };
      expect(reopenedState.sessionId).toBe(forkId);
      expect(reopenedState.messageCount).toBe(0);

      // 5. Follow-up sessions.prompt on forkId reaches sendRpc with trusted workspace path (never SESSION_NOT_FOUND)
      const origSendRpc = daemon.pool.sendRpc.bind(daemon.pool);
      const promptIntercepted: Array<{ sid: string; cwd: string }> = [];
      vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (sid, cwd, cmd, opts) => {
        if (cmd.type === 'prompt') {
          promptIntercepted.push({ sid, cwd });
          return { disposition: 'started' };
        }
        return origSendRpc(sid, cwd, cmd, opts);
      });
      await expect(
        dispatch({ id: 'b1-prompt', method: 'sessions.prompt', params: { sessionId: forkId, text: 'branch msg 1' } })
      ).resolves.toMatchObject({ disposition: 'started' });
      expect(promptIntercepted).toHaveLength(1);
      expect(promptIntercepted[0]?.sid).toBe(forkId);
      expect(path.resolve(promptIntercepted[0]!.cwd)).toBe(path.resolve(ws.path));

      // 6. R03 unknown session rejection and original history remain intact
      await expect(
        dispatch({ id: 'b1-unknown', method: 'sessions.prompt', params: { sessionId: 'sess-never', text: 'nope' } })
      ).rejects.toThrow(/SESSION_NOT_FOUND|不存在/i);
      expect(fs.readFileSync(oldFile, 'utf8').startsWith(originalRaw)).toBe(true);
    },
    20_000
  );
});
