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

describe('R03: strict workspace validation and session ownership (no silent fallback to homedir or ws[0])', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function createIsolatedDaemon() {
    const cfgDir = makeTempDir('pigo-r03-cfg-');
    const agentDir = makeTempDir('pigo-r03-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer: new ReadOnlySessionIndexer(sessDir),
      forceMockPi: true
    });
    cleanups.push(() => {
      void daemon.stop();
    });
    return { daemon, store, sessDir };
  }

  it('rejects sessions.create when workspace list is empty, workspace was removed, or directory no longer exists', async () => {
    const { daemon, store, sessDir } = createIsolatedDaemon();
    const ws1Dir = makeTempDir('pigo-r03-ws1-');
    const wsGoneDir = makeTempDir('pigo-r03-gone-');
    cleanups.push(() => {
      fs.rmSync(ws1Dir, { recursive: true, force: true });
      fs.rmSync(wsGoneDir, { recursive: true, force: true });
    });

    const pool = (daemon as unknown as { pool: { sendRpc: (...args: unknown[]) => Promise<unknown> } }).pool;
    const sendSpy = vi.spyOn(pool, 'sendRpc');
    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    // 1. Empty workspace list + empty workspaceId
    await expect(
      dispatch({ id: '1', method: 'sessions.create', params: { workspaceId: '', prompt: 'hello' } })
    ).rejects.toThrow(/WORKSPACE_REQUIRED|未指定工作区/i);

    // 2. Register ws1 and wsGone, then remove ws1 from registry and delete wsGone from disk
    const ws1 = store.addWorkspace(ws1Dir, 'ws1');
    const wsGone = store.addWorkspace(wsGoneDir, 'wsGone');
    store.removeWorkspace(ws1.id);
    fs.rmSync(wsGoneDir, { recursive: true, force: true });

    await expect(
      dispatch({ id: '2', method: 'sessions.create', params: { workspaceId: ws1.id, prompt: 'hello' } })
    ).rejects.toThrow(/WORKSPACE_NOT_FOUND|工作区不存在/i);

    await expect(
      dispatch({ id: '3', method: 'sessions.create', params: { workspaceId: wsGone.id, prompt: 'hello' } })
    ).rejects.toThrow(/WORKSPACE_DIR_MISSING|目录已不存在/i);

    // Invalid requests must NEVER invoke Pi or create any session file
    expect(sendSpy).not.toHaveBeenCalled();
    expect(fs.readdirSync(sessDir)).toHaveLength(0);
  });

  it('rejects sessions.prompt for an unknown session ID without invoking Pi or creating files', async () => {
    const { daemon, store, sessDir } = createIsolatedDaemon();
    const ws1Dir = makeTempDir('pigo-r03-ws1-');
    cleanups.push(() => fs.rmSync(ws1Dir, { recursive: true, force: true }));
    store.addWorkspace(ws1Dir, 'ws1');

    const pool = (daemon as unknown as { pool: { sendRpc: (...args: unknown[]) => Promise<unknown> } }).pool;
    const sendSpy = vi.spyOn(pool, 'sendRpc');
    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    await expect(
      dispatch({ id: '4', method: 'sessions.prompt', params: { sessionId: 'sess-does-not-exist', text: 'hi' } })
    ).rejects.toThrow(/SESSION_NOT_FOUND|会话不存在/i);

    expect(sendSpy).not.toHaveBeenCalled();
    expect(fs.readdirSync(sessDir)).toHaveLength(0);
  });

  it('uses the selected second workspace for create and resume, and keeps historical sessions readable if directory is later deleted', async () => {
    const { daemon, store } = createIsolatedDaemon();
    const ws1Dir = makeTempDir('pigo-r03-ws1-');
    const ws2Dir = makeTempDir('pigo-r03-ws2-');
    cleanups.push(() => {
      fs.rmSync(ws1Dir, { recursive: true, force: true });
      fs.rmSync(ws2Dir, { recursive: true, force: true });
    });

    store.addWorkspace(ws1Dir, 'first');
    const ws2 = store.addWorkspace(ws2Dir, 'second');

    const pool = (daemon as unknown as { pool: { sendRpc: (...args: unknown[]) => Promise<unknown> } }).pool;
    const recordedCwds: string[] = [];
    const origSend = pool.sendRpc.bind(pool);
    vi.spyOn(pool, 'sendRpc').mockImplementation(async (...args: unknown[]) => {
      recordedCwds.push(String(args[1]));
      return origSend(...args);
    });
    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    const created = (await dispatch({
      id: '5',
      method: 'sessions.create',
      params: { workspaceId: ws2.id, prompt: 'run in second workspace' }
    })) as { sessionId: string };

    expect(path.resolve(recordedCwds[0] || '')).toBe(path.resolve(ws2Dir));

    // Resume on same session also uses ws2Dir
    await dispatch({
      id: '6',
      method: 'sessions.prompt',
      params: { sessionId: created.sessionId, text: 'follow up' }
    });
    expect(path.resolve(recordedCwds[recordedCwds.length - 1] || '')).toBe(path.resolve(ws2Dir));

    // If ws2Dir is later removed from disk, read-only sessions.get still reads history, while prompt rejects
    fs.rmSync(ws2Dir, { recursive: true, force: true });
    const snap = (await dispatch({
      id: '7',
      method: 'sessions.get',
      params: { sessionId: created.sessionId }
    })) as { mode: string; entries?: unknown[] };
    expect(snap.mode).toBe('snapshot');
    expect((snap.entries?.length ?? 0) > 0).toBe(true);

    await expect(
      dispatch({ id: '8', method: 'sessions.prompt', params: { sessionId: created.sessionId, text: 'after delete' } })
    ).rejects.toThrow(/SESSION_DIR_MISSING|目录已不存在/i);
  });
});
