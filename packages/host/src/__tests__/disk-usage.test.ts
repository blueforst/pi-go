import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { measureStorage } from '../disk-usage.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';

describe('Host storage measurement', () => {
  let root: string;
  let paths: { sessions: string; agent: string; config: string; desktop: string };
  let magic: string;
  const write = (dir: string, name: string, data: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), data);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-space-'));
    const config = path.join(root, 'config');
    const agent = path.join(config, 'agent');
    magic = path.join(agent, 'memory');
    vi.stubEnv('MAGIC_CONTEXT_STORAGE_DIR', magic);
    paths = { config, agent, sessions: path.join(agent, 'sessions'), desktop: path.join(config, 'runtime') };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  it('counts nested categories once, including deeply installed packages and excluding linked folders', async () => {
    write(paths.sessions, 's.jsonl', 'hello');
    write(paths.config, 'config.json', '1');
    write(magic, 'context.db', '234');
    write(paths.agent, 'settings.json', '{}');
    write(path.join(paths.desktop, ...Array(20).fill('lib')), 'cli.js', '1234567');
    const unrelated = path.join(root, 'elsewhere');
    write(unrelated, 'outside', 'do not count this');
    fs.symlinkSync(unrelated, path.join(paths.desktop, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const records = await measureStorage(paths, new AbortController().signal);
    expect(records.map(c => [c.key, c.bytes, c.fileCount])).toEqual([
      ['sessions', 5, 1], ['pi-agent', 2, 1], ['magic-context', 3, 1], ['pigo-config', 1, 1], ['desktop-runtime', 7, 1]
    ]);
    expect(records.every(c => !c.incomplete)).toBe(true);
  });

  it('reports an inaccessible subtree separately from missing optional installations and duplicate roots', async () => {
    write(paths.agent, 'data', 'ok');
    const records = await measureStorage({ ...paths, sessions: paths.agent }, new AbortController().signal);
    expect(records.reduce((total, c) => total + c.bytes, 0)).toBe(2);
    expect(records.some(c => c.key === 'desktop-runtime' || c.incomplete)).toBe(false);
    vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const partial = await measureStorage(paths, new AbortController().signal);
    expect(partial.find(c => c.key === 'pi-agent')).toMatchObject({ bytes: 0, incomplete: true });
    expect(partial.find(c => c.key === 'sessions')?.incomplete).toBeUndefined();
  });

  it('shares in-flight device requests, refreshes after changes and stops on shutdown', async () => {
    write(paths.sessions, 'a.jsonl', '{"type":"session","id":"a"}\n');
    write(paths.sessions, 'hidden.jsonl', '{"type":"session","id":"hidden","isSubagent":true}\n');
    const store = new HostStore(paths.config);
    store.loadOrCreateConfig();
    store.setSessionMeta('a', { archived: true });
    const indexer = new ReadOnlySessionIndexer(paths.sessions);
    const list = vi.spyOn(indexer, 'prepareSessionList');
    const host = new PiGoHostDaemon({ store, indexer, piConfig: new PiConfigManager(paths.agent), forceMockPi: true });
    const load = () => host['dispatchRpc']({ id: 'disk', method: 'host.diskUsage' });
    try {
      const [one, two] = await Promise.all([load(), load()]);
      expect(one).toBe(two);
      expect(one).toMatchObject({ sessionCount: 1, archivedCount: 1 });
      expect(list).toHaveBeenCalledTimes(1);
      fs.unlinkSync(path.join(paths.sessions, 'a.jsonl'));
      expect(await load()).toMatchObject({ sessionCount: 0, archivedCount: 0 });
      expect(list).toHaveBeenCalledTimes(2);
      const pending = expect(load()).rejects.toMatchObject({ name: 'AbortError' });
      await host.stop();
      await pending;
    } finally {
      await host.stop();
    }
  });
});
