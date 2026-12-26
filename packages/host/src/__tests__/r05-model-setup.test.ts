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

  it('rejects missing or malformed messages before creating a worker and preserves the failure receipt', async () => {
    const { daemon, ws, sessDir, dispatch } = setupHost();
    const ensure = vi.spyOn(daemon.pool, 'ensureWorker');
    const send = vi.spyOn(daemon.pool, 'sendRpc');
    for (const [i, prompt] of [undefined, null, {}, ['bad'], 42].entries()) {
      const operationId = 'invalid-' + i;
      await expect(dispatch({ id: 'bad', method: 'sessions.create', operationId, params: {
        workspaceId: ws.id, prompt
      } })).rejects.toThrow('INVALID_PROMPT');
      await expect(dispatch({ id: 'receipt', method: 'sessions.operation', params: { operationId } }))
        .resolves.toMatchObject({ state: 'failed', error: expect.stringContaining('INVALID_PROMPT') });
    }
    expect(ensure).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(fs.readdirSync(sessDir)).toEqual([]);

    // A damaged optional title setting must not reject a background task.
    Object.assign(daemon.config, { titleSummaryModel: 123 });
    const { sessionId } = await dispatch({ id: 'ok', method: 'sessions.create', params: {
      workspaceId: ws.id, prompt: 'hello'
    } }) as { sessionId: string };
    send.mockClear();
    await expect(dispatch({ id: 'bad-follow-up', method: 'sessions.prompt', params: { sessionId, text: null } }))
      .rejects.toThrow('INVALID_PROMPT');
    expect(send).not.toHaveBeenCalled();
    await dispatch({ id: 'next', method: 'sessions.prompt', params: { sessionId, text: 'still working' } });
    expect(send).toHaveBeenCalledOnce();
  });

  it('blocks a second client during setup and keeps the file when Pi has not stopped yet', async () => {
    const { daemon, ws, indexer, dispatch } = setupHost();
    let sid = '';
    let rejectSetup!: (error: Error) => void;
    const setup = new Promise<never>((_, reject) => { rejectSetup = reject; });
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (id, _cwd, cmd) => {
      if (cmd.type !== 'set_model') throw new Error('unexpected concurrent write');
      sid = id;
      return setup;
    });
    const stop = vi.spyOn(daemon.pool, 'stopWorkerAndWait').mockRejectedValue(new Error('PI_STOP_TIMEOUT'));
    const create = dispatch({
      id: 'start', method: 'sessions.create',
      params: { workspaceId: ws.id, prompt: 'initial', model: 'provider/model' }
    });
    expect(sid).toBeTruthy();
    const file = indexer.findSessionFile(sid)!;
    const before = fs.readFileSync(file);
    const second = dispatch({ id: 'racing', method: 'sessions.prompt', params: { sessionId: sid, text: 'other' } });
    rejectSetup(new Error('bad model'));
    const [firstOutcome, secondOutcome] = await Promise.allSettled([create, second]);
    expect(secondOutcome).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('SESSION_BUSY') }) });
    expect(firstOutcome).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/MODEL_SET_FAILED.*PI_STOP_TIMEOUT/) }) });
    expect(stop).toHaveBeenCalledWith(sid);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('does not clean up a failed setup if the session already contains a user turn', async () => {
    const { daemon, ws, indexer, dispatch } = setupHost();
    let file = '';
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (sid) => {
      file = indexer.findSessionFile(sid)!;
      fs.appendFileSync(file, JSON.stringify({ type: 'message', message: { role: 'user', content: 'existing' } }) + '\n');
      throw new Error('setup failed');
    });
    await expect(dispatch({
      id: 'start', method: 'sessions.create',
      params: { workspaceId: ws.id, prompt: 'initial', model: 'provider/model' }
    })).rejects.toThrow('MODEL_SET_FAILED');
    expect(fs.readFileSync(file, 'utf8')).toContain('existing');
  });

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
