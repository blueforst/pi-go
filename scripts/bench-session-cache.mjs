// node --expose-gc --import tsx scripts/bench-session-cache.mjs [sessions] [KiB per assistant reply]
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

const count = Number(process.argv[2] || 100);
const kib = Number(process.argv[3] || 32);
assert(Number.isSafeInteger(count) && count > 0);
assert(Number.isSafeInteger(kib) && kib > 0);
assert(global.gc, 'Use --expose-gc to compare live memory');
const { useAppStore: app, liveTransport, DEFAULT_SESSION_TAIL_TURNS: turns } =
  await import('../packages/web/src/store/useAppStore.ts');
const chats = Array.from({ length: count }, (_, i) => ({
  id: 's-' + i, wsId: 'w', group: 'Today', title: 'Session ' + i,
  status: 'idle', model: 'Pi', loaded: false, unread: false, turns: [], queuedMsg: null
}));
let requests = 0;
Object.defineProperty(liveTransport, 'isConnected', { value: true });
liveTransport.rpc = async ({ method, params }) => {
  assert.equal(method, 'sessions.get');
  requests++;
  const entries = [];
  for (let i = 0; i < turns; i++) {
    const unique = params.sessionId + '-' + i;
    // Independent flat strings like a decoded network response, not ropes sharing one body.
    const content = Buffer.from(unique.padEnd(1024 * kib, 'x')).toString();
    entries.push({ type: 'message', id: unique, message: { role: 'user', content: 'Question ' + unique } },
      { type: 'message', message: { role: 'assistant', content } });
  }
  return { entries, mode: 'snapshot', totalTurns: turns };
};
app.setState({
  activeChatId: null, activeHostId: 'h', connectedHostId: 'h',
  hosts: [{ id: 'h', name: 'Bench', status: 'online', chats, workspaces: [] }]
});
const heapMiB = () => {
  global.gc();
  return process.memoryUsage().heapUsed / 1024 ** 2;
};
const before = heapMiB();
const open = async id => {
  app.getState().selectChat(id);
  await setImmediate();
  const current = app.getState().hosts[0].chats.find(c => c.id === id);
  assert.equal(current.turns.length, turns);
  assert(current.turns.at(-1).reply.startsWith(id + '-' + (turns - 1)));
};
for (const chat of chats) await open(chat.id);
const after = heapMiB();
const retained = app.getState().hosts[0].chats.filter(c => c.loaded);
const retainedChars = retained.reduce((n, c) => n + c.turns.reduce((t, turn) => t + turn.reply.length, 0), 0);
if (chats.length > 1) await open(chats.at(-2).id);
const hotReads = requests - count;
await open(chats[0].id);
console.log(JSON.stringify({
  count, turns, kib, retained: retained.length,
  retainedReplyMiChars: +(retainedChars / 1024 ** 2).toFixed(2),
  heapGrowthMiB: +(after - before).toFixed(2), hotReads, totalRequests: requests
}));

// Measure only event dispatch + the sidebar selector, not Markdown or browser
// layout. Explicit flushes keep the workload identical across machines.
const { flushPendingStreamDeltas } = await import('../packages/web/src/store/useAppStore.ts');
const { createSidebarSelector } = await import('../packages/web/src/store/sessionSelectors.ts');
const library = Array.from({ length: 10000 }, (_, i) => ({ ...chats[0], id: 'test-' + i, turns: [] }));
const target = library.at(-1);
target.loaded = true;
target.status = 'running';
target.turns = [{ id: 't', userText: 'input', steps: [], reply: '', stats: '', changedFiles: [] }];
app.setState({ activeChatId: target.id, hosts: [{ ...app.getState().hosts[0], chats: library }] });
const selector = createSidebarSelector();
const previous = selector(app.getState());
let commits = 0;
const unsubscribe = app.subscribe(s => {
  assert.equal(selector(s), previous);
  commits++;
});
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
const handle = app.getState().handleLiveHostEvent;
const start = performance.now();
for (let frame = 0; frame < 100; frame++) {
  for (let i = 1; i <= 40; i++) {
    handle({ type: 'session_event', sessionId: target.id, seq: frame * 40 + i, streamId: 'worker',
      event: { type: 'message_delta', delta: 'test' } });
  }
  flushPendingStreamDeltas();
}
const dispatchMs = +(performance.now() - start).toFixed(2);
unsubscribe();
const streamed = app.getState().hosts[0].chats.at(-1);
assert.equal(streamed.turns[0].reply, 'test'.repeat(4000));
assert.equal(streamed.lastEventSeq, 4000);
assert.equal(commits, 100);
console.log(JSON.stringify({ library: library.length, deltas: 4000, commits, dispatchMs }));
