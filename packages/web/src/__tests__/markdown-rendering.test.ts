import { describe, expect, it } from 'vitest';
import {
  parseMarkdownBlocks, parseMarkdownBlocksIncremental, parseMarkdownBlocksWithOffsets, tokenizeCode, tokenizeInline,
  type IncrementalMarkdownState
} from '../lib/markdown';

describe('large and streaming Markdown', () => {
  it('keeps source intact when highlighting would create thousands of elements', () => {
    const source = 'const list = [' + '1,'.repeat(9000) + '];';
    expect(tokenizeCode(source, 'ts')).toEqual([{ kind: 'plain', text: source }]);
    const dense = '**a** '.repeat(3000);
    expect(tokenizeInline(dense)).toEqual([{ kind: 'text', text: dense }]);
  });
  it('handles long incomplete labels and separates only unmatched closing punctuation from URLs', () => {
    const prefix = '['.repeat(10000);
    const url = 'https://example.test/wiki/Call_(syntax)';
    const tail = ')'.repeat(10000) + '.';
    expect(tokenizeInline(prefix + ' ' + url + tail)).toEqual([
      { kind: 'text', text: prefix + ' ' },
      { kind: 'link', href: url, children: [{ kind: 'text', text: url }] },
      { kind: 'text', text: tail }
    ]);
  });
  it('retains nested code examples, unusual language labels and same-line backticks', () => {
    const sample = ['Example', '````md title="guide.md"', '```c#', 'int x = 1;', '```', '````',
      '~~~ c#', 'return 1;', '~~~~', '```inline```', 'after'];
    expect(parseMarkdownBlocks(sample.join('\n'))).toEqual([
      { type: 'p', lines: ['Example'] },
      { type: 'code', lang: 'md', content: '```c#\nint x = 1;\n```', unclosed: false },
      { type: 'code', lang: 'c#', content: 'return 1;', unclosed: false },
      { type: 'p', lines: ['```inline```', 'after'] }
    ]);
  });
  it('matches a full parse at each streamed prefix, including a partially closed long fence', () => {
    const message = ['# Head', '', 'Intro', '````text', '```', 'nested', '```', '````', 'after'].join('\r\n');
    let state: IncrementalMarkdownState | null = null;
    for (let end = 1; end <= message.length; end++) {
      const prefix = message.slice(0, end);
      state = parseMarkdownBlocksIncremental(state, prefix);
      expect(state.items.map(item => item.block)).toEqual(parseMarkdownBlocks(prefix));
    }
  });

  it.each(['\n', '\r\n'])('reuses only sealed table rows as cells and adjacent blocks arrive (%j)', eol => {
    const table = ['# 清单', '| 编号 | 项目 |', '| :-- | --: |',
      ...Array.from({ length: 32 }, (_, i) => '  | ' + i + ' | 示例 |  '), ''].join(eol);
    const before = parseMarkdownBlocksIncremental(null, table);
    const first = before.items.at(-1)!.block;
    if (first.type !== 'table') throw new Error('expected table');
    const tail = ['| A | more |  ', '| B | just text', '- 下一行', '- 另一项', '', '| 1 |', '|---|', '|2|'].join(eol);
    let state = before;
    for (let end = 1; end <= tail.length; end++) {
      const prefix = table + tail.slice(0, end);
      state = parseMarkdownBlocksIncremental(state, prefix);
      expect(state.items).toEqual(parseMarkdownBlocksWithOffsets(prefix));
      const current = state.items[1]!.block;
      if (current.type !== 'table') throw new Error('lost table');
      expect(current.rows[0]).toBe(first.rows[0]);
    }
    expect(before.items).toEqual(parseMarkdownBlocksWithOffsets(table));
    for (const replaced of [table, table.replace('示例', 'changed') + tail, tail]) {
      state = parseMarkdownBlocksIncremental(state, replaced);
      expect(state.items).toEqual(parseMarkdownBlocksWithOffsets(replaced));
    }
  });

  it('extends a table-only reply even when the last row changes into a paragraph and back', () => {
    let state = parseMarkdownBlocksIncremental(null, '| h |\n|---|\n| fixed |\n| x |');
    const first = state.items[0]!.block;
    if (first.type !== 'table') throw new Error('expected table');
    for (const chunk of [' y', ' |', '\r', '\n| 2 |\n| 3 |\n| 4 |\n', 'next']) {
      state = parseMarkdownBlocksIncremental(state, state.text + chunk);
      expect(state.items).toEqual(parseMarkdownBlocksWithOffsets(state.text));
      const current = state.items[0]!.block;
      if (current.type !== 'table') throw new Error('lost table');
      expect(current.rows[0]).toBe(first.rows[0]);
    }
    expect(first.rows).toEqual([['fixed'], ['x']]);
  });
});
