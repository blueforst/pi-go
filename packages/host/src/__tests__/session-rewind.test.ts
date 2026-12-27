import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestCleanup } from './helpers/cleanup.js';
import { attachmentPrompt, sha256Hex, type AttachmentReceipt } from '@pi-go/protocol';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';
import { findRealPiBinary } from './helpers/find-pi.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Host: sessions.rewind and turn-targeted sessions.fork', () => {
  const cleanups = new TestCleanup();

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanups.run();
  });

  function setupHost(opts?: { realPi?: string }) {
    const cfgDir = makeTempDir('pigo-rewind-cfg-');
    const agentDir = makeTempDir('pigo-rewind-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-rewind-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.removeDirectories(cfgDir, agentDir, wsDir);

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
    cleanups.push(() => daemon.stop());

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    return { daemon, store, indexer, ws, dispatch };
  }

  it('keeps paths out of session listings and tree previews without changing the rewind target', () => {
    const { indexer, ws } = setupHost();
    const id = 'attachment-title';
    const file = indexer.createSessionFile(id, ws.path);
    const files = [{ name: '记录.pdf', size: 20, path: '/host/private/记录.pdf' }];
    const messages = [attachmentPrompt('', files), attachmentPrompt('核对数据', files)];
    fs.appendFileSync(file, messages.map((text, i) => JSON.stringify({
      type: 'message', id: 'm' + i, message: { role: 'user', content: i ? text : [{ type: 'text', text }] }
    }) + '\n').join(''));
    expect(indexer.listSessions([ws], new Set())[0]).toMatchObject({ title: '记录.pdf', preview: '核对数据' });
    expect(indexer.buildSessionTree(id).nodes.map(n => n.preview)).toEqual(['记录.pdf', '核对数据']);
    expect(indexer.findUserMessageEntry(id, { entryId: 'm0' })?.text).toBe(messages[0]);
  });

  it('can retry the same completed upload after a new session fails model setup', async () => {
    const { daemon, ws, dispatch, indexer } = setupHost();
    const params = { target: { workspaceId: ws.id }, name: 'log', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    const file = await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } }) as AttachmentReceipt;
    const create = { workspaceId: ws.id, prompt: '', attachmentIds: [uploadId], model: 'provider/id' };
    vi.spyOn(daemon.pool, 'sendRpc').mockRejectedValueOnce(new Error('unsupported'));
    await expect(dispatch({ id: 'c', method: 'sessions.create', params: create })).rejects.toThrow(/MODEL_SET_FAILED/);
    expect(fs.existsSync(file.path)).toBe(false);
    expect(indexer.listSessions([ws], new Set())).toHaveLength(0);
    expect(await dispatch({ id: 'r', method: 'attachments.begin', params: { ...params, resumeId: uploadId } }))
      .toEqual({ uploadId, offset: 0 });
    await dispatch({ id: 'c2', method: 'sessions.create', params: { ...create, model: undefined } });
    expect(fs.existsSync(file.path)).toBe(true);
  });

  it('leaves the upload and the replaced file untouched if a new session changes during model setup', async () => {
    const { daemon, ws, dispatch } = setupHost();
    const params = { target: { workspaceId: ws.id }, name: 'log', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    const receipt = await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } }) as AttachmentReceipt;
    const create = { workspaceId: ws.id, prompt: '', attachmentIds: [uploadId], model: 'provider/id' };
    let destination = '';
    const replacement = '{"type":"session","id":"unrelated"}\n';
    vi.spyOn(daemon.pool, 'sendRpc').mockImplementationOnce(async id => {
      destination = daemon.pool.getActiveWorkerInfo(id)!.sessionFile;
      fs.writeFileSync(destination, replacement);
      return { ok: true };
    });
    await expect(dispatch({ id: 'c', method: 'sessions.create', params: create })).rejects.toThrow('SESSION_FILE_CHANGED');
    expect(fs.readFileSync(destination, 'utf8')).toBe(replacement);
    expect(fs.existsSync(receipt.path)).toBe(false);
    await dispatch({ id: 'c2', method: 'sessions.create', params: { ...create, model: undefined } });
    expect(fs.existsSync(receipt.path)).toBe(true);
  });

  function seed() {
    const ctx = setupHost();
    const sessionId = 'sess-guard';
    const file = ctx.indexer.createSessionFile(sessionId, ctx.ws.path);
    const row = (id: string, content: string) => JSON.stringify({
      type: 'message', id, message: { role: 'user', content }
    }) + '\n';
    fs.appendFileSync(file, row('one', '重复') + row('two', '保留这条') + row('three', '重复'));
    const before = fs.readFileSync(file);
    const rewind = (params: Record<string, unknown>) => ctx.dispatch({
      id: 'rw', method: 'sessions.rewind', params: { sessionId, ...params }
    });
    return { ...ctx, file, sessionId, before, row, rewind };
  }

  it('keeps the completed upload retryable when all Pi slots are busy', async () => {
    const { daemon, sessionId, ws, dispatch, before, file } = seed();
    const slots = Array.from({ length: daemon.config.maxConcurrentWorkers }, (_, i) =>
      daemon.pool.ensureWorker('other-' + i, ws.path, { create: true }));
    for (const worker of slots) worker.running = true;
    const params = { target: { sessionId }, name: 'log', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    const receipt = await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } }) as AttachmentReceipt;
    const prompt = (operationId: string) => dispatch({
      id: operationId, operationId, method: 'sessions.prompt', params: { sessionId, text: 'read', attachmentIds: [uploadId] }
    });
    await expect(prompt('busy')).rejects.toThrow('WORKER_POOL_BUSY');
    expect(fs.existsSync(receipt.path)).toBe(false);
    expect(fs.readFileSync(file)).toEqual(before);
    slots[0]!.running = false;
    await expect(prompt('retry')).resolves.toMatchObject({ disposition: 'started' });
    expect(fs.existsSync(receipt.path)).toBe(true);
    await expect(prompt('again')).rejects.toThrow(/失效/);
  });

  it('blocks writes into a truncated live session before consuming an upload, then allows retry', async () => {
    const { daemon, sessionId, ws, dispatch, before, file } = seed();
    const worker = daemon.pool.ensureWorker(sessionId, ws.path);
    const params = { target: { sessionId }, name: 'log', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    const receipt = await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } }) as AttachmentReceipt;
    const prompt = (operationId: string) => dispatch({
      id: operationId, operationId, method: 'sessions.prompt', params: { sessionId, text: 'read', attachmentIds: [uploadId] }
    });
    const header = before.subarray(0, before.indexOf(10) + 1);
    fs.writeFileSync(file, header);
    await expect(prompt('broken')).rejects.toThrow('SESSION_FILE_CHANGED');
    expect(fs.existsSync(receipt.path)).toBe(false);
    await expect(dispatch({
      id: 'rename', method: 'sessions.rename', params: { sessionId, title: 'new name' }
    })).rejects.toThrow('SESSION_FILE_CHANGED');
    expect(worker.title).toBeUndefined();
    expect(fs.readFileSync(file)).toEqual(header);
    fs.writeFileSync(file, before);
    await expect(prompt('recovered')).resolves.toMatchObject({ disposition: 'started' });
    expect(fs.existsSync(receipt.path)).toBe(true);
    expect(fs.readFileSync(file).subarray(0, before.length)).toEqual(before);
  });

  it('checks a new chat attachment before allocating a Pi slot or writing the session', async () => {
    const { daemon, ws, dispatch, indexer } = setupHost();
    const params = { target: { workspaceId: ws.id }, name: 'check', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } });
    const open = vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(new Error('File unavailable'));
    const create = vi.spyOn(indexer, 'createSessionFile');
    await expect(dispatch({
      id: 'c', method: 'sessions.create', params: { workspaceId: ws.id, prompt: 'read', attachmentIds: [uploadId] }
    })).rejects.toThrow(/附件/);
    expect(open).toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(daemon.pool.activeWorkerCount).toBe(0);
  });

  it('cleans abandoned uploads from all devices only after successful removal of the target', async () => {
    const { daemon, sessionId, ws, dispatch, file } = seed();
    const start = async (target: { sessionId: string } | { workspaceId: string }) =>
      await daemon['dispatchRpc']({
        id: 'b', method: 'attachments.begin',
        params: { target, name: 'draft', size: 0, sha256: sha256Hex(new Uint8Array()) }
      }, 'other') as { uploadId: string };
    const upload = await start({ sessionId });
    const draft = await start({ workspaceId: ws.id });
    const finish = (params: { uploadId: string }) =>
      daemon['dispatchRpc']({ id: 'f', method: 'attachments.finish', params }, 'other');
    const remove = () => dispatch({ id: 'd', method: 'sessions.delete', params: { sessionId } });
    const duplicate = file + '.copy.jsonl';
    fs.copyFileSync(file, duplicate);
    await expect(remove()).rejects.toThrow(/CONFLICT/);
    await expect(finish(upload)).resolves.toMatchObject({ uploadId: upload.uploadId });
    fs.unlinkSync(duplicate);
    await expect(remove()).resolves.toMatchObject({ deleted: true });
    await expect(finish(upload)).rejects.toThrow(/失效/);
    await expect(finish(draft)).resolves.toMatchObject({ uploadId: draft.uploadId });
    await dispatch({ id: 'w', method: 'workspaces.remove', params: { id: ws.id } });
    await expect(finish(draft)).rejects.toThrow(/失效/);
    expect(fs.readdirSync(daemon['attachments'].root)).toEqual([]);
  });

  it('allows reads but prevents a conflicting write during attachment verification', async () => {
    const { sessionId, dispatch, rewind } = seed();
    const params = { target: { sessionId }, name: 'data', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } });
    const prompt = (ids?: string[]) => dispatch({
      id: 'send', method: 'sessions.prompt', params: { sessionId, text: 'read', attachmentIds: ids }
    });
    const sending = prompt([uploadId]);
    await expect(rewind({ entryId: 'two' })).rejects.toThrow(/SESSION_BUSY/);
    await expect(prompt()).rejects.toThrow(/SESSION_BUSY/);
    await expect(dispatch({ id: 'del', method: 'sessions.delete', params: { sessionId } })).rejects.toThrow(/SESSION_BUSY/);
    await dispatch({ id: 'view', method: 'sessions.get', params: { sessionId } });
    await sending;
    await expect(prompt([uploadId])).rejects.toThrow(/失效/);
  });

  it('honors stop immediately after an attachment prompt and keeps the verified upload retryable', async () => {
    const { daemon, sessionId, dispatch, file, before } = seed();
    const params = { target: { sessionId }, name: 'data', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    const receipt = await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } }) as AttachmentReceipt;
    const prompt = (operationId: string) => dispatch({
      id: operationId, operationId, method: 'sessions.prompt', params: { sessionId, text: 'read', attachmentIds: [uploadId] }
    });
    const [sent, stop] = await Promise.allSettled([
      prompt('first'), dispatch({ id: 'stop', method: 'sessions.abort', params: { sessionId } })
    ]);
    expect(stop).toMatchObject({ status: 'fulfilled', value: { aborted: true } });
    expect(sent).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('ATTACHMENTS_ABORTED') } });
    expect(daemon.pool.activeWorkerCount).toBe(0);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.existsSync(receipt.path)).toBe(false);
    await expect(prompt('first')).rejects.toThrow('ATTACHMENTS_ABORTED');
    await expect(prompt('retry')).resolves.toMatchObject({ disposition: 'started' });
    expect(fs.existsSync(receipt.path)).toBe(true);
  });

  it('does not consume an upload if its session becomes ambiguous during verification', async () => {
    const { sessionId, dispatch, file, before } = seed();
    const params = { target: { sessionId }, name: 'data', size: 0, sha256: sha256Hex(new Uint8Array()) };
    const { uploadId } = await dispatch({ id: 'b', method: 'attachments.begin', params }) as AttachmentReceipt;
    const receipt = await dispatch({ id: 'f', method: 'attachments.finish', params: { uploadId } }) as AttachmentReceipt;
    const prompt = () => dispatch({
      id: 'send', method: 'sessions.prompt', params: { sessionId, text: 'read', attachmentIds: [uploadId] }
    });
    const pending = prompt();
    const duplicate = file + '.backup.jsonl';
    fs.copyFileSync(file, duplicate);
    await expect(pending).rejects.toThrow('SESSION_ID_CONFLICT');
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readFileSync(duplicate)).toEqual(before);
    expect(fs.existsSync(receipt.path)).toBe(false);
    fs.unlinkSync(duplicate);
    await expect(prompt()).resolves.toMatchObject({ disposition: 'started' });
  });

  it('rejects stale ids, positions and ambiguous matches before touching a running worker', async () => {
    const { daemon, sessionId, ws, before, file, row, rewind } = seed();
    daemon.pool.ensureWorker(sessionId, ws.path);
    await expect(rewind({ entryId: 'two', expectedText: '重复' })).rejects.toThrow(/SESSION_CHANGED/);
    await expect(rewind({ userIndexFromEnd: 1, expectedText: '重复' })).rejects.toThrow(/REWIND_ENTRY_NOT_FOUND/);
    await expect(rewind({ userIndexFromEnd: -1 })).rejects.toThrow(/INVALID_TURN_INDEX/);
    await expect(rewind({ userIndexFromEnd: 0, expectedText: '重复', expectedUserTurns: 2 })).rejects.toThrow(/SESSION_CHANGED/);
    expect(fs.readFileSync(file)).toEqual(before);
    fs.appendFileSync(file, row('one', '重复'));
    await expect(rewind({ entryId: 'one' })).rejects.toThrow(/AMBIGUOUS_ENTRY_ID/);
    expect(daemon.pool.hasWorker(sessionId)).toBe(true);
  });

  it('leaves an identical previous prompt untouched when the newest copy is only optimistic', async () => {
    const { before, file, rewind } = seed();
    await expect(rewind({ userIndexFromEnd: 0, expectedText: '重复', expectedUserTurns: 4 }))
      .resolves.toMatchObject({ ok: true, inMemoryOnly: true, remainingTurns: 3 });
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it('does not commit a stale prefix when the file is appended during shutdown or fsync', () => {
    const { sessionId, file, indexer, before, row } = seed();
    const change = row('four', 'appended');
    const apply = indexer.prepareRewind(sessionId, { entryId: 'two' });
    fs.appendFileSync(file, change);
    expect(apply).toThrow(/SESSION_CHANGED/);
    const sync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(fd => {
      sync(fd);
      fs.appendFileSync(file, change);
    });
    expect(() => indexer.rewindSessionFile(sessionId, { entryId: 'two' })).toThrow(/SESSION_CHANGED/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before.toString() + change + change);
    expect(fs.readdirSync(path.dirname(file)).filter(n => n.includes('.rewind.'))).toEqual([]);
  });

  it('fails closed on an early EOF or zero-byte write and preserves private file permissions', () => {
    const { sessionId, file, indexer, before } = seed();
    fs.chmodSync(file, 0o600);
    const apply = indexer.prepareRewind(sessionId, { entryId: 'two' });
    const read = vi.spyOn(fs, 'readSync').mockReturnValueOnce(0);
    expect(apply).toThrow(/REWIND_SHORT_READ/);
    read.mockRestore();
    const write = vi.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
    expect(apply).toThrow(/REWIND_SHORT_WRITE/);
    write.mockRestore();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readdirSync(path.dirname(file)).filter(n => n.includes('.rewind.'))).toEqual([]);
    expect(apply()).toMatchObject({ rewound: true, remainingTurns: 1 });
    expect(fs.readFileSync(file, 'utf8')).toBe(before.toString().split('\n').slice(0, 2).join('\n') + '\n');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('looks up a known user turn without decoding the entire indexed session', () => {
    const { sessionId, file, row, indexer } = seed();
    fs.appendFileSync(file, row('huge', 'x'.repeat(2 * 1024 * 1024)) + row('end', 'done'));
    indexer.listSessions([], new Set());
    const reads = vi.spyOn(fs, 'readSync');
    expect(indexer.findUserMessageEntry(sessionId, { entryId: 'end' })).toMatchObject({ text: 'done', userIndex: 4 });
    expect(reads.mock.results.reduce((sum, result) => sum + Number(result.value), 0)).toBeLessThan(32 * 1024);
  });

  it('blocks concurrent changes and never treats a stop timeout as permission to rewrite the file', async () => {
    const { daemon, ws, sessionId, file, before, rewind, dispatch } = seed();
    const worker = daemon.pool.ensureWorker(sessionId, ws.path);
    const proc = Object.assign(new EventEmitter(), {
      exitCode: null, signalCode: null, stdin: { end: vi.fn() }, kill: vi.fn()
    });
    worker.proc = proc as unknown as NonNullable<typeof worker.proc>;
    const stop = daemon.pool.stopWorkerAndWait.bind(daemon.pool);
    vi.spyOn(daemon.pool, 'stopWorkerAndWait').mockImplementation(id => stop(id, 30));
    const pending = rewind({ entryId: 'two' });
    await expect(rewind({ entryId: 'one' })).rejects.toThrow(/SESSION_BUSY/);
    await expect(dispatch({ id: 'del', method: 'sessions.delete', params: { sessionId } })).rejects.toThrow(/SESSION_BUSY/);
    await expect(pending).rejects.toThrow(/PI_STOP_TIMEOUT/);
    expect(daemon.pool.busyWorkerCount).toBe(1);
    expect(() => daemon.pool.ensureWorker(sessionId, ws.path)).toThrow(/SESSION_BUSY/);
    expect(fs.readFileSync(file)).toEqual(before);
    proc.emit('exit');
    await Promise.resolve();
    await Promise.resolve();
    expect(daemon.pool.busyWorkerCount).toBe(0);
    expect(fs.readFileSync(file)).toEqual(before);
    await expect(rewind({ entryId: 'two' })).resolves.toMatchObject({ ok: true, remainingTurns: 1 });
  });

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
    const source = indexer.createSessionFile('sess-fork-idx', ws.path);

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
        return { sessionId: 'sess-fork-new', sessionFile: path.join(path.dirname(source), 'sess-fork-new.jsonl') };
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
