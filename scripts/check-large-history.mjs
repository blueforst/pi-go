// Reproduce cold reconnect and statistics reads on the same temporary Host.
// Run after pnpm build. No Pi installation, network access or model required.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setImmediate as tick } from 'node:timers/promises';
import { HostStore, PiConfigManager, PiGoHostDaemon, ReadOnlySessionIndexer } from '../packages/host/dist/index.js';

const large = process.argv.includes('--large');
const files = large ? 180 : 40;
const turns = large ? 450 : 250;
const root = mkdtempSync(join(tmpdir(), 'pi-go-large-'));
const cwd = join(root, 'repo');
const agent = join(root, 'agent');
const started = Date.now();
const stamp = new Date(started).toISOString();
const filler = 'x'.repeat(large ? 2400 : 720);
const probe = monitorEventLoopDelay({ resolution: 5 });
let host;
try {
  mkdirSync(cwd);
  const store = new HostStore(join(root, 'config'));
  store.loadOrCreateConfig({ listenHost: '127.0.0.1', listenPort: 0 });
  store.addWorkspace(cwd);
  const indexer = new ReadOnlySessionIndexer(join(agent, 'sessions'));
  host = new PiGoHostDaemon({ store, indexer, piConfig: new PiConfigManager(agent), forceMockPi: true });
  const rpc = (method, params = {}) => host.dispatchRpc({ id: method, method, params });
  const model = n => ({
    type: 'message', id: 'a' + n, timestamp: stamp,
    message: {
      role: 'assistant', provider: 'test-' + n % 3, model: 'm' + n % 4, content: filler,
      usage: { input: 25, cacheRead: 50, output: 5, cost: { total: 0.000125 } }
    }
  });
  let first;
  for (let i = 0; i < files; i++) {
    const file = indexer.createSessionFile('test-' + i, cwd);
    first ??= file;
    const lines = [];
    for (let j = 0; j < turns; j++) {
      const n = i * turns + j;
      lines.push(JSON.stringify({ type: 'message', id: 'u' + n, timestamp: stamp,
        message: { role: 'user', content: 'private-' + n } }), JSON.stringify(model(n)));
    }
    appendFileSync(file, lines.join('\n') + '\n');
  }
  probe.enable();
  await tick();
  const t = performance.now();
  const [a, b, report, monthly] = await Promise.all([
    rpc('sessions.list'), rpc('sessions.list'), rpc('host.usage', { range: 'all' }), rpc('host.usage', { range: 30 })
  ]);
  const cold = performance.now() - t;
  assert.deepEqual(a, b);
  assert.equal(a.sessions.length, files);
  assert(a.sessions.every(s => s.messageCount === turns * 2));
  assert.equal(report.turns, files * turns);
  assert.equal(report.totals.totalTokens, files * turns * 80);
  assert.equal(report.totals.requests, files * turns);
  assert(Math.abs(report.totals.totalCost - files * turns * 0.000125) < 1e-8);
  assert.deepEqual(report.totals, monthly.totals);
  assert(!JSON.stringify(report).includes('private-'));
  // A second cold reader models many histories opening without a warm sidebar.
  const fresh = new ReadOnlySessionIndexer(indexer.sessionsRoot);
  const readsAt = performance.now();
  await Promise.all(Array.from({ length: 16 }, async (_, i) => {
    const id = 'test-' + i;
    const [page, summary] = await Promise.all([
      fresh.readSessionPageAsync(id, { tailTurns: 2, compactToolResults: true, maxEntries: 250 }),
      fresh.buildSessionTreeAsync(id, undefined, true)
    ]);
    assert.equal(page.entries.at(-1).id, 'a' + ((i + 1) * turns - 1));
    assert.equal(summary.nodes.length, 0);
    assert.equal(summary.usage.turnCount, turns);
    assert.equal(summary.usage.totalTokens, turns * 80);
    assert(!JSON.stringify(summary).includes('private-'));
  }));
  const readsMs = Math.round(performance.now() - readsAt);
  const tail = indexer.readSessionPage('test-0', { tailTurns: 2 });
  assert.equal(tail.totalTurns, turns);
  assert.equal(tail.entries.at(-1).id, 'a' + (turns - 1));
  appendFileSync(first, JSON.stringify(model(files * turns)) + '\n');
  // Notify the real usage worker as a completed Pi response would.
  host.usageIndex.invalidate();
  const t2 = performance.now();
  const [list, updated] = await Promise.all([rpc('sessions.list'), rpc('host.usage', { range: 'all' })]);
  const refresh = performance.now() - t2;
  assert.equal(updated.totals.totalTokens, report.totals.totalTokens + 80);
  const summary = await rpc('sessions.tree', { sessionId: 'test-0', summaryOnly: true });
  assert.equal(summary.usage.totalTokens, (turns + 1) * 80);
  assert.deepEqual(summary.nodes, []);
  assert.equal(list.sessions.find(s => s.id === 'test-0').messageCount, turns * 2 + 1);
  const verified = await rpc('host.usage', { range: 'all', refresh: true });
  assert.deepEqual(verified.totals, updated.totals);
  assert.deepEqual(verified.models, updated.models);
  assert.deepEqual(verified.diagnostics, updated.diagnostics);
  await tick();
  console.log('PASS', process.platform, files * turns, 'turns, two clients, usage, pagination and append', {
    coldMs: Math.round(cold), readsMs, refreshMs: Math.round(refresh), maxLoopDelayMs: Math.round(probe.max / 1e6)
  });
} finally {
  probe.disable();
  await host?.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
