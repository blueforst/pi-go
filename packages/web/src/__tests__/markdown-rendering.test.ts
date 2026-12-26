import { describe, expect, it } from 'vitest';
import {
  parseMarkdownBlocks, parseMarkdownBlocksIncremental, tokenizeCode, tokenizeInline,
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
});
