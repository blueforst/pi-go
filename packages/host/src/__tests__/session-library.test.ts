import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';

describe('Host session library and incremental titles', () => {
  let dir: string;
  let indexer: ReadOnlySessionIndexer;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-library-'));
    indexer = new ReadOnlySessionIndexer(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const header = (id: string) => JSON.stringify({ type: 'session', version: 3, id, cwd: dir });
  const prompt = (text: string) => JSON.stringify({ type: 'message', message: { role: 'user', content: text } });

  it('shares one disk pass and applies current workspace and worker state independently', async () => {
    for (let i = 0; i < 130; i++) {
      fs.writeFileSync(path.join(dir, i + '.jsonl'), [header('s' + i), prompt('hello'), ''].join('\n'));
    }
    fs.writeFileSync(path.join(dir, 'hidden.jsonl'), '{"type":"session","id":"hidden","isSubagent":true}\n');
    const readdir = vi.spyOn(fs, 'readdirSync');
    const [a, b] = await Promise.all([indexer.prepareSessionList(), indexer.prepareSessionList()]);
    expect(readdir).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    for (const item of a) {
      expect(item).not.toHaveProperty('turnStarts');
      expect(item).not.toHaveProperty('boundary');
      expect(item).not.toHaveProperty('latestStatus');
    }
    const ws = [{ id: 'w', name: 'updated workspace', path: dir, createdAt: '2026' }];
    const one = indexer.sessionSummaries(a, ws, new Set(['s1']));
    const two = indexer.sessionSummaries(b, [], new Set());
    expect(one).toHaveLength(130);
    expect(one.find(s => s.id === 's1')).toMatchObject({ workspaceId: 'w', running: true });
    expect(two.find(s => s.id === 's1')).toMatchObject({ workspaceId: 'unassigned', running: false });
    expect(readdir).toHaveBeenCalledTimes(1);

    fs.unlinkSync(path.join(dir, '0.jsonl'));
    fs.appendFileSync(path.join(dir, '1.jsonl'), prompt('new message') + '\n');
    const open = vi.spyOn(fs, 'openSync');
    const current = indexer.sessionSummaries(await indexer.prepareSessionList(), ws, new Set());
    expect(current).toHaveLength(129);
    expect(current.find(s => s.id === 's1')).toMatchObject({ preview: 'new message', messageCount: 2 });
    expect(new Set(open.mock.calls.map(call => call[0]))).toEqual(new Set([path.join(dir, '1.jsonl')]));
    expect(readdir).toHaveBeenCalledTimes(2);
  });

  it('checks writes to previously visited files before returning the shared list', async () => {
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, header('s') + '\n');
    const scanned = indexer.prepareSessionList();
    fs.appendFileSync(file, prompt('written by Pi') + '\n');
    indexer.noteSessionWrite(file);
    expect(await scanned).toMatchObject([{ id: 's', preview: 'written by Pi' }]);
    const pending = indexer.prepareSessionList();
    expect(indexer.deleteSessionFileDetailed('s').status).toBe('deleted');
    expect(await pending).toEqual([]);
  });

  it('does not reopen unchanged JSONL files when the library exceeds the 2048 detailed indexes', () => {
    for (let i = 0; i < 2100; i++) {
      fs.writeFileSync(path.join(dir, 'dated-' + i + '.jsonl'), [header('s' + i), prompt('question ' + i), ''].join('\n'));
    }
    const original = indexer.listSessions([], new Set());
    expect(original).toHaveLength(2100);
    const open = vi.spyOn(fs, 'openSync');
    const ws = [{ id: 'new-ws', path: dir, name: 'project', createdAt: '2026' }];
    const warm = indexer.listSessions(ws, new Set(['s3']));
    expect(warm.find(s => s.id === 's3')).toMatchObject({ title: 'question 3', running: true, workspaceId: 'new-ws' });
    expect(indexer.resolveSessionFile('s3').status).toBe('found');
    expect(indexer.resolveSessionFile('unknown').status).toBe('not_found');
    expect(open).not.toHaveBeenCalled();

    const changed = path.join(dir, 'dated-3.jsonl');
    fs.appendFileSync(changed, prompt('another') + '\n');
    open.mockClear();
    const refreshed = indexer.listSessions([], new Set()).find(s => s.id === 's3');
    expect(refreshed).toMatchObject({ preview: 'another', messageCount: 2, running: false, workspaceId: 'unassigned' });
    expect(new Set(open.mock.calls.map(call => call[0]))).toEqual(new Set([changed]));

    const copy = path.join(dir, 'duplicate.jsonl');
    fs.copyFileSync(changed, copy);
    expect(indexer.resolveSessionFile('s3').status).toBe('conflict');
    fs.unlinkSync(changed);
    fs.writeFileSync(copy, header('renamed') + '\n');
    expect(indexer.resolveSessionFile('s3').status).toBe('not_found');
    expect(indexer.resolveSessionFile('renamed').status).toBe('found');
    expect(indexer.listSessions([], new Set()).find(s => s.id === 'renamed')?.messageCount).toBe(0);
  });

  it('keeps both offsets and usage hot after a title change, including a large tool result', () => {
    const file = path.join(dir, 's.jsonl');
    const tool = JSON.stringify({ type: 'message', message: { role: 'toolResult', content: 'x'.repeat(1024 * 1024) } });
    fs.writeFileSync(file, [header('s'), prompt('start'), tool, prompt('next'), ''].join('\n'));
    indexer.listSessions([], new Set());
    indexer.buildSessionTree('s');
    const reads = vi.spyOn(fs, 'readSync');
    expect(indexer.appendSessionName('s', 'updated title')).toBe(true);
    expect(indexer.listSessions([], new Set())[0]?.title).toBe('updated title');
    expect(indexer.buildSessionTree('s').usage.turnCount).toBe(2);
    expect(indexer.readSessionPage('s', { tailTurns: 1 }).entries[0]?.message?.content).toBe('next');
    expect(reads.mock.results.reduce((sum, r) => sum + Number(r.value), 0)).toBeLessThan(64 * 1024);
  });

  it('separates the new title from an unterminated last message', () => {
    fs.writeFileSync(path.join(dir, 's.jsonl'), [header('s'), prompt('最后一条')].join('\n'));
    indexer.listSessions([], new Set());
    indexer.appendSessionName('s', '重命名');
    expect(indexer.listSessions([], new Set())[0]).toMatchObject({ title: '重命名', messageCount: 1, preview: '最后一条' });
    expect(indexer.readSessionEntries('s').map(e => e.type)).toEqual(['session', 'message', 'session_info']);
  });
});
