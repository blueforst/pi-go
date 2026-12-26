import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';
import { checkoutWorkspaceGitBranch, getWorkspaceGitBranches } from '../workspace-inspect.js';
import { GitCommand } from '../workspace/git-command.js';
import { makeRepo } from './helpers/git.js';

describe('workspace branches', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    while (cleanups.length) cleanups.pop()!();
  });
  function repo() {
    const r = makeRepo();
    cleanups.push(r.cleanup);
    return r;
  }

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

  it.runIf(process.platform !== 'win32')('times out a stalled Git command without blocking the event loop', async () => {
    const { root, cwd } = repo();
    fs.writeFileSync(path.join(root, 'git'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o700 });
    vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
    let ticked = false;
    const heartbeat = setTimeout(() => { ticked = true; }, 10);
    try {
      await expect(new GitCommand(cwd, 180).root()).rejects.toThrow(/超时/);
      expect(ticked).toBe(true);
    } finally {
      clearTimeout(heartbeat);
    }
  });
});
