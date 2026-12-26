import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';

let root: string;
let agent: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'Pi 配置 & 会话-'));
  agent = path.join(root, 'profile');
  fs.mkdirSync(agent);
  for (const name of ['PI_SESSIONS_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_CODING_AGENT_DIR', 'PI_AGENT_DIR']) {
    vi.stubEnv(name, undefined);
  }
  // A Windows worker thread has its own process.env, while os.homedir()
  // can still read the parent process's user profile.
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Pi configuration, session index and usage storage', () => {
  it('follows the selected profile without merging the default history or changing its files', async () => {
    vi.stubEnv('PI_AGENT_DIR', path.join(root, 'other'));
    vi.stubEnv('PI_CODING_AGENT_DIR', '~/profile');
    const defaultPath = path.join(root, '.pi', 'agent', 'sessions');
    const other = new ReadOnlySessionIndexer(defaultPath).createSessionFile('unrelated', root);
    const original = fs.readFileSync(other, 'utf8');
    const host = new PiGoHostDaemon({ store: new HostStore(path.join(root, 'host')), forceMockPi: true });
    try {
      expect(host.piConfig.agentDir).toBe(agent);
      expect(host.indexer.sessionsRoot).toBe(path.join(agent, 'sessions'));
      const file = host.indexer.createSessionFile('current', root);
      fs.appendFileSync(file, JSON.stringify({
        type: 'message', id: 'a1', timestamp: new Date().toISOString(),
        message: { role: 'assistant', provider: 'example', model: 'test', usage: { totalTokens: 97 } }
      }) + '\n');
      expect(host.indexer.listSessions([], new Set()).map(s => s.id)).toEqual(['current']);
      const usage = await host['dispatchRpc']({ id: '1', method: 'host.usage', params: { range: 'all' } });
      expect(usage).toMatchObject({ totals: { totalTokens: 97 }, sessions: 1 });
      expect(fs.readFileSync(other, 'utf8')).toBe(original);
    } finally {
      await host.stop();
    }
  });

  it('uses the injected profile and Pi sessionDir even when the parent process uses another profile', async () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'other'));
    const dir = path.join(root, '共享会话');
    fs.writeFileSync(path.join(agent, 'settings.json'), '\uFEFF' + JSON.stringify({ sessionDir: dir }));
    const host = new PiGoHostDaemon({
      store: new HostStore(path.join(root, 'host')), piConfig: new PiConfigManager(agent), forceMockPi: true
    });
    try {
      expect(host.indexer.sessionsRoot).toBe(dir);
      expect(path.dirname(host.indexer.createSessionFile('new', root))).toBe(dir);
    } finally {
      await host.stop();
    }
  });

  it('respects explicit roots, the legacy override, the Pi override and global settings in order', () => {
    vi.stubEnv('PI_AGENT_DIR', agent);
    fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ sessionDir: '~/configured' }));
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', '~/native');
    vi.stubEnv('PI_SESSIONS_DIR', path.join(root, 'legacy'));
    const direct = path.join(root, 'explicit');
    expect(new ReadOnlySessionIndexer(direct).sessionsRoot).toBe(direct);
    expect(new ReadOnlySessionIndexer().sessionsRoot).toBe(path.join(root, 'legacy'));
    vi.stubEnv('PI_SESSIONS_DIR', undefined);
    const native = new ReadOnlySessionIndexer();
    expect(native.sessionsRoot).toBe(path.join(root, 'native'));
    expect(path.dirname(native.createSessionFile('new', root))).toBe(native.sessionsRoot);
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', undefined);
    expect(new ReadOnlySessionIndexer().sessionsRoot).toBe(path.join(root, 'configured'));
    expect(native.sessionsRoot).toBe(path.join(root, 'native'));
  });

  it('keeps malformed settings recoverable and resolves relative paths before workers change cwd', () => {
    const relative = path.relative(process.cwd(), agent);
    vi.stubEnv('PI_CODING_AGENT_DIR', relative);
    fs.writeFileSync(path.join(agent, 'settings.json'), '{');
    expect(new PiConfigManager().agentDir).toBe(agent);
    expect(new ReadOnlySessionIndexer().sessionsRoot).toBe(path.join(agent, 'sessions'));
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', path.join(relative, 'custom'));
    expect(new ReadOnlySessionIndexer().sessionsRoot).toBe(path.join(agent, 'custom'));
  });
});
