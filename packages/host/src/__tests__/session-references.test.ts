import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachmentPrompt, REFERENCE_CHARACTERS, REFERENCE_TURNS, sessionMention, sessionReferences } from '@pi-go/protocol';
import { compactMessagePayload, ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { originalPrompt, readReferenceContext } from '../session-references.js';

describe('read-only session references', () => {
  let dir: string;
  let indexer: ReadOnlySessionIndexer;
  const signal = new AbortController().signal;
  const message = (role: string, content: unknown) => ({ type: 'message', message: { role, content } });
  const write = (id: string, lines: unknown[], name = id, isSubagent = false) => {
    const file = path.join(dir, name + '.jsonl');
    const header = { type: 'session', id, cwd: dir, version: 3, isSubagent };
    fs.writeFileSync(file, [header, ...lines].map(l => JSON.stringify(l)).join('\n') + '\n');
    return file;
  };
  const read = (text: string) => readReferenceContext(indexer, text, 'target', signal);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-ref-'));
    indexer = new ReadOnlySessionIndexer(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('quotes only visible text and does not recursively expose attachments or other references', async () => {
    write('private', [message('user', 'nested-secret')]);
    const input = '普通问题 @会话(private)';
    const stored = attachmentPrompt(input, [{ name: 'private.png', path: '/secret/private.png', size: 20 }]) + await read(input);
    const file = write('source', [
      message('user', [{ type: 'text', text: stored }, { type: 'image', data: 'private-image' }]),
      message('assistant', [{ type: 'thinking', thinking: 'private-thinking' }, { type: 'text', text: '答案' },
        { type: 'toolCall', name: 'bash', arguments: { command: 'private-command' } }]),
      message('toolResult', 'private-result'), { type: 'compaction', summary: 'private-summary' },
      message('assistant', '下一步')
    ]);
    const before = fs.readFileSync(file);
    const context = await read('请参考 @会话(source) 和 @会话(source)');
    expect(context).toContain(input);
    expect(context).toContain('答案');
    expect(context).toContain('下一步');
    expect(context).not.toMatch(/private-|nested-secret|private\.png|secret\//);
    expect(context.split('普通问题')).toHaveLength(2);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('selects the latest turns by default and seeks older slices by one-based turn', async () => {
    const n = REFERENCE_TURNS + 12;
    write('source', Array.from({ length: n }, (_, i) => [message('user', 'turn-' + (i + 1) + '!'), message('assistant', 'OK')]).flat());
    const recent = await read('@会话(source)');
    expect(recent).toContain('turn-13!');
    expect(recent).toContain('turn-' + n + '!');
    expect(recent).not.toContain('turn-12!');
    const slice = await read(sessionMention({ sessionId: 'source', firstTurn: 2 }));
    expect(slice).toContain('turn-2!');
    expect(slice).not.toContain('turn-1!');
    expect(slice).not.toContain('turn-' + (REFERENCE_TURNS + 2) + '!');
    await expect(read('@会话(source#999)')).rejects.toThrow(/起始轮次/);
  });

  it('shares a finite input budget across references and explicitly flags truncation', async () => {
    write('a', [message('user', '甲'.repeat(100_000))]);
    write('b', [message('user', '乙'.repeat(100_000))]);
    const context = await read('@会话(a) @会话(b)');
    expect(context.split('甲').length - 1).toBe(REFERENCE_CHARACTERS / 2);
    expect(context.split('乙').length - 1).toBe(REFERENCE_CHARACTERS / 2);
    expect(context).toContain('"truncated":true');
  });

  it('rejects self-reference, unavailable sessions, empty sources, subagents, conflicting IDs and path input', async () => {
    write('sub', [message('user', 'other')], 'sub', true);
    write('duplicate', [message('user', 'one')], 'one');
    write('duplicate', [message('user', 'two')], 'two');
    write('empty', []);
    expect(sessionReferences('sess-123abc user log')).toEqual([]);
    for (const raw of ['@会话(target)', '@会话(sub)', '@会话(missing)', '@会话(empty)', '@会话(duplicate)',
      '@会话(../secret)', '@会话(a#0)', '@会话(a) @会话(b) @会话(c) @会话(d)']) {
      await expect(read(raw)).rejects.toThrow();
    }
  });

  it('keeps user text stable for echo, history, title and rewind, including previous quotes in the original ID marker', async () => {
    write('source', [message('user', 'excerpt-only')]);
    const input = '请参考 @会话(source)';
    const expanded = input + await read(input);
    const content = [{ type: 'text', text: expanded }];
    write('target', [{ ...message('user', content), id: 'u1' }]);
    expect(originalPrompt(input)).toBe(input);
    expect(compactMessagePayload({ role: 'user', content: expanded }).content).toBe(input);
    expect(compactMessagePayload({ role: 'assistant', content: expanded }).content).toBe(expanded);
    expect(indexer.listSessions([], new Set()).find(s => s.id === 'target')?.title).toBe(input);
    expect(JSON.stringify(indexer.readSessionPage('target', { compactToolResults: true }))).not.toContain('excerpt-only');
    expect(indexer.findUserMessageEntry('target', { entryId: 'u1', expectedText: input })?.text).toBe(input);
    expect(indexer.rewindSessionFile('target', { entryId: 'u1', expectedText: input }).text).toBe(input);
  });
});
