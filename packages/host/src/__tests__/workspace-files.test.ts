import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceFiles, readWorkspaceFile, WorkspaceDirectoryCache } from '../workspace-inspect.js';
import { listHostDirectory } from '../workspace/directory-picker.js';
import { makeRepo } from './helpers/git.js';

describe('workspace file previews', () => {
  const cleanups: Array<() => void> = [];
  const cache = new WorkspaceDirectoryCache();
  afterEach(() => {
    cache.clear();
    vi.restoreAllMocks();
    while (cleanups.length) cleanups.pop()!();
  });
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

  it('reuses directory blocks across page sizes and searches, and only reads metadata for the visible rows', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < 373; i++) write('文档🐱-' + String(i).padStart(3, '0'), 'test');
    const reads = vi.spyOn(fs.promises, 'readdir');
    const stats = vi.spyOn(fs.promises, 'lstat');
    const first = await listWorkspaceFiles(cwd, '', { limit: 120 }, cache);
    const { snapshotId } = first;
    expect(snapshotId).toBeTruthy();
    expect(first.totalEntries).toBe(373);
    expect(stats).toHaveBeenCalledTimes(121);
    const middle = await listWorkspaceFiles(cwd, '', { limit: 91, offset: 96, snapshotId }, cache);
    expect(middle.offset).toBe(91);
    expect(middle.entries[0]?.name).toBe('文档🐱-091');
    expect(middle.entries.at(-1)?.name).toBe('文档🐱-181');
    const last = await listWorkspaceFiles(cwd, '', { limit: 200, offset: 500, snapshotId }, cache);
    expect(last.entries).toHaveLength(173);
    expect(last.entries.at(-1)?.name).toBe('文档🐱-372');
    const search = await listWorkspaceFiles(cwd, '', { limit: 9, query: '🐱-1', offset: 91, snapshotId }, cache);
    expect(search).toMatchObject({ snapshotId, totalEntries: 100, offset: 90 });
    expect(search.entries.at(-1)?.name).toBe('文档🐱-198');
    expect(reads).toHaveBeenCalledTimes(1);
    const fresh = await listWorkspaceFiles(cwd, '', { limit: 120 }, cache);
    expect(fresh.snapshotId).not.toBe(snapshotId);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it('invalidates changed directories, isolates foreign tokens and reads updated file sizes', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < 121; i++) write('item-' + i, 'a');
    write('nested/b', 'b');
    const options = { limit: 20 };
    const { snapshotId } = await listWorkspaceFiles(cwd, '', options, cache);
    expect(snapshotId).toBeTruthy();
    const nested = await listWorkspaceFiles(cwd, 'nested', { ...options, snapshotId }, cache);
    expect(nested.entries).toMatchObject([{ relativePath: 'nested/b' }]);
    write('item-0', 'changed');
    const edited = await listWorkspaceFiles(cwd, '', { ...options, snapshotId, query: 'item-0' }, cache);
    expect(edited.entries).toMatchObject([{ name: 'item-0', size: 7 }]);
    fs.unlinkSync(path.join(cwd, 'item-0'));
    write('new.txt', 'new');
    // Also exercise filesystems with coarse directory timestamps.
    fs.utimesSync(cwd, 1710000000, 1710000000);
    const changed = await listWorkspaceFiles(cwd, '', { ...options, snapshotId, query: 'new' }, cache);
    expect(changed.snapshotId).not.toBe(snapshotId);
    expect(changed.entries).toMatchObject([{ name: 'new.txt', size: 3 }]);
    cache.clear();
    const next = await listWorkspaceFiles(cwd, '', { ...options, snapshotId: changed.snapshotId }, cache);
    expect(next.snapshotId).not.toBe(changed.snapshotId);
  });

  it('still pages a directory over budget and keeps legacy clients working without snapshots', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < 310; i++) write('text-' + i, '1');
    const tiny = new WorkspaceDirectoryCache(32);
    const page = await listWorkspaceFiles(cwd, '', { limit: 120, offset: 240 }, tiny);
    expect(page.snapshotId).toBeUndefined();
    expect(page.totalEntries).toBe(310);
    expect(page.entries).toHaveLength(70);
    const legacy = await listWorkspaceFiles(cwd, '', {}, cache);
    expect(legacy.snapshotId).toBeUndefined();
    expect(legacy.entries).toHaveLength(310);
    expect(legacy.entries[240]?.name).toBe(page.entries[0]?.name);
    expect(legacy.entries[240]?.size).toBeUndefined();
  });

  it('limits the picker to visible directories and never mixes it with the workspace file view', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < 145; i++) write('Folder ' + String(i).padStart(3, '0') + '/file', '');
    write('.hidden/private', '');
    write('Folder filename', '');
    const page = { limit: 60 };
    const all = await listWorkspaceFiles(cwd, '', page, cache);
    expect(all.totalEntries).toBe(147);
    const reads = vi.spyOn(fs.promises, 'readdir');
    const picker = await listHostDirectory(cwd, { ...page, snapshotId: all.snapshotId }, cache);
    expect(picker.snapshotId).toBeTruthy();
    expect(picker.snapshotId).not.toBe(all.snapshotId);
    expect(picker.totalEntries).toBe(145);
    expect(picker.directories).toHaveLength(60);
    const last = await listHostDirectory(cwd, { ...page, offset: 120, snapshotId: picker.snapshotId }, cache);
    expect(last.directories).toHaveLength(25);
    const find = await listHostDirectory(cwd, { ...page, query: 'foLDer 144', snapshotId: picker.snapshotId }, cache);
    expect(find.directories).toEqual([{ name: 'Folder 144', path: path.join(cwd, 'Folder 144') }]);
    expect(reads).toHaveBeenCalledTimes(1);
    const legacy = await listHostDirectory(cwd);
    expect(legacy.directories).toHaveLength(145);
    expect(legacy.directories.at(-1)).toEqual(last.directories.at(-1));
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
    for (let i = 0; i < 121; i++) write('internal/name-' + i, 'test');
    const { snapshotId } = await listWorkspaceFiles(cwd, 'internal', { limit: 30 }, cache);
    expect(snapshotId).toBeTruthy();
    fs.unlinkSync(path.join(cwd, 'internal'));
    fs.symlinkSync(outside, path.join(cwd, 'internal'), kind);
    await expect(listWorkspaceFiles(cwd, 'internal', { limit: 30, snapshotId }, cache)).rejects.toThrow(/escapes workspace/);
  });

  it.runIf(process.platform !== 'win32')('skips FIFOs before opening them', async () => {
    const { cwd } = setup();
    execFileSync('mkfifo', [path.join(cwd, 'pipe')]);
    expect((await listWorkspaceFiles(cwd)).entries).toHaveLength(0);
    await expect(readWorkspaceFile(cwd, 'pipe')).rejects.toThrow(/普通文件/);
  });
});
