import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { findRealPiBinary } from './helpers/find-pi.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Host: sessions.rewind and turn-targeted sessions.fork', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupHost(opts?: { realPi?: string }) {
    const cfgDir = makeTempDir('pigo-rewind-cfg-');
    const agentDir = makeTempDir('pigo-rewind-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-rewind-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    if (opts?.realPi) {
      store.loadOrCreateConfig({ piCommand: opts.realPi });
    }
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);
    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer,
      forceMockPi: !opts?.realPi
    });
    cleanups.push(() => {
      void daemon.stop();
    });

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    return { daemon, store, indexer, ws, dispatch };
  }

  it('atomically rewinds a middle turn by entryId, preserving earlier entries and returning recalled text', async () => {
    const { indexer, ws, dispatch } = setupHost();
    const file = indexer.createSessionFile('sess-rewind-mid', ws.path);
    const lines = [
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'first prompt' } }),
      JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] } }),
      JSON.stringify({ type: 'message', id: 'u2', parentId: 'a1', message: { role: 'user', content: [{ type: 'text', text: 'second prompt with typo' }] } }),
      JSON.stringify({ type: 'message', id: 'a2', parentId: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: 'second reply' }] } }),
      JSON.stringify({ type: 'message', id: 'u3', parentId: 'a2', message: { role: 'user', content: 'third prompt' } }),
      JSON.stringify({ type: 'message', id: 'a3', parentId: 'u3', message: { role: 'assistant', content: [{ type: 'text', text: 'third reply' }] } })
    ];
    fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');

    const res = (await dispatch({
      id: 'rw-1',
      method: 'sessions.rewind',
      params: { sessionId: 'sess-rewind-mid', entryId: 'u2' }
    })) as {
      ok: boolean;
      rewound: boolean;
      inMemoryOnly: boolean;
      rewoundEntryId?: string;
      text: string;
      remainingEntries: number;
      remainingTurns: number;
    };

    expect(res).toMatchObject({
      ok: true,
      rewound: true,
      inMemoryOnly: false,
      rewoundEntryId: 'u2',
      text: 'second prompt with typo',
      remainingEntries: 3, // header + u1 + a1
      remainingTurns: 1
    });

    const entries = indexer.readSessionEntries('sess-rewind-mid');
    expect(entries.map((e) => e.id ?? e.type)).toEqual(['sess-rewind-mid', 'u1', 'a1']);

    const page = indexer.readSessionPage('sess-rewind-mid', { tailTurns: 10 });
    expect(page.totalTurns).toBe(1);
    expect(page.totalEntries).toBe(3);
  });

  it('never deletes the previous persisted turn when rewinding an unpersisted optimistic latest turn', async () => {
    const { indexer, ws, dispatch } = setupHost();
    const file = indexer.createSessionFile('sess-rewind-mem', ws.path);
    fs.appendFileSync(
      file,
      [
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'saved turn 1' } }),
        JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] } })
      ].join('\n') + '\n',
      'utf8'
    );

    // Frontend sent turn 2 optimistically ("typo turn 2") and recalled before Pi flushed it to disk
    const res = (await dispatch({
      id: 'rw-mem',
      method: 'sessions.rewind',
      params: { sessionId: 'sess-rewind-mem', userIndexFromEnd: 0, expectedText: 'typo turn 2' }
    })) as { ok: boolean; rewound: boolean; inMemoryOnly: boolean; text: string; remainingTurns: number };

    expect(res).toMatchObject({
      ok: true,
      rewound: false,
      inMemoryOnly: true,
      text: 'typo turn 2',
      remainingTurns: 1
    });

    // Turn 1 remains intact on disk
    const entries = indexer.readSessionEntries('sess-rewind-mem');
    expect(entries.map((e) => e.id ?? e.type)).toEqual(['sess-rewind-mem', 'u1', 'a1']);
  });

  it('resolves targeted earlier turn in sessions.fork via userIndexFromEnd and expectedText', async () => {
    const { daemon, indexer, ws, dispatch } = setupHost();
    indexer.createSessionFile('sess-fork-idx', ws.path);

    let forkedEntryId = '';
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementation(async (_sid, _cwd, cmd) => {
      if (cmd.type === 'get_fork_messages') {
        return {
          messages: [
            { entryId: 'u-first', text: 'first question' },
            { entryId: 'u-second', text: 'second question' }
          ]
        };
      }
      if (cmd.type === 'fork') {
        forkedEntryId = String(cmd.entryId || '');
        return { text: 'first question', cancelled: false };
      }
      if (cmd.type === 'get_state') {
        return { sessionId: 'sess-fork-new', sessionFile: '/tmp/sess-fork-new.jsonl' };
      }
      return {};
    });

    const res = (await dispatch({
      id: 'fk-idx',
      method: 'sessions.fork',
      params: {
        sessionId: 'sess-fork-idx',
        userIndexFromEnd: 1,
        expectedText: 'first question'
      }
    })) as { ok: boolean; entryId: string; sessionId: string; text: string };

    expect(forkedEntryId).toBe('u-first');
    expect(res).toMatchObject({
      ok: true,
      entryId: 'u-first',
      sessionId: 'sess-fork-new',
      text: 'first question'
    });
  });

  const realPi = findRealPiBinary();
  it.skipIf(!realPi)(
    'real Pi CLI: rewinding Turn 1 restores clean v3 header and Pi reopens session cleanly with messageCount 0',
    async () => {
      const { daemon, indexer, ws, dispatch } = setupHost({ realPi: realPi! });
      const file = indexer.createSessionFile('sess-real-rw', ws.path);
      fs.appendFileSync(
        file,
        [
          JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'oops wrong prompt' } }),
          JSON.stringify({
            type: 'message',
            id: 'a1',
            parentId: 'u1',
            message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
          })
        ].join('\n') + '\n',
        'utf8'
      );

      // Warm a real Pi worker first so we test stopWorkerAndWait + reopen
      const before = (await daemon.pool.sendRpc('sess-real-rw', ws.path, { type: 'get_state' })) as {
        sessionId?: string;
        messageCount?: number;
      };
      expect(before.sessionId).toBe('sess-real-rw');
      expect(before.messageCount).toBe(2);

      const res = (await dispatch({
        id: 'rw-real',
        method: 'sessions.rewind',
        params: { sessionId: 'sess-real-rw', entryId: 'u1' }
      })) as { ok: boolean; rewound: boolean; text: string; remainingTurns: number };
      expect(res).toMatchObject({ ok: true, rewound: true, text: 'oops wrong prompt', remainingTurns: 0 });
      expect(daemon.pool.hasWorker('sess-real-rw')).toBe(false);

      const after = (await daemon.pool.sendRpc('sess-real-rw', ws.path, { type: 'get_state' })) as {
        sessionId?: string;
        messageCount?: number;
      };
      expect(after.sessionId).toBe('sess-real-rw');
      expect(after.messageCount).toBe(0);
    },
    15_000
  );
});
