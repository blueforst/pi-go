import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceFiles, readWorkspaceFile } from '../workspace-inspect.js';
import { makeRepo } from './helpers/git.js';

describe('workspace file previews', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
  function setup() {
    const dir = makeRepo();
    cleanups.push(dir.cleanup);
    return dir;
  }

  it('pages and filters the whole directory, keeping directories first and recovering from deletions', async () => {
    const { cwd, write } = setup();
    write('folder/sub', 'test');
    for (let i = 0; i < 325; i++) write('item-' + String(i).padStart(3, '0'), 'hello');
    const first = await listWorkspaceFiles(cwd, '', { limit: 80 });
    expect(first.entries).toHaveLength(80);
    expect(first.entries[0]).toMatchObject({ name: 'folder', isDir: true });
    expect(first.totalEntries).toBe(326);
    expect(first.entries.some(entry => entry.name === '.git')).toBe(false);
    const last = await listWorkspaceFiles(cwd, '', { limit: 80, offset: 800 });
    expect(last.offset).toBe(320);
    expect(last.entries).toHaveLength(6);
    expect(last.entries.at(-1)).toMatchObject({ name: 'item-324', size: 5 });
    const search = await listWorkspaceFiles(cwd, '', { limit: 80, offset: 320, query: ' ITEM-324 ' });
    expect(search).toMatchObject({ offset: 0, totalEntries: 1, entries: [{ name: 'item-324' }] });
    await expect(listWorkspaceFiles(cwd, 'removed')).rejects.toThrow(/ENOENT/);
  });

  it('handles hidden files, binary bytes and a truncated multibyte UTF-8 character', async () => {
    const { cwd, write } = setup();
    write('..config', '中文');
    expect(await readWorkspaceFile(cwd, '..config')).toMatchObject({ content: '中文', lineCount: 1 });
    write('crlf', '第一行\r\n第二行\r\n');
    expect((await readWorkspaceFile(cwd, 'crlf')).lineCount).toBe(3);
    write('empty', '');
    expect((await readWorkspaceFile(cwd, 'empty')).lineCount).toBe(0);
    write('dense', '\n'.repeat(200_000));
    expect(await readWorkspaceFile(cwd, 'dense')).toMatchObject({ lineCount: 131_073, truncated: true });
    write('binary', 'a'.repeat(5000) + '\0not previewable');
    expect(await readWorkspaceFile(cwd, 'binary')).toMatchObject({ content: '', binary: true, lineCount: 0 });
    const prefix = 'a'.repeat(128 * 1024 - 1);
    write('long', prefix + '文');
    expect(await readWorkspaceFile(cwd, 'long')).toMatchObject({ content: prefix, truncated: true, binary: false });
    await expect(readWorkspaceFile(cwd, '.')).rejects.toThrow(/普通文件/);
  });

  it('does not expose a linked directory outside the workspace, while allowing internal links', async () => {
    const { root, cwd, write } = setup();
    const outside = path.join(root, 'other');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'file'), 'outside');
    write('folder/file', 'inside');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(outside, path.join(cwd, 'external'), kind);
    fs.symlinkSync(path.join(cwd, 'folder'), path.join(cwd, 'internal'), kind);
    const { entries } = await listWorkspaceFiles(cwd);
    expect(entries.find(e => e.name === 'external')).toEqual({
      name: 'external', relativePath: 'external', isDir: false, unavailable: true
    });
    expect(entries.find(e => e.name === 'internal')?.isDir).toBe(true);
    await expect(readWorkspaceFile(cwd, 'external/file')).rejects.toThrow(/escapes workspace/);
    await expect(listWorkspaceFiles(cwd, 'external')).rejects.toThrow(/escapes workspace/);
    expect((await readWorkspaceFile(cwd, 'internal/file')).content).toBe('inside');
    expect((await listWorkspaceFiles(cwd, 'internal')).entries[0]?.relativePath).toBe('internal/file');
  });

  it.runIf(process.platform !== 'win32')('skips FIFOs before opening them', async () => {
    const { cwd } = setup();
    execFileSync('mkfifo', [path.join(cwd, 'pipe')]);
    expect((await listWorkspaceFiles(cwd)).entries).toHaveLength(0);
    await expect(readWorkspaceFile(cwd, 'pipe')).rejects.toThrow(/普通文件/);
  });
});
