// Run after pnpm build. No model, network, or user sessions involved.
import { mkdtempSync, openSync, closeSync, writeSync, rmSync, statSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadOnlySessionIndexer, SessionPool } from '../packages/host/dist/index.js';
import assert from 'node:assert/strict';

const root = mkdtempSync(join(tmpdir(), 'pi-long-'));
const indexer = new ReadOnlySessionIndexer(root);
const turns = Number(process.argv[2] || 2500);
const id = 'bench';
const timings = {};
function time(name, fn) {
  const start = performance.now();
  const result = fn();
  timings[name] = +(performance.now() - start).toFixed(2);
  return result;
}
try {
  assert(Number.isInteger(turns) && turns >= 240);
  const file = join(root, id + '.jsonl');
  const fd = openSync(file, 'w');
  try {
    const write = (entry) => writeSync(fd, JSON.stringify(entry) + '\n');
    write({ type: 'session', id, cwd: root, version: 3 });
    const dump = 'x'.repeat(32 * 1024);
    for (let i = 1; i <= turns; i++) {
      write({ type: 'message', id: 'u' + i, message: { role: 'user', content: 'prompt ' + i } });
      write({
        type: 'message',
        id: 't' + i,
        parentId: 'u' + i,
        message: { role: 'toolResult', content: [{ type: 'text', text: dump }] }
      });
      write({
        type: 'message',
        id: 'a' + i,
        parentId: 't' + i,
        message: { role: 'assistant', content: 'answer ' + i, usage: { input: 100, output: 30 } }
      });
    }
  } finally {
    closeSync(fd);
  }
  const mib = +(statSync(file).size / 2 ** 20).toFixed(1);
  const list = () => indexer.listSessions([], new Set());
  assert.equal(time('list', list)[0].messageCount, turns * 3);
  const get = (beforeEntryIndex) =>
    indexer.readSessionPage(id, { tailTurns: 40, beforeEntryIndex, compactToolResults: true });
  let page = time('tail', () => get());
  assert.equal(page.entries.at(-1).id, 'a' + turns);
  time('older5', () => {
    for (let i = 1; i <= 5; i++) {
      page = get(page.startEntryIndex);
      assert.equal(page.entries.at(-1).id, 'a' + (turns - 40 * i));
    }
  });
  const tree = time('tree', () => indexer.buildSessionTree(id));
  assert.equal(tree.usage.totalTokens, turns * 130);
  appendFileSync(
    file,
    JSON.stringify({ type: 'message', id: 'new', message: { role: 'user', content: 'new' } }) + '\n'
  );
  time('appendAndRead', () => {
    assert.equal(list()[0].messageCount, turns * 3 + 1);
    assert.equal(get().totalTurns, turns + 1);
  });
  const tree2 = time('treeAfterAppend', () => indexer.buildSessionTree(id));
  assert.equal(tree2.usage.turnCount, turns + 1);

  // The Pi RPC message_update contains the growing message twice, alongside the delta.
  let eventBytes = 0;
  let lifecycleBytes = 0;
  let measuringLifecycle = false;
  const pool = new SessionPool({
    indexer,
    forceMock: true,
    onEvent: (_, e) => {
      const sz = Buffer.byteLength(JSON.stringify(e.event));
      if (measuringLifecycle) lifecycleBytes += sz;
      else eventBytes += sz;
    }
  });
  const worker = pool.ensureWorker(id, root);
  const delta = '0123456789abcdef';
  time('stream', () => {
    for (let i = 1; i <= 2000; i++) {
      const message = { role: 'assistant', content: [{ type: 'text', text: delta.repeat(i) }] };
      pool.handleWorkerLine(
        worker,
        JSON.stringify({
          type: 'message_update',
          message,
          assistantMessageEvent: { type: 'text_delta', delta, contentIndex: 0, partial: message }
        })
      );
    }
  });
  const replay = pool.replay(id, 0);
  assert.equal(replay.mode, 'delta');
  assert.equal(replay.events.map((e) => e.event.assistantMessageEvent.delta).join(''), delta.repeat(2000));

  measuringLifecycle = true;
  const big = 'X'.repeat(128 * 1024);
  for (const ev of [
    { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'write', args: { path: 'a.txt', content: big } },
    { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'write', isError: false, result: { content: [{ type: 'text', text: big }] } },
    { type: 'turn_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { content: big } }] }, toolResults: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: big }] }] },
    { type: 'agent_end', messages: [{ role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: big }] }, { role: 'assistant', stopReason: 'stop', usage: { input: 100, output: 30 }, content: [{ type: 'text', text: big }] }] }
  ]) {
    pool.handleWorkerLine(worker, JSON.stringify(ev));
  }
  pool.stopAll();

  // Each progress event repeats its arguments and cumulative output.
  let progressBytes = 0;
  let largestProgress = 0;
  const streamingTools = new SessionPool({
    indexer, forceMock: true, onEvent: (_, e) => {
      const bytes = Buffer.byteLength(JSON.stringify(e.event));
      progressBytes += bytes;
      largestProgress = Math.max(largestProgress, bytes);
    }
  });
  const toolWorker = streamingTools.ensureWorker(id, root);
  const feed = event => streamingTools.handleWorkerLine(toolWorker, JSON.stringify({
    toolCallId: 'example-very-long-id-0123456789', toolName: 'bash', ...event
  }));
  time('toolProgress', () => {
    for (let i = 1; i <= 256; i++) {
      const text = ('stdout ' + i + ' ').padEnd(i * 1024, 'x');
      feed({ type: 'tool_execution_update', args: { command: 'x'.repeat(8192) },
        partialResult: { content: [{ type: 'text', text }], details: { diff: text } } });
    }
    const text = 'end of output'.padEnd(1024 ** 2, 'X');
    const message = { role: 'toolResult', toolCallId: 'example-very-long-id-0123456789',
      content: [{ type: 'text', text }], details: { diff: text, metadata: { nested: text } } };
    feed({ type: 'message_end', message });
    feed({ type: 'tool_execution_end', isError: false, result: message });
  });
  const progressReplay = streamingTools.replay(id, 0).mode;
  streamingTools.stopAll();

  // Heavy multi-step Agent workload: 200 turns x 20 tool steps = 4,000 agent steps
  const agentId = 'bench-agent';
  const agentFile = join(root, agentId + '.jsonl');
  const afd = openSync(agentFile, 'w');
  const agentTurns = 200;
  const stepsPerTurn = 20;
  try {
    const writeA = (entry) => writeSync(afd, JSON.stringify(entry) + '\n');
    writeA({ type: 'session', id: agentId, cwd: root, version: 3 });
    const toolOut = 'y'.repeat(8 * 1024);
    for (let t = 1; t <= agentTurns; t++) {
      writeA({ type: 'message', id: 'au' + t, message: { role: 'user', content: 'agent task ' + t } });
      for (let s = 1; s <= stepsPerTurn; s++) {
        writeA({
          type: 'message',
          id: `atc-${t}-${s}`,
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: `c-${t}-${s}`, name: 'read', arguments: { path: `src/f${s}.ts` } }]
          }
        });
        writeA({
          type: 'message',
          id: `atr-${t}-${s}`,
          message: { role: 'toolResult', toolCallId: `c-${t}-${s}`, content: [{ type: 'text', text: toolOut }] }
        });
      }
      writeA({ type: 'message', id: 'aa' + t, message: { role: 'assistant', content: 'done ' + t } });
    }
  } finally {
    closeSync(afd);
  }
  const agentMib = +(statSync(agentFile).size / 2 ** 20).toFixed(1);
  let aPage = time('agentTail240', () =>
    indexer.readSessionPage(agentId, { tailTurns: 40, maxEntries: 240, compactToolResults: true })
  );
  assert(aPage.entries.length <= 240);
  assert.equal(aPage.hasNewer, false);
  time('agentOlder5', () => {
    for (let i = 0; i < 5; i++) {
      aPage = indexer.readSessionPage(agentId, {
        tailTurns: 40,
        maxEntries: 240,
        beforeEntryIndex: aPage.startEntryIndex,
        compactToolResults: true
      });
      assert(aPage.entries.length <= 240);
    }
  });
  let fwdCursor = aPage.endEntryIndex;
  time('agentNewer5', () => {
    for (let i = 0; i < 5; i++) {
      const fPage = indexer.readSessionPage(agentId, {
        tailTurns: 40,
        maxEntries: 240,
        afterEntryIndex: fwdCursor,
        compactToolResults: true
      });
      assert(fPage.entries.length <= 240);
      fwdCursor = fPage.endEntryIndex;
    }
  });
  assert.equal(fwdCursor, aPage.totalEntries);

  console.log(
    JSON.stringify({
      turns,
      mib,
      agentSteps: agentTurns * stepsPerTurn,
      agentMib,
      ms: timings,
      eventBytes,
      lifecycleBytes,
      progressBytes, largestProgress, progressReplay,
      peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024)
    })
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}

