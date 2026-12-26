import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { GitCommand } from '../workspace/git-command.js';
import { makeRepo } from './helpers/git.js';
import { expectListenerClosed, listenerScript } from './helpers/listener.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('stops active Git reads and their helpers before the Host exits', async () => {
  const { root, cwd, cleanup } = makeRepo();
  const store = new HostStore(path.join(root, 'config'));
  store.loadOrCreateConfig({ listenHost: '127.0.0.1', listenPort: 0 });
  const workspace = store.addWorkspace(cwd, 'test');
  const host = new PiGoHostDaemon({
    store, indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')),
    piConfig: new PiConfigManager(path.join(root, 'agent')), forceMockPi: true
  });
  host.config.autoUpdate = false;
  try {
    await host.start();
    vi.stubEnv('PATH', path.dirname(process.execPath) + path.delimiter + process.env.PATH);
    fs.writeFileSync(path.join(cwd, 'helper.cjs'), listenerScript);
    const records = GitCommand.prototype.records;
    const held = vi.spyOn(GitCommand.prototype, 'records').mockImplementation(function (this: GitCommand, args) {
      const port = args.includes('status') ? 'changes' : 'branches';
      return records.call(this, ['-c', 'alias.pigo-wait=!node helper.cjs ' + port, 'pigo-wait'], '\n', () => {});
    });
    const params = { workspaceId: workspace.id };
    const reads = Promise.allSettled([
      host['dispatchRpc']({ id: 'one', method: 'workspaces.gitChanges', params }),
      host['dispatchRpc']({ id: 'two', method: 'workspaces.gitBranches', params })
    ]);
    const ports = await vi.waitFor(() => ['changes', 'branches'].map(name => {
      const port = Number(fs.readFileSync(path.join(cwd, name), 'utf8'));
      expect(port).toBeGreaterThan(0);
      return port;
    }), { timeout: 7500 });
    await host.stop();
    await Promise.all(ports.map(expectListenerClosed));
    for (const result of await reads) {
      expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('关闭') } });
    }
    held.mockRestore();
    const list = () => host['dispatchRpc']({
      id: 'new', method: 'workspaces.gitChanges', params: { ...params, summaryOnly: true, deferCounts: true }
    });
    await expect(list()).rejects.toThrow(/关闭/);
    await host.start();
    await expect(list()).resolves.toMatchObject({ isGitRepo: true, totalFiles: 3 });
  } finally {
    await host.stop();
    cleanup();
  }
}, 20_000);
