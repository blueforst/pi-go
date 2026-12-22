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

describe('R11 (Host): extension UI dialog responses preserve original ID, format by kind, and settle once', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('forwards select/confirm/input/editor dialogs, ignores notify, writes exact original ID without pendingRpc leak, and handles single-use response', async () => {
    const cfgDir = makeTempDir('pigo-r11-cfg-');
    const agentDir = makeTempDir('pigo-r11-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-r11-ws-');
    const stubPi = path.join(cfgDir, 'stub-pi-ui.mjs');
    const receivedLog = path.join(cfgDir, 'received.jsonl');
    fs.mkdirSync(sessDir, { recursive: true });

    // Stub Pi that emits notify (fire-and-forget) + select, confirm, input, editor dialogs and logs every stdin line
    fs.writeFileSync(
      stubPi,
      `#!/usr/bin/env node
import fs from 'node:fs';
const logPath = ${JSON.stringify(receivedLog)};
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    fs.appendFileSync(logPath, line + '\\n');
    const msg = JSON.parse(line);
    if (msg.type === 'trigger_dialogs') {
      emit({ type: 'extension_ui_request', id: 'n-1', method: 'notify', message: 'FYI only', notifyType: 'info' });
      emit({ type: 'extension_ui_request', id: 'q-select', method: 'select', title: 'Pick', options: ['Allow', 'Block'] });
      emit({ type: 'extension_ui_request', id: 'q-confirm', method: 'confirm', title: 'Sure?', message: 'Proceed?' });
      emit({ type: 'extension_ui_request', id: 'q-input', method: 'input', title: 'Name', placeholder: 'abc' });
      emit({ type: 'extension_ui_request', id: 'q-editor', method: 'editor', title: 'Edit', prefill: 'hi' });
      emit({ type: 'response', id: msg.id, success: true, data: { ok: true } });
    }
  }
});
`,
      { mode: 0o755 }
    );

    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    store.loadOrCreateConfig({ piCommand: stubPi });
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);
    indexer.createSessionFile('sess-ui', ws.path);

    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer,
      forceMockPi: false
    });
    cleanups.push(() => void daemon.stop());

    const broadcasts: Array<Record<string, unknown>> = [];
    vi.spyOn(daemon as unknown as { broadcastToPeers: (m: unknown) => void }, 'broadcastToPeers').mockImplementation(
      (m) => {
        broadcasts.push(m as Record<string, unknown>);
      }
    );

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    // Trigger stub Pi to emit 1 notify + 4 dialogs
    await daemon.pool.sendRpc('sess-ui', ws.path, { type: 'trigger_dialogs' });
    await new Promise((r) => setTimeout(r, 50));

    // Only the 4 interactive dialogs (NOT notify) should be broadcast as extension_ui_request
    const uiReqs = broadcasts.filter((b) => b.type === 'extension_ui_request');
    expect(uiReqs.map((u) => [u.requestId, u.kind])).toEqual([
      ['q-select', 'select'],
      ['q-confirm', 'confirm'],
      ['q-input', 'input'],
      ['q-editor', 'editor']
    ]);

    // Respond to all 4 dialogs
    const rSelect = await dispatch({
      id: '1',
      method: 'extensionUi.respond',
      params: { sessionId: 'sess-ui', requestId: 'q-select', value: 'Allow' }
    });
    const rConfirm = await dispatch({
      id: '2',
      method: 'extensionUi.respond',
      params: { sessionId: 'sess-ui', requestId: 'q-confirm', confirmed: true }
    });
    const rInput = await dispatch({
      id: '3',
      method: 'extensionUi.respond',
      params: { sessionId: 'sess-ui', requestId: 'q-input', value: 'alice' }
    });
    const rEditor = await dispatch({
      id: '4',
      method: 'extensionUi.respond',
      params: { sessionId: 'sess-ui', requestId: 'q-editor', cancelled: true }
    });
    // Duplicate response from a second client for q-select must be ignored (only takes effect once!)
    const rSelectDup = (await dispatch({
      id: '5',
      method: 'extensionUi.respond',
      params: { sessionId: 'sess-ui', requestId: 'q-select', value: 'Block' }
    })) as { handled?: boolean; alreadyResolved?: boolean };

    expect(rSelect).toMatchObject({ handled: true });
    expect(rConfirm).toMatchObject({ handled: true });
    expect(rInput).toMatchObject({ handled: true });
    expect(rEditor).toMatchObject({ handled: true });
    expect(rSelectDup).toMatchObject({ handled: false, alreadyResolved: true });

    await new Promise((r) => setTimeout(r, 50));

    // Verify exact stdin lines received by Pi: original IDs preserved, NO rpc-* IDs, NO pendingRpc entries left
    const worker = daemon.pool.ensureWorker('sess-ui', ws.path);
    expect(worker.pendingRpc.size).toBe(0);

    const written = fs
      .readFileSync(receivedLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((m) => m.type === 'extension_ui_response');

    expect(written).toEqual([
      { type: 'extension_ui_response', id: 'q-select', value: 'Allow' },
      { type: 'extension_ui_response', id: 'q-confirm', confirmed: true },
      { type: 'extension_ui_response', id: 'q-input', value: 'alice' },
      { type: 'extension_ui_response', id: 'q-editor', cancelled: true }
    ]);

    // ui_request_resolved should be broadcast once per resolved dialog
    const resolvedIds = broadcasts
      .filter((b) => b.type === 'ui_request_resolved')
      .map((b) => b.requestId);
    expect(resolvedIds).toEqual(['q-select', 'q-confirm', 'q-input', 'q-editor']);
  });

  it('E1: extensionUi.list exposes full active pending dialogs across reconnects and excludes answered/deleted ones', async () => {
    const cfgDir = makeTempDir('pigo-e1-cfg-');
    const agentDir = makeTempDir('pigo-e1-agent-');
    const sessDir = path.join(agentDir, 'sessions');
    const wsDir = makeTempDir('pigo-e1-ws-');
    fs.mkdirSync(sessDir, { recursive: true });
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    store.loadOrCreateConfig({ maxConcurrentWorkers: 1 });
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);
    indexer.createSessionFile('sess-e1', ws.path);

    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer,
      forceMockPi: true
    });
    cleanups.push(() => void daemon.stop());

    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    const w = daemon.pool.ensureWorker('sess-e1', ws.path);
    (daemon.pool as unknown as { handleWorkerLine: (worker: unknown, line: string) => void }).handleWorkerLine(
      w,
      JSON.stringify({
        type: 'extension_ui_request',
        id: 'confirm-no-timeout',
        method: 'confirm',
        title: 'Deploy?',
        message: 'Confirm action'
      })
    );

    // Reconnecting client fetches extensionUi.list -> gets full dialog payload
    const listed = (await dispatch({ id: 'l1', method: 'extensionUi.list', params: {} })) as {
      requests: Array<{ sessionId: string; requestId: string; kind: string; payload: Record<string, unknown> }>;
    };
    expect(listed.requests).toHaveLength(1);
    expect(listed.requests[0]).toMatchObject({
      sessionId: 'sess-e1',
      requestId: 'confirm-no-timeout',
      kind: 'confirm',
      payload: { title: 'Deploy?', message: 'Confirm action' }
    });

    // Pool capacity=1 is still protected while waiting
    await expect(
      dispatch({ id: 'c2', method: 'sessions.create', params: { workspaceId: ws.id, prompt: 'blocked' } })
    ).rejects.toThrow(/WORKER_POOL_BUSY/i);

    // Answering via extensionUi.respond settles once, removes from extensionUi.list, and frees capacity
    await expect(
      dispatch({
        id: 'r1',
        method: 'extensionUi.respond',
        params: { sessionId: 'sess-e1', requestId: 'confirm-no-timeout', confirmed: true }
      })
    ).resolves.toMatchObject({ handled: true });

    const listedAfter = (await dispatch({ id: 'l2', method: 'extensionUi.list', params: {} })) as {
      requests: unknown[];
    };
    expect(listedAfter.requests).toHaveLength(0);

    // Now creating a second session succeeds!
    const created2 = (await dispatch({
      id: 'c3',
      method: 'sessions.create',
      params: { workspaceId: ws.id, prompt: 'now allowed' }
    })) as { sessionId: string };
    expect(created2.sessionId).toBeTruthy();
  });
});
