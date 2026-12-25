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
