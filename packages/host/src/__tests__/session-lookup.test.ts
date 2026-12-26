import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { SessionLookup } from '../session-lookup.js';
import { HostStore } from '../store.js';

describe('read-only session lookup', () => {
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
    const store = new HostStore(path.join(root, 'host'));
    store.loadOrCreateConfig();
    const host = new PiGoHostDaemon({
      indexer, store, piConfig: new PiConfigManager(path.join(root, 'agent')), forceMockPi: true
    });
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
