import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceGitChanges } from '../workspace-inspect.js';
import { GitCommand } from '../workspace/git-command.js';
import { makeRepo } from './helpers/git.js';

describe('workspace Git changes', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (cleanups.length) cleanups.pop()!();
  });
  function setup() {
    const repo = makeRepo();
    cleanups.push(repo.cleanup);
    return repo;
  }

  it('compares once against the checked-out revision, preserving Unicode, whitespace and literal pathspecs', async () => {
    const { cwd, write, git, commit } = setup();
    const name = process.platform === 'win32' ? ' [one] 文件.txt' : '  [one]\t -> 文件\n.txt ';
    const dir = '项目 1';
    write(dir + '/' + name, 'before\n');
    write(dir + '/unrelated', 'other\n');
    write('outside', 'before\n');
    commit();
    write(dir + '/' + name, 'staged\n');
    git('add', '--all');
    write(dir + '/' + name, 'current\n');
    write('outside', 'other\n');
    const result = await getWorkspaceGitChanges(path.join(cwd, dir));
    expect(result).toMatchObject({ isGitRepo: true, branch: 'main', totalFiles: 1 });
    expect(result.files[0]).toMatchObject({ status: 'M', path: name, added: 1, deleted: 1 });
    expect(result.files[0]!.diff).toContain('+current');
    expect(result.files[0]!.diff).not.toContain('staged');
    expect((await getWorkspaceGitChanges(path.join(cwd, dir), { file: '../outside' })).files).toEqual([]);
  });

  it('uses the actual nested directory name without merging case-sensitive siblings', async () => {
    const { cwd, write, commit } = setup();
    const spelling = 'Src 目录/Pages';
    const alias = 'SRC 目录/pages';
    write(spelling + '/active.txt', 'original\n');
    const same = fs.existsSync(path.join(cwd, alias));
    if (!same) write(alias + '/separate.txt', 'original\n');
    commit();
    const file = same ? 'active.txt' : 'separate.txt';
    write(spelling + '/active.txt', 'edited\n');
    if (!same) write(alias + '/separate.txt', 'edited\n');
    write(alias + '/new.txt', 'new\n');
    const root = path.join(cwd, alias);
    const result = await getWorkspaceGitChanges(root, { summaryOnly: true });
    expect(result.files.map(f => f.path).sort()).toEqual([file, 'new.txt'].sort());
    const changes = await getWorkspaceGitChanges(root, { file });
    expect(changes.files).toMatchObject([{ path: file, status: 'M', added: 1, deleted: 1 }]);
    expect(changes.files[0]?.diff).toContain('+edited');
  });

  it('keeps both sides of a rename even if the working file was then rewritten', async () => {
    const { cwd, write, git, commit } = setup();
    write('旧文件', 'line\n');
    commit();
    git('mv', '旧文件', '新 文件');
    const before = await getWorkspaceGitChanges(cwd);
    expect(before.files[0]).toMatchObject({ status: 'R', path: '新 文件', originalPath: '旧文件', added: 0, deleted: 0 });
    expect(before.files[0]!.diff).toContain('rename to 新 文件');
    write('新 文件', 'changed\nmore\n');
    const after = await getWorkspaceGitChanges(cwd, { file: '新 文件' });
    expect(after.files).toHaveLength(1);
    expect(after.files[0]).toMatchObject({ originalPath: '旧文件', status: 'R', added: 2, deleted: 1 });
    expect(after.files[0]!.diff).toContain('-line');
    expect(after.files[0]!.diff).toContain('+more');
  });

  it('shows net edits on an unborn branch and never counts the last newline as a second line', async () => {
    const { cwd, root, write, git } = setup();
    expect((await getWorkspaceGitChanges(root)).isGitRepo).toBe(false);
    write('tracked', 'staged\n');
    git('add', 'tracked');
    write('tracked', 'one\ntwo\n');
    write('new', 'one\n');
    write('empty', '');
    write('binary', 'file\0file');
    write('huge', 'x\n'.repeat(70000));
    const result = await getWorkspaceGitChanges(cwd);
    const file = (name: string) => result.files.find(f => f.path === name);
    expect(file('tracked')).toMatchObject({ status: 'A', added: 2, diff: expect.stringContaining('+two') });
    expect(file('new')).toMatchObject({ status: '?', added: 1, diff: expect.stringContaining('+one') });
    expect(file('empty')).toMatchObject({ added: 0, diff: '' });
    expect(file('binary')).toMatchObject({ added: 0, diff: '' });
    expect(file('huge')).toMatchObject({ diffTruncated: true, countsPartial: true, added: 65_536 });
    expect(file('huge')!.diff.split('\n')).toHaveLength(123);
  });

  it('loads only the requested patch and bounds huge diffs even past the Git stdout budget', async () => {
    const { cwd, write, commit } = setup();
    const names = Array.from({ length: 126 }, (_, i) => 'doc-' + String(i).padStart(3, '0'));
    for (const name of names) write(name, 'saved\n');
    commit();
    for (const name of names) write(name, 'changed\n');
    write('doc-125', '0'.repeat(500_000));
    const run = vi.spyOn(GitCommand.prototype, 'run');
    const page = await getWorkspaceGitChanges(cwd, { summaryOnly: true, offset: 120 });
    expect(page).toMatchObject({ totalFiles: 126, offset: 120 });
    expect(page.files).toHaveLength(6);
    expect(page.files.every(file => file.diffDeferred && file.diff === '')).toBe(true);
    expect(run.mock.calls.filter(([args]) => args[0] === 'diff' && args.includes('--patch'))).toHaveLength(0);
    run.mockClear();
    const one = await getWorkspaceGitChanges(cwd, { file: 'doc-125' });
    expect(one.files[0]).toMatchObject({ path: 'doc-125', added: 1, deleted: 1, diffTruncated: true });
    expect(one.files[0]!.diff).toHaveLength(32_000);
    const diffs = run.mock.calls.filter(([args]) => args[0] === 'diff');
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.[0]).toEqual(expect.arrayContaining(['--numstat', '--patch']));
  });

  it('avoids external link contents and distinguishes failed Git reads from clean worktrees', async () => {
    const { root, cwd } = setup();
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(root, 'outside'), 'secret');
      fs.symlinkSync(path.join(root, 'outside'), path.join(cwd, 'link'));
      const result = await getWorkspaceGitChanges(cwd);
      expect(result.files[0]).toMatchObject({ path: 'link', diff: '', diffWarning: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain('secret');
    }
    vi.stubEnv('PATH', root);
    await expect(getWorkspaceGitChanges(cwd)).rejects.toThrow(/未找到 Git/);
  });
});
