import { describe, expect, it } from 'vitest';
import { tokenizeInline } from '../lib/markdown';
import {
  computeToolEditStats,
  deriveChangedFilesFromSteps,
  extractJsonStringField,
  langFromPath,
  parseStepDetail,
  summarizeChangedFiles
} from '../lib/toolSteps';
import type { ChatStep } from '../store/useAppStore';

describe('computeToolEditStats', () => {
  it('counts written lines for write tools', () => {
    expect(computeToolEditStats('write', { path: 'a.py', content: 'x\ny\nz\n' })).toEqual({ path: 'a.py', add: 3, del: 0 });
  });

  it('diffs old/new text for edit tools, ignoring shared context', () => {
    const stats = computeToolEditStats('edit', {
      path: 'calc.py',
      oldText: 'def f():\n    return a - b\n',
      newText: 'def f():\n    return a + b\n'
    });
    expect(stats).toEqual({ path: 'calc.py', add: 1, del: 1 });
  });

  it('sums multi-edit arrays', () => {
    const stats = computeToolEditStats('edit', {
      path: 'x.ts',
      edits: [
        { oldText: 'a', newText: 'a\nb' },
        { oldText: 'c\nd', newText: '' }
      ]
    });
    expect(stats).toEqual({ path: 'x.ts', add: 1, del: 2 });
  });

  it('ignores non-mutating tools', () => {
    expect(computeToolEditStats('read', { path: 'a.py' })).toBeNull();
    expect(computeToolEditStats('bash', { command: 'ls' })).toBeNull();
  });
});

describe('deriveChangedFilesFromSteps', () => {
  it('aggregates successful edit steps per file in first-touch order', () => {
    const steps: ChatStep[] = [
      { kind: 'read', text: 'read · a.py', filePath: 'a.py' },
      { kind: 'edit', text: 'edit', filePath: 'src/b.ts', diff: '+2 -1' },
      { kind: 'edit', text: 'write', filePath: 'a.py', diff: '+5 -0' },
      { kind: 'edit', text: 'edit', filePath: 'src/b.ts', diff: '+1 -0' },
      { kind: 'edit', text: 'edit', filePath: 'pending.ts', diff: '+1 -0', running: true },
      { kind: 'edit', text: 'edit', filePath: 'c.md', diff: '+9 -9', isError: true }
    ];
    expect(deriveChangedFilesFromSteps(steps)).toEqual([
      { name: 'b.ts', dir: 'src', path: 'src/b.ts', add: '+3', del: '-1' },
      { name: 'a.py', dir: '', path: 'a.py', add: '+5', del: '-0' }
    ]);
  });

  it('counts all unique paths and merges later edits to the bounded overview preview', () => {
    const changedFiles = deriveChangedFilesFromSteps(Array.from({ length: 1_000 }, (_, i) => ({
      kind: 'edit', text: 'write', filePath: `C:\\目录\\${i}.ts`, diff: '+5 -2'
    })));
    const summary = summarizeChangedFiles([{ changedFiles }, { changedFiles: [changedFiles[0]!, changedFiles[999]!] }]);
    expect(summary.changedFileCount).toBe(1_000);
    expect(summary.changedFiles).toHaveLength(40);
    expect(summary.changedFiles[0]).toEqual({
      name: '0.ts', dir: 'C:/目录', path: 'C:\\目录\\0.ts', add: '+10', del: '-4'
    });
    expect(summary.changedFiles.at(-1)?.name).toBe('39.ts');
  });
});

describe('parseStepDetail', () => {
  it('splits args JSON and output', () => {
    const detail = `${JSON.stringify({ command: 'ls -la' }, null, 2)}\n\n--- 输出 ---\nfile.txt`;
    const parsed = parseStepDetail(detail);
    expect(parsed.args).toEqual({ command: 'ls -la' });
    expect(parsed.output).toBe('file.txt');
  });

  it('treats plain detail as output', () => {
    expect(parseStepDetail('just output')).toEqual({ args: null, argsText: '', output: 'just output' });
  });

  it('extracts fields from truncated JSON', () => {
    const truncated = '{\n  "path": "a.py",\n  "content": "line1\\nline2\\nli';
    expect(extractJsonStringField(truncated, 'path')).toBe('a.py');
    expect(extractJsonStringField(truncated, 'content')).toBe('line1\nline2\nli');
  });

  it('maps file extensions to languages', () => {
    expect(langFromPath('src/x.tsx')).toBe('tsx');
    expect(langFromPath('calc.py')).toBe('python');
    expect(langFromPath('Makefile')).toBe('text');
  });
});

describe('tokenizeInline', () => {
  it('parses code, bold, italic and strike', () => {
    expect(tokenizeInline('run `ls` **now** *please* ~~not~~')).toEqual([
      { kind: 'text', text: 'run ' },
      { kind: 'code', text: 'ls' },
      { kind: 'text', text: ' ' },
      { kind: 'strong', children: [{ kind: 'text', text: 'now' }] },
      { kind: 'text', text: ' ' },
      { kind: 'em', children: [{ kind: 'text', text: 'please' }] },
      { kind: 'text', text: ' ' },
      { kind: 'del', children: [{ kind: 'text', text: 'not' }] }
    ]);
  });

  it('parses markdown links and bare URLs, trimming trailing punctuation', () => {
    expect(tokenizeInline('see [docs](https://x.dev/a) or https://y.dev/b.')).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'link', href: 'https://x.dev/a', children: [{ kind: 'text', text: 'docs' }] },
      { kind: 'text', text: ' or ' },
      { kind: 'link', href: 'https://y.dev/b', children: [{ kind: 'text', text: 'https://y.dev/b' }] },
      { kind: 'text', text: '.' }
    ]);
  });

  it('does not treat unsafe schemes or snake_case / spaced asterisks as markup', () => {
    expect(tokenizeInline('[x](javascript:alert(1))')).toEqual([{ kind: 'text', text: '[x](javascript:alert(1))' }]);
    expect(tokenizeInline('a * b * c and foo_bar_baz')).toEqual([{ kind: 'text', text: 'a * b * c and foo_bar_baz' }]);
  });

  it('keeps code spans literal', () => {
    expect(tokenizeInline('`**x**`')).toEqual([{ kind: 'code', text: '**x**' }]);
  });
});
