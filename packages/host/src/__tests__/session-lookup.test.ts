import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { SessionLookup } from '../session-lookup.js';
import { HostStore } from '../store.js';

describe('session file lookup', () => {
  let root: string;
  let file: string;
  let indexer: ReadOnlySessionIndexer;
  const header = (id: string) => JSON.stringify({ type: 'session', id, cwd: root }) + '\n';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-lookup-'));
    file = path.join(root, 'dated.jsonl');
    fs.writeFileSync(file, header('first') + '{"type":"message","id":"u1","message":{"role":"user","content":"hello"}}\n');
    indexer = new ReadOnlySessionIndexer(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function daemon() {
    const store = new HostStore(path.join(root, 'host'));
    store.loadOrCreateConfig();
    return new PiGoHostDaemon({
      indexer, store, piConfig: new PiConfigManager(path.join(root, 'agent')), forceMockPi: true
    });
  }

  it('uses one fresh traversal for several cold sessions and none for a live prompt', async () => {
    const host = daemon();
    const second = path.join(root, 'other.jsonl');
    fs.writeFileSync(second, header('second'));
    const prompt = (sessionId: string) => host['dispatchRpc']({
      id: sessionId, method: 'sessions.prompt', params: { sessionId, text: 'continue ' + sessionId }
    });
    try {
      const visits = vi.spyOn(fs, 'readdirSync');
      const scans = () => visits.mock.calls.filter(([dir]) => dir === root).length;
      await Promise.all([prompt('first'), prompt('second')]);
      expect(scans()).toBe(1);
      expect(fs.readFileSync(second, 'utf8')).toContain('continue second');
      expect(fs.readFileSync(file, 'utf8')).not.toContain('continue second');
      await prompt('first');
      expect(scans()).toBe(1);
      host.pool.stopWorkerGracefully('first');
      fs.copyFileSync(file, path.join(root, 'copy.jsonl'));
      await expect(prompt('first')).rejects.toThrow('SESSION_ID_CONFLICT');
      expect(scans()).toBe(2);
    } finally {
      await host.stop();
    }
  });

  it('reserves a session for deletion before yielding to a new prompt', async () => {
    const host = daemon();
    try {
      host.pool.ensureWorker('first', root);
      const params = { sessionId: 'first' };
      const pending = host['dispatchRpc']({ id: 'remove', method: 'sessions.delete', params });
      const prompt = host['dispatchRpc']({ id: 'late', method: 'sessions.prompt', params: { ...params, text: 'late' } });
      const [removed, late] = await Promise.allSettled([pending, prompt]);
      expect(removed.status).toBe('fulfilled');
      expect(late).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('SESSION_BUSY') } });
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      await host.stop();
    }
  });

  it('does not launch Pi to abort an already stopped session', async () => {
    const host = daemon();
    const abort = (sessionId: string) => host['dispatchRpc']({
      id: 'stop', method: 'sessions.abort', params: { sessionId }
    });
    try {
      await expect(abort('first')).resolves.toEqual({ ok: true, alreadyStopped: true });
      expect(host.pool.activeWorkerCount).toBe(0);
      await expect(abort('missing')).rejects.toThrow('SESSION_NOT_FOUND');
      host.pool.ensureWorker('first', root);
      await expect(abort('first')).resolves.toMatchObject({ aborted: true });
    } finally {
      await host.stop();
    }
  });

  it('rechecks only the changed ID when independent creations share a scan', async () => {
    const visits = vi.spyOn(fs, 'readdirSync');
    const ids = ['two', 'three', 'four', 'five'];
    const creations = ids.map(id => indexer.withSessionLookup(id, () => indexer.createSessionFile(id, root)));
    const read = indexer.withSessionLookup('two', () => indexer.findSessionFile('two'));
    const paths = await Promise.all(creations);
    expect(new Set(paths).size).toBe(ids.length);
    expect(await read).toBe(paths[0]);
    expect(visits.mock.calls.filter(([dir]) => dir === root)).toHaveLength(2);
  });

  it('allows a pending shutdown to interrupt a walk of empty directories', async () => {
    fs.unlinkSync(file);
    for (let i = 0; i < 16; i++) fs.mkdirSync(path.join(root, String(i)));
    const signal = new AbortController();
    const visits = vi.spyOn(fs, 'readdirSync');
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now += 8);
    setImmediate(() => signal.abort());
    expect(await indexer.prepareSessionList(signal.signal)).toEqual([]);
    expect(visits.mock.calls.length).toBeLessThan(17);
  });

  it('limits a prepared lookup to synchronous use and invalidates on mutation or failure', async () => {
    const copy = path.join(root, 'duplicate.jsonl');
    const result = await indexer.withSessionLookup('first', async () => {
      expect(indexer.findSessionFile('first')).toBe(file);
      await Promise.resolve();
      fs.copyFileSync(file, copy);
      return indexer.resolveSessionFile('first');
    });
    expect(result.status).toBe('conflict');
    fs.unlinkSync(copy);
    await expect(indexer.withSessionLookup('first', () => {
      expect(indexer.deleteSessionFile('first')).toBe(true);
      expect(indexer.findSessionFile('first')).toBeNull();
      throw new Error('restart');
    })).rejects.toThrow('restart');
    fs.writeFileSync(copy, header('first'));
    expect(indexer.findSessionFile('first')).toBe(copy);
  });

  it('uses the current working directory even if a file is replaced under the same ID', async () => {
    let cwd = 'old';
    const lookup = new SessionLookup(root, () => {
      const headerCwd = cwd;
      cwd = 'changed';
      return { headerId: 'first', headerCwd, isSubagent: false };
    });
    expect(await lookup.withSelection('first', () => lookup.resolve('first')))
      .toMatchObject({ status: 'found', match: { cwd: 'changed' } });
  });

  it('detects a new duplicate in a directory already visited by a yielding scan', async () => {
    const copy = path.join(root, 'late.jsonl');
    const lookup = new SessionLookup(root, () => {
      if (!fs.existsSync(copy)) {
        fs.copyFileSync(file, copy);
        fs.utimesSync(root, 1, 2);
      }
      return { headerId: 'first', isSubagent: false };
    });
    expect(await lookup.withSelection('first', () => lookup.resolve('first')))
      .toMatchObject({ status: 'conflict' });
  });

  it('cancels a prepared write when Host stops before the first slice', async () => {
    const host = daemon();
    const before = fs.readFileSync(file);
    const request = host['dispatchRpc']({ id: 'late', method: 'sessions.prompt', params: { sessionId: 'first', text: 'late' } });
    await Promise.all([host.stop(), expect(request).rejects.toMatchObject({ name: 'AbortError' })]);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(host.pool.activeWorkerCount).toBe(0);
  });

  it('scans once for concurrent pages and trees and refreshes subsequent requests', async () => {
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(root, i + '.jsonl'), header('s' + i));
    fs.writeFileSync(path.join(root, 'sub.jsonl'), '{"type":"session","id":"first","isSubagent":true}\n');
    const read = vi.spyOn(fs, 'readdirSync');
    const [first, tree, other, missing] = await Promise.all([
      indexer.readSessionPageAsync('first', { tailTurns: 1 }),
      indexer.buildSessionTreeAsync('first'),
      indexer.readSessionPageAsync('s55'),
      indexer.buildSessionTreeAsync('absent')
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(first.entries.at(-1)?.id).toBe('u1');
    expect(tree.usage.turnCount).toBe(1);
    expect(other.entries[0]?.id).toBe('s55');
    expect(missing.nodes).toEqual([]);
    fs.copyFileSync(file, path.join(root, 'dup.jsonl'));
    await Promise.all([
      expect(indexer.readSessionPageAsync('first')).rejects.toThrow('SESSION_ID_CONFLICT'),
      expect(indexer.buildSessionTreeAsync('first')).rejects.toThrow('SESSION_ID_CONFLICT')
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(() => indexer.appendSessionName('first', 'bad')).toThrow('SESSION_ID_CONFLICT');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not suppress unreadable directories or reuse cancelled scans', async () => {
    vi.spyOn(fs, 'readdirSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    await expect(indexer.readSessionPageAsync('first')).rejects.toThrow('SESSION_READ_ERROR');
    const controller = new AbortController();
    const stopped = indexer.buildSessionTreeAsync('first', controller.signal);
    controller.abort();
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' });
    expect((await indexer.buildSessionTreeAsync('first')).usage.turnCount).toBe(1);
  });

  it('checks the selected file again and admits later callers to a fresh directory scan', async () => {
    let later: ReturnType<SessionLookup['forRead']> | undefined;
    const lookup = new SessionLookup(root, name => {
      const headerId = JSON.parse(fs.readFileSync(name, 'utf8').split('\n')[0]!).id;
      if (!later) {
        fs.writeFileSync(file, header('unrelated'));
        fs.writeFileSync(path.join(root, 'late.jsonl'), header('late'));
        later = lookup.forRead('late');
      }
      return { headerId, isSubagent: false };
    });
    expect(await lookup.forRead('first')).toEqual({ status: 'not_found' });
    expect(await later).toMatchObject({ status: 'found', match: { id: 'late' } });
  });

  it('uses the new worker cursor when a stream is replaced before a snapshot finishes', async () => {
    const host = daemon();
    const get = (lastSeq?: number, streamId?: string) => host['dispatchRpc']({
      id: 'read', method: 'sessions.get', params: { sessionId: 'first', lastSeq, streamId }
    });
    try {
      const old = host.pool.ensureWorker('first', root);
      const snapshot = get();
      host.pool.stopWorkerGracefully('first');
      await host.pool.sendRpc('first', root, { type: 'prompt', message: 'second' });
      const active = host.pool.getActiveWorkerInfo('first')!;
      expect(active.streamId).not.toBe(old.streamId);
      const { maxSeq } = host.pool.replay('first', 0);
      expect(await snapshot).toMatchObject({
        mode: 'snapshot', running: false, maxSeq, streamId: active.streamId, totalTurns: 2
      });
      const scan = vi.spyOn(fs, 'readdirSync');
      expect(await get(maxSeq, active.streamId)).toMatchObject({ mode: 'delta', events: [], maxSeq });
      expect(scan).not.toHaveBeenCalled();
    } finally {
      await host.stop();
    }
  });
});
