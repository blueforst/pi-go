// Run after pnpm build. Uses only generated sessions under a temporary directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { ReadOnlySessionIndexer } from '../packages/host/dist/jsonl-indexer.js';
import { HostUsageIndex } from '../packages/host/dist/usage/index.js';

const count = Number(process.argv[2] ?? 3000);
const workspaceCount = Number(process.argv[3] ?? 80);
assert(Number.isSafeInteger(count) && count > 1);
assert(Number.isSafeInteger(workspaceCount) && workspaceCount > 0);
const root = fs.mkdtempSync(path.join(tmpdir(), 'pi-library-'));
const stats = {};
const read = fs.readSync;
function measure(name, fn) {
  let bytes = 0;
  fs.readSync = (...args) => {
    const n = read(...args);
    bytes += n;
    return n;
  };
  const start = performance.now();
  try {
    return fn();
  } finally {
    stats[name] = { ms: Number((performance.now() - start).toFixed(2)), bytes };
    fs.readSync = read;
  }
}

async function measureAsync(name, fn) {
  await setImmediate();
  const start = performance.now();
  let previous = start;
  let maxGapMs = 0;
  const tick = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - previous);
    previous = now;
  };
  const timer = setInterval(tick, 5);
  try {
    return await fn();
  } finally {
    tick();
    clearInterval(timer);
    stats[name] = { ms: Number((previous - start).toFixed(2)), maxGapMs: Number(maxGapMs.toFixed(2)) };
  }
}

try {
  const workspaces = Array.from({ length: workspaceCount }, (_, index) => {
    const dir = path.join(root, 'ws-' + index);
    fs.mkdirSync(dir);
    return { id: 'w-' + index, name: 'Project ' + index, path: dir, createdAt: new Date().toISOString() };
  });
  const target = Math.floor(count / 2);
  const file = n => path.join(workspaces[n % workspaceCount].path, 'timestamped-' + n + '.jsonl');
  const id = n => 'sess-' + n;
  const dump = 'x'.repeat(16384);
  const startTime = Date.now() - count;
  for (let n = 0; n < count; n++) {
    const timestamp = new Date(startTime + n).toISOString();
    const lines = [
      { type: 'session', id: id(n), cwd: workspaces[n % workspaceCount].path, version: 3 },
      { type: 'message', id: 'u1', timestamp, message: { role: 'user', content: 'prompt ' + n } },
      { type: 'message', id: 't1', message: { role: 'toolResult', content: [{ type: 'text', text: dump }] } },
      { type: 'message', id: 'a1', timestamp, message: {
        role: 'assistant', content: 'answer ' + n, usage: { input: 10, output: 20, cacheRead: 8 }
      } }
    ];
    fs.writeFileSync(file(n), lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  }
  const indexer = new ReadOnlySessionIndexer(root);
  const list = () => indexer.listSessions(workspaces, new Set([id(target)]));
  const cold = measure('coldList', list);
  assert.equal(cold.length, count);
  assert.deepEqual(measure('warmList', list), cold);
  const background = new ReadOnlySessionIndexer(root);
  const refresh = async () => {
    const listings = await background.prepareSessionList();
    const running = new Set([id(target)]);
    return listings
      ? background.sessionSummaries(listings, workspaces, running)
      : background.listSessions(workspaces, running);
  };
  assert.deepEqual(await measureAsync('coldRefresh', refresh), cold);
  assert.deepEqual(await measureAsync('warmRefresh', refresh), cold);
  const usage = new HostUsageIndex(root);
  for (const step of ['coldUsage', 'warmUsage']) {
    const report = await measureAsync(step, () => usage.report('all', true));
    assert.equal(report.totals.totalTokens, count * 38);
    assert.equal(report.sessions, count);
    assert.equal(report.turns, count);
  }
  const clients = await measureAsync('fourClients', () => Promise.all(Array.from({ length: 4 }, refresh)));
  for (const sessions of clients) assert.deepEqual(sessions, cold);
  const open = n => {
    const opts = { tailTurns: 1, compactToolResults: true };
    return background.readSessionPageAsync
      ? [background.readSessionPageAsync(id(n), opts), background.buildSessionTreeAsync(id(n))]
      : [background.readSessionPage(id(n), opts), background.buildSessionTree(id(n))];
  };
  const [one, firstTree, two, secondTree] = await measureAsync('openTwo', () =>
    Promise.all([...open(target), ...open(0)]));
  assert.equal(one.entries.at(-1).id, 'a1');
  assert.equal(two.entries.at(-1).id, 'a1');
  assert.equal(firstTree.sessionId, id(target));
  assert.equal(secondTree.sessionId, id(0));
  const page = () => indexer.readSessionPage(id(target), { tailTurns: 1, compactToolResults: true });
  assert.equal(measure('firstPage', page).entries.at(-1).id, 'a1');
  measure('fiveLookups', () => {
    for (let i = 0; i < 5; i++) assert.equal(indexer.findSessionFile(id(target)), file(target));
  });
  fs.appendFileSync(file(target), JSON.stringify({ type: 'message', id: 'u2', timestamp: new Date().toISOString(), message: { role: 'user', content: 'new' } }) + '\n');
  const changed = measure('appendList', list).find(s => s.id === id(target));
  assert.equal(changed.workspaceId, workspaces[target % workspaceCount].id);
  assert.equal(changed.running, true);
  assert.equal(changed.messageCount, 4);
  assert.deepEqual((await measureAsync('appendRefresh', refresh)).find(s => s.id === id(target)), changed);
  assert.equal(measure('appendPage', page).entries.at(-1).id, 'u2');
  usage.invalidate();
  const updated = await measureAsync('appendUsage', () => usage.report('all'));
  assert.equal(updated.turns, count + 1);
  assert.equal(updated.totals.totalTokens, count * 38);
  const reopen = n => background.withSessionLookup(id(n), () => {
    assert.equal(background.resolveSessionFile(id(n)).match.cwd, path.dirname(file(n)));
    assert.equal(background.findSessionFile(id(n)), file(n));
  });
  await measureAsync('concurrentOpen', () => Promise.all([0, target, count - 1].map(reopen)));
  const extra = Array.from({ length: 8 }, (_, i) => 'new-session-' + i);
  await measureAsync('concurrentCreate', () => Promise.all(extra.map(sid =>
    background.withSessionLookup(sid, () => background.createSessionFile(sid, root)))));
  await measureAsync('concurrentDelete', () => Promise.all(extra.map(sid =>
    background.withSessionLookup(sid, () => assert.equal(background.deleteSessionFile(sid), true)))));
  fs.copyFileSync(file(target), path.join(root, 'duplicate.jsonl'));
  assert.equal(indexer.resolveSessionFile(id(target)).status, 'conflict');
  assert.equal(await background.withSessionLookup(id(target),
    () => background.resolveSessionFile(id(target)).status), 'conflict');
  console.log(JSON.stringify({ count, workspaceCount, stats, peakRssMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
} finally {
  fs.rmSync(root, { force: true, recursive: true });
}
