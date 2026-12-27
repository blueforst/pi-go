import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { TestCleanup } from './helpers/cleanup.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';
import { findRealPiBinary } from './helpers/find-pi.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePiSessionFile(filePath: string, id: string, cwd: string, userMessage?: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const now = new Date().toISOString();
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id, timestamp: now, cwd })
  ];
  if (userMessage) {
    lines.push(
      JSON.stringify({
        type: 'message',
        id: 'm-1',
        parentId: null,
        timestamp: now,
        message: { role: 'user', content: [{ type: 'text', text: userMessage }], timestamp: Date.now() }
      })
    );
  }
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
}

describe('R01: session file resolution, resume vs create, and duplicate ID conflict detection', () => {
  const cleanups = new TestCleanup();

  afterEach(async () => {
    await cleanups.run();
  });

  it('does not overwrite a filename owned by a different session or subagent', () => {
    const root = makeTempDir('pigo-r01-occupied-');
    cleanups.removeDirectories(root);
    const indexer = new ReadOnlySessionIndexer(root);
    const file = indexer.createSessionFile('busy', root);
    for (const header of [{ id: 'another' }, { id: 'busy', isSubagent: true }]) {
      const text = JSON.stringify({ type: 'session', ...header, cwd: root }) + '\n';
      fs.writeFileSync(file, text);
      expect(indexer.resolveSessionFile('busy').status).toBe('not_found');
      expect(() => indexer.createSessionFile('busy', root)).toThrow('SESSION_FILE_EXISTS');
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
    }
  });

  it('only creates a file inside the session directory, including on Windows', () => {
    const root = makeTempDir('pigo-r01-folder-');
    cleanups.removeDirectories(root);
    const indexer = new ReadOnlySessionIndexer(path.join(root, 'library'));
    for (const id of ['../other', '..\\other', 'C:other', '', 'bad\0id']) {
      expect(() => indexer.createSessionFile(id, root)).toThrow('INVALID_SESSION_ID');
    }
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('does not follow a replaced workspace session directory', () => {
    const root = makeTempDir('pigo-r01-link-');
    cleanups.removeDirectories(root);
    const indexer = new ReadOnlySessionIndexer(path.join(root, 'library'));
    const folder = path.dirname(indexer.createSessionFile('original', root));
    const moved = path.join(root, 'moved');
    fs.renameSync(folder, moved);
    fs.symlinkSync(moved, folder, 'junction');
    expect(() => indexer.createSessionFile('next', root)).toThrow('INVALID_SESSION_DIRECTORY');
    expect(fs.readdirSync(moved)).toEqual(['original.jsonl']);
  });

  it('resumes an existing timestamped Pi JSONL file without creating a duplicate', () => {
    const root = makeTempDir('pigo-r01-ts-');
    const wsDir = makeTempDir('pigo-r01-ws-');
    cleanups.removeDirectories(root, wsDir);

    const id = randomUUID();
    const origFile = path.resolve(root, 'existing', `2026-01-01_${id}.jsonl`);
    writePiSessionFile(origFile, id, wsDir, 'hello from timestamped history');

    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({ indexer, forceMock: true, onEvent() {} });
    cleanups.push(() => pool.stopAll());

    const worker = pool.ensureWorker(id, wsDir);
    expect(path.resolve(worker.sessionFile)).toBe(origFile);

    const rows = indexer.listSessions([], new Set()).filter((s) => s.id === id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.messageCount).toBe(1);

    // Stop and restart resume still binds to the exact same file
    pool.stopWorkerGracefully(id);
    const worker2 = pool.ensureWorker(id, wsDir);
    expect(path.resolve(worker2.sessionFile)).toBe(origFile);
    expect(indexer.listSessions([], new Set()).filter((s) => s.id === id)).toHaveLength(1);
  });

  it('resumes a normal <id>.jsonl file and keeps single row across restart', () => {
    const root = makeTempDir('pigo-r01-plain-');
    const wsDir = makeTempDir('pigo-r01-ws-');
    cleanups.removeDirectories(root, wsDir);

    const id = randomUUID();
    const origFile = path.resolve(root, 'plain', `${id}.jsonl`);
    writePiSessionFile(origFile, id, wsDir, 'plain session msg');

    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({ indexer, forceMock: true, onEvent() {} });
    cleanups.push(() => pool.stopAll());

    const worker = pool.ensureWorker(id, wsDir);
    expect(path.resolve(worker.sessionFile)).toBe(origFile);
    expect(indexer.readSessionEntries(id).filter((e) => e.type === 'message')).toHaveLength(1);
  });

  it('detects duplicate ID conflicts and blocks ambiguous reads/writes without modifying either file', () => {
    const root = makeTempDir('pigo-r01-conflict-');
    const wsDir = makeTempDir('pigo-r01-ws-');
    cleanups.removeDirectories(root, wsDir);

    const id = randomUUID();
    const fileA = path.resolve(root, 'dir-a', `2026-01-01_${id}.jsonl`);
    const fileB = path.resolve(root, 'dir-b', `${id}.jsonl`);
    writePiSessionFile(fileA, id, wsDir, 'original content A');
    writePiSessionFile(fileB, id, wsDir, 'duplicate content B');
    const rawA = fs.readFileSync(fileA, 'utf8');
    const rawB = fs.readFileSync(fileB, 'utf8');

    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({ indexer, forceMock: true, onEvent() {} });
    cleanups.push(() => pool.stopAll());

    expect(() => pool.ensureWorker(id, wsDir)).toThrow(/conflict|重复/i);
    expect(() => indexer.appendSessionName(id, 'new title', wsDir)).toThrow(/conflict|重复/i);
    expect(() => indexer.deleteSessionFile(id)).toThrow(/conflict|重复/i);
    expect(() => indexer.readSessionEntries(id)).toThrow(/conflict|重复/i);

    // Neither file was modified or deleted
    expect(fs.existsSync(fileA)).toBe(true);
    expect(fs.existsSync(fileB)).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toBe(rawA);
    expect(fs.readFileSync(fileB, 'utf8')).toBe(rawB);
  });

  it('separates resume from create: resuming an unknown session ID throws without creating a file', () => {
    const root = makeTempDir('pigo-r01-missing-');
    const wsDir = makeTempDir('pigo-r01-ws-');
    cleanups.removeDirectories(root, wsDir);

    const id = randomUUID();
    const indexer = new ReadOnlySessionIndexer(root);
    const pool = new SessionPool({ indexer, forceMock: true, onEvent() {} });
    cleanups.push(() => pool.stopAll());

    expect(() => pool.ensureWorker(id, wsDir)).toThrow(/not found|不存在/i);
    expect(indexer.listSessions([], new Set())).toHaveLength(0);
  });

  const realPi = findRealPiBinary();
  it.skipIf(!realPi)(
    'real Pi offline get_state keeps original timestamped file path and messageCount',
    async () => {
      const agentDir = makeTempDir('pigo-r01-real-agent-');
      const sessionsDir = path.join(agentDir, 'sessions');
      const wsDir = makeTempDir('pigo-r01-real-ws-');
      cleanups.removeDirectories(agentDir, wsDir);

      const id = randomUUID();
      const origFile = path.resolve(sessionsDir, 'existing', `2026-01-01_${id}.jsonl`);
      writePiSessionFile(origFile, id, wsDir, 'offline history check');

      const indexer = new ReadOnlySessionIndexer(sessionsDir);
      const pool = new SessionPool({
        indexer,
        piCommand: realPi!,
        agentDir,
        forceMock: false,
        onEvent() {}
      });
      cleanups.push(() => pool.stopAll());

      const state = (await pool.sendRpc(id, wsDir, { type: 'get_state' })) as {
        sessionId?: string;
        sessionFile?: string;
        messageCount?: number;
      };
      expect(state.sessionId).toBe(id);
      expect(path.resolve(state.sessionFile || '')).toBe(origFile);
      expect(state.messageCount).toBe(1);
      expect(indexer.listSessions([], new Set()).filter((s) => s.id === id)).toHaveLength(1);
    },
    20_000
  );
});
