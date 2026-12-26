// After pnpm build: node scripts/check-pi-recovery.mjs
// Exercise the installed Pi CLI against a disposable, local streaming endpoint.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { PiRuntimeManager, ReadOnlySessionIndexer, SessionPool } from '../packages/host/dist/index.js';

const root = mkdtempSync(join(tmpdir(), 'pigo-recovery-'));
const agentDir = join(root, 'agent');
const runtime = new PiRuntimeManager({ configDir: join(root, 'config'), desktopRuntimeDir: join(homedir(), '.pi-go', 'runtime', 'pi') });
Object.assign(process.env, {
  PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir, HOME: root, USERPROFILE: root,
  PI_SESSIONS_DIR: join(agentDir, 'sessions'), NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1'
});

let attempts = 0;
const model = 'test-recovery';
const server = createServer((req, res) => {
  req.resume();
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  attempts++;
  if (attempts === 1) {
    // Let Pi handle the retry rather than the HTTP client library.
    res.writeHead(503, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
    return res.end(JSON.stringify({ error: { message: 'temporarily overloaded', type: 'server_error' } }));
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const delta of [{ role: 'assistant' }, { content: 'recovered' }, {}]) {
    const chunk = {
      id: 'test', model, created: Math.floor(Date.now() / 1000), object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: Object.keys(delta).length ? null : 'stop' }]
    };
    res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

const events = [];
let pool;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const info = await runtime.inspect(process.env.PI_BIN || 'pi', { checkLatest: false });
  assert(info.binaryPath, 'Install Pi or set PI_BIN to an installed CLI.');
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      loopback: {
        api: 'openai-completions', apiKey: 'local-only', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
        models: [{ id: model, name: model, reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 512 }]
      }
    }
  }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'loopback', defaultModel: model, defaultThinkingLevel: 'off',
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 100 }
  }));
  const indexer = new ReadOnlySessionIndexer(join(agentDir, 'sessions'));
  pool = new SessionPool({
    agentDir, indexer, piCommand: info.binaryPath, maxWorkers: 1, forceMock: false,
    getPiSpawnArgs: () => ['--model', 'loopback/' + model, '--no-tools', '--no-extensions', '--no-skills', '--no-context-files'],
    onEvent(_sessionId, { event }) {
      events.push({ type: event.type, busy: pool.busyWorkerCount, willRetry: event.willRetry, error: event.error });
    }
  });
  const id = randomUUID();
  const result = await pool.sendRpc(id, root, { type: 'prompt', message: 'Reply once' }, { create: true });
  assert.equal(result.disposition, 'started');
  const deadline = Date.now() + 15_000;
  while (!events.some(e => e.type === 'agent_settled' || e.type === 'agent_error') && Date.now() < deadline) {
    await delay(20);
  }
  const ends = events.filter(e => e.type === 'agent_end');
  assert.equal(attempts, 2);
  assert.deepEqual(ends.map(e => e.willRetry), [true, false]);
  const start = events.findIndex(e => e.type === 'agent_start');
  const finish = events.findIndex(e => e.type === 'agent_settled');
  assert(start >= 0 && finish > start);
  assert(events.slice(start, finish).every(e => e.busy === 1));
  assert.equal(events[finish].busy, 0);
  const messages = indexer.readSessionEntries(id).filter(e => e.type === 'message').map(e => e.message);
  assert.equal(messages.filter(m => m.role === 'user').length, 1);
  assert.equal(messages.at(-1).content[0].text, 'recovered');
  console.log('PASS Pi ' + info.currentVersion + ': 503 -> retry -> successful stream, one user turn, no premature eviction');
} catch (error) {
  console.error('Local requests:', attempts, 'events:', events.map(e => [e.type, e.busy, e.willRetry, e.error]));
  throw error;
} finally {
  server.close();
  server.closeAllConnections();
  if (pool) for (const session of pool.listLiveWorkerSessions([])) await pool.stopWorkerAndWait(session.id);
  rmSync(root, { recursive: true, force: true });
}
