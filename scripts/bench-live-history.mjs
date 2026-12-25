// After pnpm build: node --expose-gc --import tsx scripts/bench-live-history.mjs [turns] [KiB]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { ReadOnlySessionIndexer } from '../packages/host/dist/jsonl-indexer.js';
import { useAppStore as app, liveTransport as wire } from '../packages/web/src/store/useAppStore.ts';

const count = Number(process.argv[2] ?? 400);
const kib = Number(process.argv[3] ?? 128);
assert(Number.isSafeInteger(count) && count > 1);
assert(Number.isSafeInteger(kib) && kib > 0);
assert(global.gc, 'Use --expose-gc to compare live memory');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-live-bench-'));
try {
  const indexer = new ReadOnlySessionIndexer(dir);
  const sessionId = 'live';
  const file = indexer.createSessionFile(sessionId, dir);
  const initial = {
    id: sessionId, wsId: 'w', title: 'bench', group: 'today', status: 'idle', unread: false,
    model: 'Pi', turns: [], loaded: true, totalTurns: 0, queuedMsg: null
  };
  app.setState({
    activeHostId: 'h', connectedHostId: 'h', activeChatId: sessionId,
    hosts: [{ id: 'h', name: 'host', status: 'online', workspaces: [], chats: [initial] }]
  });
  const chat = () => app.getState().hosts[0].chats[0];
  const heap = () => {
    global.gc();
    return process.memoryUsage().heapUsed / 1024 ** 2;
  };
  let seq = 0;
  let writes = 0;
  let checks = 0;
  let checkBytes = 0;
  Object.defineProperty(wire, 'isConnected', { value: true });
  // Use the real JSONL index and web store. Only the connection and Pi generation are simulated.
  wire.rpc = async ({ method, params }) => {
    if (method === 'sessions.prompt') {
      assert.equal(params.text, 'question ' + writes++);
      return { ok: true };
    }
    assert.equal(method, 'sessions.get');
    const page = indexer.readSessionPage(sessionId, params);
    if (params.rangesOnly) {
      checks++;
      assert.equal(page.entries.length, 0);
      checkBytes += Buffer.byteLength(JSON.stringify(page));
    }
    return { ...page, running: false, maxSeq: seq };
  };
  const event = event => app.getState().handleLiveHostEvent({
    type: 'session_event', sessionId, seq: ++seq, streamId: 'worker-1', event
  });
  let peak = 0;
  const start = heap();
  for (let i = 0; i < count; i++) {
    const prompt = 'question ' + i;
    const reply = Buffer.from(('reply ' + i).padEnd(kib * 1024, 'x')).toString();
    assert(app.getState().sendMessageOrCommand(prompt));
    event({ type: 'message_delta', delta: reply });
    fs.appendFileSync(file, [
      JSON.stringify({ type: 'message', id: 'u' + i, message: { role: 'user', content: prompt } }),
      JSON.stringify({ type: 'message', id: 'a' + i, message: { role: 'assistant', content: reply } }),
      ''
    ].join('\n'));
    event({ type: 'agent_end' });
    await setImmediate();
    assert.equal(chat().turns.at(-1).userText, prompt);
    assert.equal(chat().turns.at(-1).reply, reply);
    peak = Math.max(peak, chat().turns.length);
  }
  const heapGrowthMiB = +(heap() - start).toFixed(2);
  const retained = chat().turns.length;
  let olderPages = 0;
  while (chat().hasOlderTurns) {
    assert(++olderPages <= count);
    const first = Number(chat().turns[0].userText.split(' ')[1]);
    await app.getState().loadOlderTurns(sessionId);
    const labels = chat().turns.map(t => Number(t.userText.split(' ')[1]));
    assert(labels[0] < first && labels.at(-1) >= first);
    assert(labels.every((j, k) => !k || j === labels[k - 1] + 1));
  }
  assert.equal(chat().turns[0].userText, 'question 0');
  let newerPages = 0;
  while (chat().hasNewerTurns) {
    assert(++newerPages <= count);
    const last = Number(chat().turns.at(-1).userText.split(' ')[1]);
    await app.getState().loadNewerTurns(sessionId);
    const labels = chat().turns.map(t => Number(t.userText.split(' ')[1]));
    assert(labels.at(-1) > last && labels[0] <= last);
    assert(labels.every((j, k) => !k || j === labels[k - 1] + 1));
  }
  assert.equal(chat().turns.at(-1).userText, 'question ' + (count - 1));
  console.log(JSON.stringify({ count, kib, writes, checks, checkBytes, peak, retained, heapGrowthMiB, olderPages, newerPages }));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
