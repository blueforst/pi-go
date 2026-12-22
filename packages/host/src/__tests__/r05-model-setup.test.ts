import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('R05 (Host): abort prompt when model or thinkingLevel setup fails, and report effective model state', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupHost() {
    const cfgDir = makeTempDir('pigo-r05-cfg-');
    const agentDir = makeTempDir('pigo-r05-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-r05-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);
    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer,
      forceMockPi: true
    });
    cleanups.push(() => {
      void daemon.stop();
    });

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    return { daemon, store, indexer, ws, sessDir, dispatch };
  }

  it('aborts sessions.create without calling prompt when set_model fails, and cleans up empty session file', async () => {
    const { daemon, ws, sessDir, dispatch } = setupHost();
    const calledTypes: string[] = [];
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      calledTypes.push(String(cmd.type));
      if (cmd.type === 'set_model') {
        throw new Error('Model provider/bad-model not found');
      }
      return { ok: true };
    });

    await expect(
      dispatch({
        id: 'c1',
        method: 'sessions.create',
        params: { workspaceId: ws.id, prompt: 'do not run', model: 'provider/bad-model', thinkingLevel: 'high' }
      })
    ).rejects.toThrow(/MODEL_SET_FAILED|bad-model|切换.*模型/i);

    expect(calledTypes).toEqual(['set_model']);
    expect(calledTypes).not.toContain('prompt');
    expect(fs.readdirSync(sessDir).filter((f) => f.endsWith('.jsonl'))).toHaveLength(0);
  });

  it('aborts sessions.create without calling prompt when set_thinking_level fails', async () => {
    const { daemon, ws, dispatch } = setupHost();
    const calledTypes: string[] = [];
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      calledTypes.push(String(cmd.type));
      if (cmd.type === 'set_thinking_level') {
        throw new Error('Unsupported thinking level: xhigh');
      }
      return { ok: true };
    });

    await expect(
      dispatch({
        id: 'c2',
        method: 'sessions.create',
        params: { workspaceId: ws.id, prompt: 'do not run', model: 'anthropic/claude-sonnet-4', thinkingLevel: 'xhigh' }
      })
    ).rejects.toThrow(/THINKING_LEVEL_SET_FAILED|xhigh|推理等级/i);

    expect(calledTypes).toEqual(['set_model', 'set_thinking_level']);
    expect(calledTypes).not.toContain('prompt');
  });

  it('uses default model when unspecified and calls prompt exactly once on success', async () => {
    const { daemon, ws, dispatch } = setupHost();
    const calledTypes: string[] = [];
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      calledTypes.push(String(cmd.type));
      return { disposition: 'started' };
    });

    // No model/thinking specified -> prompt directly once
    const res1 = (await dispatch({
      id: 'c3',
      method: 'sessions.create',
      params: { workspaceId: ws.id, prompt: 'hello default' }
    })) as { sessionId: string };
    expect(res1.sessionId).toMatch(/^sess-/);
    expect(calledTypes).toEqual(['prompt']);

    // Model + thinking both succeed -> set_model, set_thinking_level, prompt once
    calledTypes.length = 0;
    await dispatch({
      id: 'c4',
      method: 'sessions.create',
      params: { workspaceId: ws.id, prompt: 'hello custom', model: 'openai/gpt-5', thinkingLevel: 'medium' }
    });
    expect(calledTypes).toEqual(['set_model', 'set_thinking_level', 'prompt']);
  });

  it('handles sessions.setModel partial success (model switched, thinking level rejected) with actual state', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    indexer.createSessionFile('sess-existing', ws.path);

    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      if (cmd.type === 'set_model') return { ok: true };
      if (cmd.type === 'set_thinking_level') throw new Error('Thinking level max not supported');
      if (cmd.type === 'get_state') {
        return {
          model: { provider: 'openai', id: 'gpt-5' },
          thinkingLevel: 'medium'
        };
      }
      return { ok: true };
    });

    const partial = (await dispatch({
      id: 'm1',
      method: 'sessions.setModel',
      params: { sessionId: 'sess-existing', providerId: 'openai', modelId: 'gpt-5', thinkingLevel: 'max' }
    })) as {
      ok: boolean;
      partial?: boolean;
      modelApplied?: boolean;
      thinkingApplied?: boolean;
      model?: string;
      thinkingLevel?: string;
      warning?: string;
    };

    expect(partial).toMatchObject({
      ok: true,
      partial: true,
      modelApplied: true,
      thinkingApplied: false,
      model: 'openai/gpt-5',
      thinkingLevel: 'medium'
    });
    expect(partial.warning).toMatch(/推理等级|max/i);
  });
});
