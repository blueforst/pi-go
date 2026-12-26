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

describe('R04 (Host): safe session deletion distinguishes deleted, not_found, io_error, and conflict', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function denyRead(target: string) {
    const stat = fs.statSync(target);
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      fs.chmodSync(target, 0);
      cleanups.push(() => {
        if (fs.existsSync(target)) fs.chmodSync(target, stat.mode & 0o777);
      });
      return;
    }
    // Windows chmod only affects writes, and root can still read mode 000.
    // Inject the same read error for this path, leaving all writes real.
    const denied = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    if (stat.isDirectory()) {
      const readdir = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementation((...args) => {
        if (args[0] === target) throw denied;
        return readdir(...args);
      });
    } else {
      const open = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (args[0] === target) throw denied;
        return open(...args);
      });
    }
  }

  function setupHost() {
    const cfgDir = makeTempDir('pigo-r04-cfg-');
    const agentDir = makeTempDir('pigo-r04-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-r04-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);
    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer,
      forceMockPi: true
    });
    cleanups.push(() => {
      void daemon.stop();
    });

    const broadcasts: unknown[] = [];
    vi.spyOn(daemon as unknown as { broadcastToPeers: (m: unknown) => void }, 'broadcastToPeers').mockImplementation(
      (msg) => {
        broadcasts.push(msg);
      }
    );

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    return { daemon, store, indexer, ws, wsDir, sessDir, broadcasts, dispatch };
  }

  it('does not publish or cache a worker title if both Pi and direct persistence fail', async () => {
    const { daemon, ws, indexer, dispatch, broadcasts } = setupHost();
    const id = 'sess-rename';
    daemon.pool.ensureWorker(id, ws.path, { create: true });
    vi.spyOn(daemon.pool, 'sendRpc').mockRejectedValue(new Error('Pi failed'));
    vi.spyOn(indexer, 'appendSessionName').mockImplementation(() => { throw new Error('disk full'); });
    await expect(dispatch({ id: 'r1', method: 'sessions.rename', params: { sessionId: id, title: 'lost' } }))
      .rejects.toThrow('disk full');
    expect(daemon.pool.getActiveWorkerInfo(id)?.title).toBeUndefined();
    expect(broadcasts).toHaveLength(0);
  });

  it('does not allow late title generation to overwrite a manual rename', async () => {
    const { daemon, ws, dispatch, broadcasts } = setupHost();
    const id = 'sess-summary';
    daemon.pool.ensureWorker(id, ws.path, { create: true });
    const host = daemon as unknown as {
      config: { titleSummaryModel?: string };
      piConfig: PiConfigManager;
      maybeAutoSummarizeTitle: (id: string, cwd: string, prompt: string) => Promise<void>;
    };
    host.config.titleSummaryModel = 'model';
    let complete!: (title: string) => void;
    vi.spyOn(host.piConfig, 'generateSessionTitle').mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const summary = host.maybeAutoSummarizeTitle(id, ws.path, 'start');
    await dispatch({ id: 'r2', method: 'sessions.rename', params: { sessionId: id, title: 'manual' } });
    complete('generated');
    await summary;
    expect(daemon.pool.getActiveWorkerInfo(id)?.title).toBe('manual');
    expect(broadcasts).toHaveLength(1);
  });

  it('preserves file, metadata, and avoids session_deleted broadcast when unlink fails with I/O error', async () => {
    const { store, indexer, ws, broadcasts, dispatch } = setupHost();
    const file = indexer.createSessionFile('sess-io-fail', ws.path);
    indexer.appendSessionName('sess-io-fail', 'Pinned Chat', ws.path);
    store.setSessionMeta('sess-io-fail', { pinned: true });

    const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw eacces;
    });

    await expect(
      dispatch({ id: 'd1', method: 'sessions.delete', params: { sessionId: 'sess-io-fail' } })
    ).rejects.toThrow(/SESSION_DELETE_FAILED|permission denied|删除失败/i);

    // File, title, pinned metadata remain untouched; no fake session_deleted broadcast
    expect(fs.existsSync(file)).toBe(true);
    expect(store.getSessionMetaMap()['sess-io-fail']?.pinned).toBe(true);
    expect(indexer.listSessions([ws], new Set())[0]?.title).toBe('Pinned Chat');
    expect(broadcasts).toHaveLength(0);
  });

  it('rejects deleting duplicate-ID conflict sessions without removing files, metadata, or broadcasting', async () => {
    const { store, sessDir, wsDir, broadcasts, dispatch } = setupHost();
    const d1 = path.join(sessDir, 'a');
    const d2 = path.join(sessDir, 'b');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    const f1 = path.join(d1, '2026-01-01_dup.jsonl');
    const f2 = path.join(d2, 'dup.jsonl');
    const header = JSON.stringify({ type: 'session', version: 3, id: 'sess-dup', cwd: wsDir, timestamp: new Date().toISOString() });
    fs.writeFileSync(f1, header + '\n');
    fs.writeFileSync(f2, header + '\n');
    store.setSessionMeta('sess-dup', { archived: true });

    await expect(
      dispatch({ id: 'd2', method: 'sessions.delete', params: { sessionId: 'sess-dup' } })
    ).rejects.toThrow(/SESSION_ID_CONFLICT|冲突/i);

    expect(fs.existsSync(f1)).toBe(true);
    expect(fs.existsSync(f2)).toBe(true);
    expect(store.getSessionMetaMap()['sess-dup']?.archived).toBe(true);
    expect(broadcasts).toHaveLength(0);
  });

  it('explicitly distinguishes deleted vs idempotent not_found and cleans metadata accordingly', async () => {
    const { store, indexer, ws, broadcasts, dispatch } = setupHost();

    // Missing session -> explicit not_found status, no bogus broadcast if no meta existed
    const notFoundRes = (await dispatch({
      id: 'd3',
      method: 'sessions.delete',
      params: { sessionId: 'sess-never-existed' }
    })) as { ok: boolean; deleted: boolean; status: string; alreadyGone?: boolean };
    expect(notFoundRes).toMatchObject({ ok: true, deleted: false, status: 'not_found', alreadyGone: true });
    expect(broadcasts).toHaveLength(0);

    // Existing session -> deleted, meta cleaned, broadcast emitted once
    const file = indexer.createSessionFile('sess-real', ws.path);
    store.setSessionMeta('sess-real', { pinned: true });
    const deletedRes = (await dispatch({
      id: 'd4',
      method: 'sessions.delete',
      params: { sessionId: 'sess-real' }
    })) as { ok: boolean; deleted: boolean; status: string };
    expect(deletedRes).toMatchObject({ ok: true, deleted: true, status: 'deleted' });
    expect(fs.existsSync(file)).toBe(false);
    expect(store.getSessionMetaMap()['sess-real']).toBeUndefined();
    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      type: 'session_event',
      sessionId: 'sess-real',
      event: { type: 'session_deleted' }
    });
  });

  it('refuses to delete a single unreadable pinned JSONL file, keeping file, metadata, and zero broadcasts', async () => {
    const { store, indexer, ws, broadcasts, dispatch } = setupHost();
    const file = indexer.createSessionFile('sess-unreadable-one', ws.path);
    store.setSessionMeta('sess-unreadable-one', { pinned: true });

    denyRead(file);

    const lookup = indexer.resolveSessionFile('sess-unreadable-one');
    expect(lookup.status).toBe('unreadable');

    await expect(
      dispatch({ id: 'd-unr-1', method: 'sessions.delete', params: { sessionId: 'sess-unreadable-one' } })
    ).rejects.toThrow(/SESSION_READ_ERROR|不可读/i);

    expect(fs.existsSync(file)).toBe(true);
    expect(store.getSessionMetaMap()['sess-unreadable-one']?.pinned).toBe(true);
    expect(broadcasts).toHaveLength(0);
  });

  it('refuses to delete when two same-ID files exist and one is unreadable, keeping both files and metadata intact', async () => {
    const { store, indexer, sessDir, wsDir, broadcasts, dispatch } = setupHost();
    const d1 = path.join(sessDir, 'readable');
    const d2 = path.join(sessDir, 'locked');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });

    const fReadable = path.join(d1, '2026-01-01_copy1.jsonl');
    const fLocked = path.join(d2, '2026-01-02_copy2.jsonl');
    const header = JSON.stringify({
      type: 'session',
      version: 3,
      id: 'sess-half-locked',
      cwd: wsDir,
      timestamp: new Date().toISOString()
    });
    fs.writeFileSync(fReadable, header + '\n');
    fs.writeFileSync(fLocked, header + '\n');
    store.setSessionMeta('sess-half-locked', { pinned: true });

    denyRead(fLocked);

    const lookup = indexer.resolveSessionFile('sess-half-locked');
    expect(lookup.status).toBe('unreadable');

    await expect(
      dispatch({ id: 'd-unr-2', method: 'sessions.delete', params: { sessionId: 'sess-half-locked' } })
    ).rejects.toThrow(/SESSION_READ_ERROR|不可读/i);

    expect(fs.existsSync(fReadable)).toBe(true);
    expect(fs.existsSync(fLocked)).toBe(true);
    expect(store.getSessionMetaMap()['sess-half-locked']?.pinned).toBe(true);
    expect(broadcasts).toHaveLength(0);
  });

  it('refuses to claim not_found or delete metadata when a subdirectory under sessionsRoot is unreadable', async () => {
    const { store, indexer, sessDir, wsDir, broadcasts, dispatch } = setupHost();
    const lockedDir = path.join(sessDir, 'no-access');
    fs.mkdirSync(lockedDir, { recursive: true });
    const hiddenFile = path.join(lockedDir, 'hidden.jsonl');
    fs.writeFileSync(
      hiddenFile,
      JSON.stringify({ type: 'session', version: 3, id: 'sess-in-locked-dir', cwd: wsDir }) + '\n'
    );
    store.setSessionMeta('sess-in-locked-dir', { pinned: true });

    denyRead(lockedDir);

    expect(indexer.resolveSessionFile('sess-in-locked-dir').status).toBe('unreadable');

    await expect(
      dispatch({ id: 'd-unr-3', method: 'sessions.delete', params: { sessionId: 'sess-in-locked-dir' } })
    ).rejects.toThrow(/SESSION_READ_ERROR|不可读/i);

    expect(store.getSessionMetaMap()['sess-in-locked-dir']?.pinned).toBe(true);
    expect(broadcasts).toHaveLength(0);
  });
});
