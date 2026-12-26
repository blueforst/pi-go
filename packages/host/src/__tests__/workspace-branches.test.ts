import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestCleanup } from './helpers/cleanup.js';
import { WORKSPACE_BRANCH_PAGE_SIZE as PAGE } from '@pi-go/protocol';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';
import { checkoutWorkspaceGitBranch, getWorkspaceGitBranches, GitBranchCache } from '../workspace-inspect.js';
import { GitCommand } from '../workspace/git-command.js';
import { makeRepo } from './helpers/git.js';
import { expectListenerClosed, listenerScript } from './helpers/listener.js';

describe('workspace branches', () => {
  const cleanups = new TestCleanup();
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    await cleanups.run();
  });
  function repo() {
    const r = makeRepo();
    cleanups.push(r.cleanup);
    return r;
  }

  it('pages local and remote branches, keeps the current branch first and searches outside the first page', async () => {
    const { cwd, git, write, commit } = repo();
    write('a', 'test');
    commit('中文 Branch Subject');
    const hash = git('rev-parse', 'HEAD');
    const refs = Array.from({ length: 67 }, (_, i) => ['heads/feature', 'remotes/origin/远程']
      .map(name => `create refs/${name}-${String(i).padStart(2, '0')} ${hash}\n`).join(''));
    execFileSync('git', ['update-ref', '--stdin'], { cwd, input: refs.join(''), windowsHide: true });
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/远程-00');
    const first = await getWorkspaceGitBranches(cwd, {});
    expect(first.page).toMatchObject({ localTotal: 68, localOffset: 0, remoteTotal: 67 });
    expect(first.local).toHaveLength(PAGE);
    expect(first.local[0]).toMatchObject({ name: 'main', current: true });
    expect(first.remote).toHaveLength(0);
    const last = await getWorkspaceGitBranches(cwd, { localOffset: PAGE, remoteOffset: 999 });
    expect(last.local[0]?.name).toBe('feature-29');
    expect(last.remote.at(-1)?.name).toBe('origin/远程-66');
    expect(last.page).toMatchObject({ localOffset: PAGE, remoteOffset: 60 });
    const matches = await getWorkspaceGitBranches(cwd, { query: '  ORIGIN/远程-66', remoteOffset: 0 });
    expect(matches.local).toEqual([]);
    expect(matches.remote.map(b => b.name)).toEqual(['origin/远程-66']);
    expect((await getWorkspaceGitBranches(cwd, { query: '中文 branch' })).page?.localTotal).toBe(68);
    await expect(getWorkspaceGitBranches(cwd, { query: 'x'.repeat(513) })).rejects.toThrow(/筛选/);
    // The previous protocol has no pagination controls.
    expect((await getWorkspaceGitBranches(cwd)).local).toHaveLength(68);
  }, 20_000);

  it('shares concurrent scans and scopes snapshots to a workspace and a short lifetime', async () => {
    const a = repo();
    const b = repo();
    a.write('file', 'test');
    a.commit('a'.repeat(1022) + '🚀 hidden keywords');
    b.write('file', 'test');
    b.commit('other workspace');
    a.git('branch', 'another');
    a.git('update-ref', 'refs/remotes/origin/remote', 'HEAD');
    const records = vi.spyOn(GitCommand.prototype, 'records');
    const scans = () => records.mock.calls.filter(([args]) => args[0] === 'for-each-ref').length;
    const cache = new GitBranchCache();
    cleanups.push(() => cache.clear());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const [list, searched] = await Promise.all([
      getWorkspaceGitBranches(a.cwd, {}, cache),
      getWorkspaceGitBranches(a.cwd, { remoteOffset: 0, query: 'HIDDEN keywords' }, cache)
    ]);
    const snapshotId = list.page?.snapshotId;
    expect(snapshotId).toBeTruthy();
    expect(searched.page).toMatchObject({ snapshotId, localTotal: 2, remoteTotal: 1 });
    expect(searched.remote[0]?.lastCommitSubject).toBe('a'.repeat(1022) + '…');
    expect(list.recentCommits[0]?.subject).toBe(searched.remote[0]?.lastCommitSubject);
    a.git('branch', 'fresh');
    expect((await getWorkspaceGitBranches(a.cwd, { snapshotId }, cache)).page?.localTotal).toBe(2);
    expect(scans()).toBe(1);
    const other = await getWorkspaceGitBranches(b.cwd, { snapshotId }, cache);
    expect(other.page?.localTotal).toBe(1);
    expect(other.page?.snapshotId).not.toBe(snapshotId);
    expect(other.recentCommits[0]?.subject).toBe('other workspace');
    vi.advanceTimersByTime(91_000);
    const updated = await getWorkspaceGitBranches(a.cwd, { snapshotId }, cache);
    expect(updated.page?.snapshotId).not.toBe(snapshotId);
    expect(updated.page?.localTotal).toBe(3);
    expect(scans()).toBe(3);
    cache.clear();
    const previous = updated.page?.snapshotId;
    expect((await getWorkspaceGitBranches(a.cwd, { snapshotId: previous }, cache)).page?.snapshotId).not.toBe(previous);
    const pending = getWorkspaceGitBranches(a.cwd, {}, cache);
    cache.clear();
    expect((await pending).page?.snapshotId).toBeUndefined();
  }, 30_000);

  it('acknowledges checkout before listing branches and resolves upstream only for visible branches', async () => {
    const { cwd, git, write, commit } = repo();
    write('app', 'first');
    commit();
    const records = vi.spyOn(GitCommand.prototype, 'records');
    const switched = await checkoutWorkspaceGitBranch(cwd, 'feature/开发', true, undefined, true);
    expect(switched).toMatchObject({ currentBranch: 'feature/开发', refreshRequired: true, local: [], remote: [] });
    expect(records).not.toHaveBeenCalled();
    expect(git('branch', '--show-current')).toBe('feature/开发');
    git('branch', '--set-upstream-to', 'main');
    git('branch', '--track', 'hidden', 'main');
    write('app', 'second');
    commit('second');
    const cache = new GitBranchCache();
    cleanups.push(() => cache.clear());
    const current = await getWorkspaceGitBranches(cwd, { query: 'second' }, cache);
    expect(current.local).toMatchObject([{ name: 'feature/开发', current: true, upstream: 'main', ahead: 1 }]);
    const tracked = () => records.mock.calls.map(([args]) => args)
      .filter(args => args[0] === 'for-each-ref' && args.includes('--')).map(args => args.slice(args.indexOf('--') + 1));
    expect(tracked()).toEqual([['refs/heads/feature/开发']]);
    const { local } = await getWorkspaceGitBranches(cwd, { query: 'hidden', snapshotId: current.page?.snapshotId }, cache);
    expect(local).toMatchObject([{ name: 'hidden', upstream: 'main' }]);
    expect(tracked().at(-1)).toEqual(['refs/heads/hidden']);
    expect(records.mock.calls.filter(([args]) => args.includes('--no-walk=unsorted'))).toHaveLength(1);
  }, 20_000);

  it('never restores a file if a listed branch vanishes, even when names coincide', async () => {
    const { cwd, git, write, commit } = repo();
    write('gone', 'saved\n');
    commit();
    git('branch', 'gone');
    const listed = await getWorkspaceGitBranches(cwd);
    expect(listed.local.some(b => b.name === 'gone')).toBe(true);
    write('gone', 'uncommitted\n');
    git('branch', '-d', 'gone');
    await expect(checkoutWorkspaceGitBranch(cwd, 'gone')).rejects.toThrow(/gone/);
    expect(fs.readFileSync(path.join(cwd, 'gone'), 'utf8')).toBe('uncommitted\n');
    expect(git('branch', '--show-current')).toBe('main');
    for (const name of ['--force', '..', '@{-1}', 'HEAD', 'a\nb']) {
      await expect(checkoutWorkspaceGitBranch(cwd, name)).rejects.toThrow(/无效的分支名/);
    }
  });

  it('protects changes on conflicts and reports upstream, detached and unborn heads', async () => {
    const { root, cwd, git, write, commit } = repo();
    expect((await getWorkspaceGitBranches(root)).isGitRepo).toBe(false);
    expect(await getWorkspaceGitBranches(cwd)).toMatchObject({ currentBranch: 'main', recentCommits: [] });
    write('app', 'main');
    commit();
    await checkoutWorkspaceGitBranch(cwd, 'feature/测试', true);
    git('branch', '--set-upstream-to', 'main');
    write('app', 'new');
    commit('new app');
    const current = await getWorkspaceGitBranches(cwd);
    expect(current.local[0]).toMatchObject({ current: true, name: 'feature/测试', upstream: 'main', ahead: 1 });
    expect(current.recentCommits[0]).toMatchObject({ subject: 'new app' });
    write('app', 'pending');
    await expect(checkoutWorkspaceGitBranch(cwd, 'main')).rejects.toThrow(/app/);
    expect(fs.readFileSync(path.join(cwd, 'app'), 'utf8')).toBe('pending');
    git('switch', '--detach', 'HEAD');
    expect(await getWorkspaceGitBranches(cwd)).toMatchObject({ detached: true, currentBranch: git('rev-parse', '--short', 'HEAD') });
    await checkoutWorkspaceGitBranch(cwd, 'feature/测试');
    expect(git('branch', '--show-current')).toBe('feature/测试');
  }, 20_000);

  it('serializes changes across clients and nested workspaces without stopping unrelated sessions', async () => {
    const { root, cwd, write, commit, git } = repo();
    write('sub/app', 'initial');
    commit();
    const nested = path.join(cwd, 'sub');
    const pool = new SessionPool({
      indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')), forceMock: true, onEvent() {}
    });
    cleanups.push(() => pool.stopAll());
    const worker = pool.ensureWorker('active', nested, { create: true });
    worker.running = true;
    const change = () => checkoutWorkspaceGitBranch(cwd, 'added', true,
      (tree, change) => pool.withWorktreeChange(tree, change));
    await expect(change()).rejects.toThrow(/WORKSPACE_BUSY/);
    expect(git('branch', '--show-current')).toBe('main');
    worker.running = false;
    await expect(pool.withWorktreeChange(cwd, async () => {
      expect(pool.busyWorkerCount).toBeGreaterThan(0);
      await expect(change()).rejects.toThrow(/WORKSPACE_BUSY/);
      await expect(pool.withWorktreeChange(nested, async () => null)).rejects.toThrow(/WORKSPACE_BUSY/);
      await expect(pool.sendRpc('active', nested, { type: 'prompt', message: 'blocked' })).rejects.toThrow(/WORKSPACE_BUSY/);
      expect(() => pool.ensureWorker('new', cwd, { create: true })).toThrow(/WORKSPACE_BUSY/);
      pool.ensureWorker('separate', root, { create: true });
      throw new Error('release even on failure');
    })).rejects.toThrow(/release/);
    expect(pool.busyWorkerCount).toBe(0);
    expect((await change()).currentBranch).toBe('added');
  });

  it.each(['records', 'run'])('times out Git %s without blocking or leaving a helper running', async method => {
    const { cwd } = repo();
    fs.writeFileSync(path.join(cwd, 'helper.cjs'), listenerScript);
    vi.stubEnv('PATH', path.dirname(process.execPath) + path.delimiter + process.env.PATH);
    const args = ['-c', 'alias.pigo-wait=!node helper.cjs port', 'pigo-wait'];
    const timeout = process.platform === 'win32' ? 2200 : 800;
    let ticked = false;
    const heartbeat = setTimeout(() => { ticked = true; }, 10);
    try {
      const started = performance.now();
      const git = new GitCommand(cwd, timeout);
      const pending = method === 'run' ? git.run(args) : git.records(args, '\n', () => {});
      await expect(pending).rejects.toThrow(/超时/);
      expect(ticked).toBe(true);
      expect(performance.now() - started).toBeLessThan(timeout + 3500);
      await expectListenerClosed(Number(fs.readFileSync(path.join(cwd, 'port'), 'utf8')));
    } finally {
      clearTimeout(heartbeat);
    }
  }, 15_000);
});
