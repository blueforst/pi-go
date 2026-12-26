import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_GIT_PAGE_SIZE as PAGE, type WorkspaceGitOptions } from '@pi-go/protocol';
import { GitCommand } from '../workspace/git-command.js';
import { getWorkspaceGitChanges, GitChangeCache } from '../workspace/git-changes.js';
import { pathBatches, type Change } from '../workspace/git-status.js';
import { makeRepo } from './helpers/git.js';

const list = { summaryOnly: true, deferCounts: true };
const doc = (n: number) => '文档 [' + String(n).padStart(3, '0') + '].txt';

describe('demand-loaded Git pages', () => {
  const cache = new GitChangeCache();
  const cleanups: Array<() => void> = [];
  function setup() {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    return repo;
  }
  afterEach(() => {
    cache.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (cleanups.length) cleanups.pop()!();
  });

  it('pages a staged patch without scanning or splicing later edits into the preview', async () => {
    const { cwd, git, write, commit } = setup();
    const file = 'large.txt';
    write(file, 'base\n');
    commit();
    const lines = Array.from({ length: 3200 }, (_, i) => '记录 😃 ' + i).join('\n') + '\n';
    write(file, lines);
    git('add', file);
    write(file, 'working\n');
    const { snapshotId } = await getWorkspaceGitChanges(cwd, list, cache);
    const options = { file, fileStatus: 'M', patchMode: 'staged', snapshotId } as const;
    const run = vi.spyOn(GitCommand.prototype, 'run');
    const status = vi.spyOn(GitCommand.prototype, 'status');
    const first = (await getWorkspaceGitChanges(cwd, { ...options, patchPage: 'first' }, cache)).files[0]!;
    expect(first.diffPage).toMatchObject({ index: 0, firstLine: 1, lastLine: 180 });
    expect(first.diffTruncated).toBeFalsy();
    expect(first.added).toBe(3200);
    const page = first.diffPage!;
    expect(page.pages).toBeGreaterThan(10);
    expect(run).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
    git('add', file);
    const parts = [first.diff];
    for (let index = 1; index < page.pages; index++) {
      const patchPage = { id: page.id, index };
      const item = (await getWorkspaceGitChanges(cwd, { ...options, patchPage }, cache)).files[0]!;
      expect(item.diffPage).toMatchObject({ ...patchPage, firstLine: index * 180 + 1 });
      expect(item.diff.length).toBeLessThanOrEqual(32_000);
      parts.push(item.diff);
    }
    const whole = parts.join('');
    expect(whole.slice(whole.indexOf('-base\n'))).toBe('-base\n+' + lines.trimEnd().replaceAll('\n', '\n+') + '\n');
    expect(whole.trimEnd().split('\n')).toHaveLength(page.totalLines);
    const patchPage = { id: page.id, index: 0 };
    for (const invalid of [
      { file: 'different' }, { fileStatus: 'D' as const }, { patchMode: 'unstaged' as const },
      { patchPage: { ...patchPage, index: -1 } }, { patchPage: { ...patchPage, index: page.pages } },
      { patchPage: { ...patchPage, index: 1.5 } }, { summaryOnly: true }
    ]) {
      await expect(getWorkspaceGitChanges(cwd, { ...options, patchPage, ...invalid }, cache)).rejects.toThrow();
    }
    await expect(getWorkspaceGitChanges(path.dirname(cwd), { ...options, patchPage }, cache)).rejects.toThrow();
    cache.clear();
    await expect(getWorkspaceGitChanges(cwd, { ...options, patchPage }, cache)).rejects.toThrow(/过期/);
    expect(run).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
    const fresh = (await getWorkspaceGitChanges(cwd, { ...options, patchPage: 'first' }, cache)).files[0]!;
    expect(fresh.diffPage).toBeUndefined();
    expect(fresh.diff).toContain('+working');
  });

  it('does not repopulate cleared patch snapshots while reading a file', async () => {
    const { cwd, write } = setup();
    write('removed', 'data\n'.repeat(500));
    const pending = getWorkspaceGitChanges(cwd, { file: 'removed', fileStatus: '?', patchPage: 'first' }, cache);
    cache.clear();
    await expect(pending).rejects.toThrow(/工作区已变化/);
  });

  it('splits long Unicode lines safely and keeps the Git output limit visible', async () => {
    const { cwd, write, commit } = setup();
    const file = 'long.txt';
    write(file, 'old\n');
    commit();
    write(file, '😀'.repeat(70_000) + '\n');
    const options = { file, fileStatus: 'M' } as const;
    const first = (await getWorkspaceGitChanges(cwd, { ...options, patchPage: 'first' }, cache)).files[0]!;
    expect(first.diffTruncated).toBe(true);
    expect(first.diffPage!.pages).toBeGreaterThan(2);
    let received = '';
    for (let index = 0; index < first.diffPage!.pages; index++) {
      const patchPage = { id: first.diffPage!.id, index };
      const item = (await getWorkspaceGitChanges(cwd, { ...options, patchPage }, cache)).files[0]!;
      expect(item.diff).not.toMatch(/[\ud800-\udbff]$|^[\udc00-\udfff]|\ufffd/);
      expect(item.diff.length).toBeLessThanOrEqual(32_000);
      received += item.diff;
    }
    expect(Buffer.byteLength(received)).toBeLessThanOrEqual(160 * 1024);
    expect(received).toContain('😀'.repeat(40_000));
  });

  it('pages new files beyond line 120, keeps old client previews and expires without reopening', async () => {
    const { cwd, write } = setup();
    const options = { file: 'new-file', fileStatus: '?' } as const;
    write(options.file, 'x\n'.repeat(700) + 'tail\n');
    const legacy = (await getWorkspaceGitChanges(cwd, options, cache)).files[0]!;
    expect(legacy.diffTruncated).toBe(true);
    expect(legacy.diff).not.toContain('tail');
    const open = vi.spyOn(fs.promises, 'open');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const first = (await getWorkspaceGitChanges(cwd, { ...options, patchPage: 'first' }, cache)).files[0]!;
    expect(first.diffPage).toMatchObject({ index: 0, pages: 4, totalLines: 704 });
    expect(first.diff).toContain('@@ -0,0 +1,701 @@');
    const patchPage = { id: first.diffPage!.id, index: 3 };
    const item = (await getWorkspaceGitChanges(cwd, { ...options, patchPage }, cache)).files[0]!;
    expect(item.diff).toContain('+tail');
    expect(item.diffTruncated).toBeFalsy();
    vi.advanceTimersByTime(90_001);
    await expect(getWorkspaceGitChanges(cwd, { ...options, patchPage }, cache)).rejects.toThrow(/过期/);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('sees restored files after scanning a removed directory without changing Git config', async () => {
    const { cwd, git, write, commit } = setup();
    git('config', 'core.fscache', 'false');
    for (let i = 0; i <= PAGE; ++i) write('gone/' + doc(i), 'original\n');
    commit();
    fs.rmSync(path.join(cwd, 'gone'), { recursive: true });
    const first = await getWorkspaceGitChanges(cwd, list, cache);
    expect(first.totalFiles).toBe(PAGE + 1);
    expect(first.files.every(f => f.status === 'D')).toBe(true);
    const file = 'gone/' + doc(0);
    write(file, 'restored\n');
    const stale = await getWorkspaceGitChanges(cwd, { snapshotId: first.snapshotId, file, fileStatus: 'D' }, cache);
    expect(stale.files).toEqual([]);
    const fresh = await getWorkspaceGitChanges(cwd, list, cache);
    expect(fresh.files[0]).toMatchObject({ path: file, status: 'M' });
    expect(git('config', '--local', 'core.fscache')).toBe('false');
  });

  it('shares concurrent scans and does no extra Git or untracked file reads when paging', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < PAGE * 2 + 3; ++i) write(doc(i), 'first\n');
    const open = vi.spyOn(fs.promises, 'open');
    const status = vi.spyOn(GitCommand.prototype, 'status');
    const run = vi.spyOn(GitCommand.prototype, 'run');
    const [a, b] = await Promise.all([getWorkspaceGitChanges(cwd, list, cache), getWorkspaceGitChanges(cwd, list, cache)]);
    expect(a.snapshotId).toBeTruthy();
    expect(b.snapshotId).toBe(a.snapshotId);
    expect(a).toMatchObject({ offset: 0, totalFiles: 123, countsDeferred: true });
    const page = { snapshotId: a.snapshotId, offset: PAGE * 2 };
    const end = await getWorkspaceGitChanges(cwd, { ...list, ...page, offset: 999 }, cache);
    expect(end.offset).toBe(PAGE * 2);
    expect(end.files.map(f => f.path)).toEqual([doc(120), doc(121), doc(122)]);
    expect(end.files.every(f => f.diffDeferred && !f.diff)).toBe(true);
    expect(status).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.map(([args]) => args[0])).toEqual(['rev-parse']);
    expect(open).not.toHaveBeenCalled();

    write(doc(120), 'fresh\n');
    const patch = await getWorkspaceGitChanges(cwd, { ...page, file: doc(120) }, cache);
    expect(patch.files).toMatchObject([{ diff: expect.stringContaining('+fresh'), added: 1 }]);
    expect(status.mock.calls.at(-1)?.[0]).toEqual([doc(120)]);
    expect(open).toHaveBeenCalledTimes(1);

    const counts = await getWorkspaceGitChanges(cwd, { summaryOnly: true, ...page }, cache);
    expect(counts.files.map(f => f.added)).toEqual([1, 1, 1]);
    expect(counts.countsDeferred).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(4);
    expect(status.mock.calls.at(-1)?.[0]).toEqual(end.files.map(f => f.path));
  });

  it('shares one in-flight listing across clients on different pages and filters', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < PAGE * 2 + 3; i++) write(doc(i), 'new');
    const status = vi.spyOn(GitCommand.prototype, 'status');
    const load = (options: WorkspaceGitOptions = {}) => getWorkspaceGitChanges(cwd, { ...list, ...options }, cache);
    const [last, first, search, same, empty] = await Promise.all([
      load({ offset: PAGE * 2 }), load(), load({ query: '[12' }), load({ query: ' [12 ' }), load({ query: 'absent' })
    ]);
    expect(last.files.map(f => f.path)).toEqual([doc(120), doc(121), doc(122)]);
    expect(first.files[0]?.path).toBe(doc(0));
    expect(search).toMatchObject({ offset: 0, matchedFiles: 3, totalFiles: 123 });
    expect(search.files).toEqual(last.files);
    expect(same).toEqual(search);
    expect(empty).toMatchObject({ files: [], matchedFiles: 0, totalFiles: 123 });
    expect(status).toHaveBeenCalledTimes(1);
    expect(last.snapshotId).toBeTruthy();
    for (const page of [first, search, empty]) expect(page.snapshotId).toBe(last.snapshotId);

    // A manual refresh after the original scan finishes must still read Git.
    write(doc(123), 'newer');
    const refresh = await getWorkspaceGitChanges(cwd, list, cache);
    expect(refresh.totalFiles).toBe(124);
    expect(refresh.snapshotId).not.toBe(last!.snapshotId);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('never lets a cleared scan replace a newer one or cross workspace boundaries', async () => {
    const a = setup();
    const b = setup();
    a.write('alpha', 'new');
    b.write('beta', 'new');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const status = vi.spyOn(GitCommand.prototype, 'status').mockImplementationOnce(async (_, emit) => {
      emit('? stale');
      await gate;
    });
    const old = getWorkspaceGitChanges(a.cwd, list, cache);
    await vi.waitFor(() => expect(status).toHaveBeenCalledOnce());
    cache.clear();
    const [first, second] = await Promise.all(
      [a, b].map(repo => getWorkspaceGitChanges(repo.cwd, list, cache))
    );
    release();
    const stale = await old;
    expect(stale.snapshotId).toBeUndefined();
    expect(first?.files).toMatchObject([{ path: 'alpha' }]);
    expect(second?.files).toMatchObject([{ path: 'beta' }]);
    const again = await getWorkspaceGitChanges(a.cwd, { ...list, snapshotId: first?.snapshotId }, cache);
    expect(again).toEqual(first);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('filters every page without Git or file reads, including after a filtered refresh', async () => {
    const { cwd, write } = setup();
    const name = (i: number) => doc(i) + (i % 2 ? '.skip' : '.Match');
    for (let i = 0; i < 250; ++i) write(name(i), 'item ' + i);
    const full = await getWorkspaceGitChanges(cwd, list, cache);
    const status = vi.spyOn(GitCommand.prototype, 'status');
    const open = vi.spyOn(fs.promises, 'open');
    const query = '  .MATCH ';
    const search = { ...list, snapshotId: full.snapshotId, query };
    const page = await getWorkspaceGitChanges(cwd, search, cache);
    expect(page).toMatchObject({ matchedFiles: 125, totalFiles: 250, offset: 0 });
    expect(page.files[0]?.path).toBe(name(0));
    const last = await getWorkspaceGitChanges(cwd, { ...search, offset: 999 }, cache);
    expect(last.offset).toBe(120);
    expect(last.files.map(f => f.path)).toEqual([240, 242, 244, 246, 248].map(name));
    const none = await getWorkspaceGitChanges(cwd, { ...search, query: 'no-such-file' }, cache);
    expect(none).toMatchObject({ totalFiles: 250, matchedFiles: 0, offset: 0, files: [] });
    expect(status).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    const patch = await getWorkspaceGitChanges(cwd, { snapshotId: full.snapshotId, query, offset: 120, file: name(242) }, cache);
    expect(patch.files).toMatchObject([{ path: name(242), diff: expect.stringContaining('+item 242') }]);
    expect(status.mock.calls.map(([paths]) => paths)).toEqual([[name(242)]]);
    const fresh = await getWorkspaceGitChanges(cwd, { ...list, query, offset: 120 }, cache);
    expect(fresh.files).toEqual(last.files);
    const cleared = await getWorkspaceGitChanges(cwd, { ...list, snapshotId: fresh.snapshotId }, cache);
    expect(cleared).toMatchObject({ matchedFiles: 250, totalFiles: 250 });
    expect(cleared.files).toEqual(full.files);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('scopes counts and patches to literal names, including both sides of a staged rename', async () => {
    const { cwd, write, commit, git } = setup();
    for (let i = 0; i < PAGE + 2; ++i) write(doc(i), 'line ' + i + '\n');
    write('old', 'keep this\n');
    commit();
    for (let i = 0; i < PAGE + 2; ++i) write(doc(i), 'after\n');
    git('mv', 'old', 'a [renamed]');
    const run = vi.spyOn(GitCommand.prototype, 'run');
    const page = await getWorkspaceGitChanges(cwd, list, cache);
    expect(page.files[0]).toMatchObject({ status: 'R', originalPath: 'old', path: 'a [renamed]' });
    const stats = () => run.mock.calls.map(([args]) => args).filter(args => args.includes('--numstat'));
    expect(stats()).toHaveLength(0);
    const { snapshotId } = page;
    const original = await getWorkspaceGitChanges(cwd, { ...list, snapshotId, query: 'OLD' }, cache);
    expect(original.files).toMatchObject([{ originalPath: 'old', path: 'a [renamed]' }]);
    expect(stats()).toHaveLength(0);
    const counted = await getWorkspaceGitChanges(cwd, { snapshotId, summaryOnly: true }, cache);
    expect(counted.files[1]).toMatchObject({ added: 1, deleted: 1 });
    expect(stats()).toHaveLength(1);
    const args = stats()[0]!;
    expect(args.slice(args.indexOf('--') + 1)).toEqual(['old', ...page.files.map(f => f.path)]);
    const patch = await getWorkspaceGitChanges(cwd, { snapshotId, file: 'a [renamed]' }, cache);
    expect(patch.files[0]?.diff).toContain('rename from old');
    expect(stats()[1]?.slice(-2)).toEqual(['old', 'a [renamed]']);
  });

  it('separates a staged deletion from an untracked replacement at the same path', async () => {
    const { cwd, git, write, commit } = setup();
    const file = 'same [文件]';
    write(file, 'old\n');
    commit();
    git('rm', '--', file);
    write(file, 'replacement\n');
    const page = await getWorkspaceGitChanges(cwd, list, cache);
    expect(page.files.map(f => f.status)).toEqual(['D', '?']);
    const open = vi.spyOn(fs.promises, 'open');
    const run = vi.spyOn(GitCommand.prototype, 'run');
    const request = { file, snapshotId: page.snapshotId };
    const old = await getWorkspaceGitChanges(cwd, { ...request, fileStatus: 'D' }, cache);
    expect(old.files).toMatchObject([{ status: 'D', diff: expect.stringContaining('-old') }]);
    expect(open).not.toHaveBeenCalled();
    run.mockClear();
    const added = await getWorkspaceGitChanges(cwd, { ...request, fileStatus: '?' }, cache);
    expect(added.files).toMatchObject([{ status: '?', diff: expect.stringContaining('+replacement') }]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    fs.unlinkSync(path.join(cwd, file));
    expect((await getWorkspaceGitChanges(cwd, { ...request, fileStatus: '?' }, cache)).files).toEqual([]);
    expect((await getWorkspaceGitChanges(cwd, { ...request, fileStatus: 'D' }, cache)).files).toHaveLength(1);
  });

  it('keeps cancelling index and worktree edits separate without loading extra patches', async () => {
    const { cwd, git, write, commit } = setup();
    const file = 'a [1] 目录/报告.md';
    write(file, 'before\n');
    write('other.md', 'plain\n');
    commit();
    write(file, 'staged\n');
    write('other.md', 'ready\n');
    git('add', '.');
    write(file, 'before\n');
    const run = vi.spyOn(GitCommand.prototype, 'run');
    const patches = () => run.mock.calls.filter(([args]) => args.includes('--patch'));
    const page = await getWorkspaceGitChanges(cwd, list, cache);
    expect(page.files).toMatchObject([{ path: file, staging: 'mixed' }, { path: 'other.md', staging: 'staged' }]);
    const { snapshotId } = page;
    const filtered = await getWorkspaceGitChanges(cwd, { ...list, snapshotId, query: '报告' }, cache);
    expect(filtered.files).toMatchObject([{ path: file, staging: 'mixed' }]);
    expect(patches()).toHaveLength(0);
    const read = (patchMode?: 'staged' | 'unstaged') =>
      getWorkspaceGitChanges(cwd, { file, snapshotId, patchMode }, cache);
    expect((await read()).files[0]).toMatchObject({ added: 0, deleted: 0, diff: '', staging: 'mixed' });
    expect(patches()).toHaveLength(1);
    expect((await read('staged')).files[0]).toMatchObject({
      added: 1, deleted: 1, diff: expect.stringContaining('-before\n+staged')
    });
    expect(patches()).toHaveLength(2);
    expect((await read('unstaged')).files[0]).toMatchObject({
      added: 1, deleted: 1, diff: expect.stringContaining('-staged\n+before')
    });
    expect(patches()).toHaveLength(3);
    git('restore', '--', file);
    expect((await read('unstaged')).files).toEqual([]);
    expect(patches()).toHaveLength(3);
  });

  it('splits a staged rename and subsequent edits at the destination', async () => {
    const { cwd, git, write, commit } = setup();
    const file = 'new [name]';
    write('old', 'keep\n');
    commit();
    git('mv', 'old', file);
    write(file, 'edited\n');
    const { files, snapshotId } = await getWorkspaceGitChanges(cwd, list, cache);
    expect(files).toMatchObject([{ status: 'R', originalPath: 'old', path: file, staging: 'mixed' }]);
    const staged = await getWorkspaceGitChanges(cwd, { file, snapshotId, patchMode: 'staged' }, cache);
    expect(staged.files[0]?.diff).toContain('rename from old');
    const unstaged = await getWorkspaceGitChanges(cwd, { file, snapshotId, patchMode: 'unstaged' }, cache);
    expect(unstaged.files[0]).toMatchObject({ added: 1, deleted: 1, diff: expect.stringContaining('-keep\n+edited') });
    expect(unstaged.files[0]?.diff).not.toContain('rename from');
  });

  it('can inspect both sides before the first commit and rejects invalid patch ranges', async () => {
    const { cwd, git, write } = setup();
    const file = 'first.txt';
    write(file, 'index\n');
    git('add', file);
    write(file, 'after\n');
    const staged = await getWorkspaceGitChanges(cwd, { file, patchMode: 'staged' });
    expect(staged.files[0]).toMatchObject({ staging: 'mixed', added: 1, deleted: 0, diff: expect.stringContaining('+index') });
    const unstaged = await getWorkspaceGitChanges(cwd, { file, patchMode: 'unstaged' });
    expect(unstaged.files[0]).toMatchObject({ added: 1, deleted: 1, diff: expect.stringContaining('-index\n+after') });
    await expect(getWorkspaceGitChanges(cwd, { patchMode: 'staged' })).rejects.toThrow('差异范围');
    await expect(getWorkspaceGitChanges(cwd, { ...list, file, patchMode: 'staged' })).rejects.toThrow('差异范围');
    await expect(getWorkspaceGitChanges(cwd, { file, patchMode: '--stat' } as unknown as WorkspaceGitOptions))
      .rejects.toThrow('差异范围');
  });

  it('rejects stale and foreign file names and never uses a client-supplied pathspec', async () => {
    const { cwd, write } = setup();
    const other = setup();
    write('gone', 'discarded\n');
    other.write('other', 'other\n');
    const { snapshotId } = await getWorkspaceGitChanges(cwd, list, cache);
    const status = vi.spyOn(GitCommand.prototype, 'status');
    const open = vi.spyOn(fs.promises, 'open');
    for (const file of ['../outside', '.', ':(glob)**', 'not-present']) {
      expect((await getWorkspaceGitChanges(cwd, { snapshotId, file }, cache)).files).toEqual([]);
    }
    expect(status).not.toHaveBeenCalled();
    fs.unlinkSync(path.join(cwd, 'gone'));
    expect((await getWorkspaceGitChanges(cwd, { snapshotId, file: 'gone' }, cache)).files).toEqual([]);
    expect(open).not.toHaveBeenCalled();
    const foreign = await getWorkspaceGitChanges(other.cwd, { ...list, snapshotId }, cache);
    expect(foreign.snapshotId).not.toBe(snapshotId);
    expect(foreign.files.map(f => f.path)).toEqual(['other']);
    expect((await getWorkspaceGitChanges(cwd, list, cache)).files).toEqual([]);
  });

  it('refreshes expired, evicted or explicitly invalidated snapshots and clamps after removal', async () => {
    const { cwd, write } = setup();
    write('keep', 'first');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const page = await getWorkspaceGitChanges(cwd, list, cache);
    write('next', 'second');
    const old = { ...list, snapshotId: page.snapshotId, offset: PAGE };
    expect((await getWorkspaceGitChanges(cwd, old, cache)).totalFiles).toBe(1);
    vi.advanceTimersByTime(91_000);
    const fresh = await getWorkspaceGitChanges(cwd, old, cache);
    expect(fresh).toMatchObject({ totalFiles: 2, offset: 0 });
    expect(fresh.snapshotId).not.toBe(page.snapshotId);
    for (let i = 0; i < 4; i++) await getWorkspaceGitChanges(cwd, list, cache);
    const evicted = await getWorkspaceGitChanges(cwd, { ...old, snapshotId: fresh.snapshotId }, cache);
    expect(evicted.snapshotId).not.toBe(fresh.snapshotId);
    cache.clear();
    fs.unlinkSync(path.join(cwd, 'next'));
    const cleared = await getWorkspaceGitChanges(cwd, { ...old, snapshotId: evicted.snapshotId }, cache);
    expect(cleared.totalFiles).toBe(1);
  }, 20_000);

  it('renews an expired panel once for multiple patches and merges no paths from other pages', async () => {
    const { cwd, write } = setup();
    for (let i = 0; i < PAGE + 2; i++) write(doc(i), 'contents ' + i);
    const { snapshotId } = await getWorkspaceGitChanges(cwd, list, cache);
    const status = vi.spyOn(GitCommand.prototype, 'status');
    cache.clear();
    const request = { snapshotId, offset: PAGE };
    const first = await getWorkspaceGitChanges(cwd, { ...request, file: doc(60) }, cache);
    const second = await getWorkspaceGitChanges(cwd, { ...request, file: doc(61) }, cache);
    expect(first.snapshotId).not.toBe(snapshotId);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(first.files[0]?.diff).toContain('+contents 60');
    expect(second.files[0]?.diff).toContain('+contents 61');
    expect((await getWorkspaceGitChanges(cwd, { ...request, file: doc(0) }, cache)).files).toEqual([]);
    expect(status.mock.calls.map(([paths]) => paths)).toEqual([[], [doc(61)]]);
  });

  it('reuses deep directory prefixes without losing Unicode characters or literal path separators', async () => {
    const { cwd } = setup();
    const parent = '目录/'.repeat(350);
    const name = (i: number) => parent + (i % 2 ? '😀' : '😃') + ' ["\t\n] ' + i;
    const status = vi.spyOn(GitCommand.prototype, 'status').mockImplementation(async (_, emit) => {
      for (let i = 0; i < 13_000; i++) emit('? ' + name(i));
    });
    const first = await getWorkspaceGitChanges(cwd, list, cache);
    expect(first.snapshotId).toBeTruthy();
    const page = await getWorkspaceGitChanges(cwd, { ...list, snapshotId: first.snapshotId, offset: 12_000 }, cache);
    expect(page.files.map(file => file.path)).toEqual(Array.from({ length: PAGE }, (_, i) => name(12_000 + i)));
    const match = await getWorkspaceGitChanges(cwd, { ...list, snapshotId: first.snapshotId, query: '😀', offset: 6499 }, cache);
    expect(match.matchedFiles).toBe(6500);
    expect(match.files.at(-1)?.path).toBe(name(12_999));
    expect(status).toHaveBeenCalledOnce();
  });

  it('keeps exact totals for indexes larger than the cache and does not retain partial scans', async () => {
    const { cwd } = setup();
    const name = '目录/'.repeat(350);
    const status = vi.spyOn(GitCommand.prototype, 'status').mockImplementationOnce(async (_, emit) => {
      emit('? partial');
      throw new Error('interrupted');
    }).mockImplementation(async (_, emit) => {
      for (let i = 0; i < 13_000; i++) emit('? ' + i + '/' + name);
    });
    await expect(getWorkspaceGitChanges(cwd, list, cache)).rejects.toThrow('interrupted');
    const [page, first, shared] = await Promise.all([
      getWorkspaceGitChanges(cwd, { ...list, offset: 12_000 }, cache),
      getWorkspaceGitChanges(cwd, list, cache),
      getWorkspaceGitChanges(cwd, list, cache)
    ]);
    expect(page).toMatchObject({ totalFiles: 13_000, offset: 12_000 });
    expect(page.files).toHaveLength(PAGE);
    expect(page.files[0]?.path).toBe('12000/' + name);
    expect(page.snapshotId).toBeUndefined();
    expect(first.files[0]?.path).toBe('0/' + name);
    expect(first.snapshotId).toBeUndefined();
    expect(shared).toEqual(first);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it('fits a full page of long paths into bounded batches without splitting renames', () => {
    const files: Change[] = Array.from({ length: PAGE }, (_, n) => ({
      status: 'R', originalPath: 'a'.repeat(240) + n, path: 'b'.repeat(240) + n
    }));
    const batches = [...pathBatches(files)];
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.every(names => names.length % 2 === 0 && names.join(' ').length <= 14_000)).toBe(true);
    expect(batches.flat()).toEqual(files.flatMap(f => [f.originalPath, f.path]));
  });
});
