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
});
