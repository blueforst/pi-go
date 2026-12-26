// After pnpm build, run with an installed Pi. The only API endpoint is a
// disposable loopback server. Ask Pi's real read tool to open a test file.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HostStore, PiConfigManager, PiGoHostDaemon, PiRuntimeManager, ReadOnlySessionIndexer } from '../packages/host/dist/index.js';
import { ATTACHMENT_CHUNK_BYTES, sha256Hex } from '../packages/protocol/dist/index.js';

const root = mkdtempSync(join(tmpdir(), 'Pi 聊天 & 100% '));
const agentDir = join(root, 'agent');
const configDir = join(root, 'host');
const workspace = join(root, 'project');
const runtime = new PiRuntimeManager({ configDir, desktopRuntimeDir: join(homedir(), '.pi-go', 'runtime', 'pi') });
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir,
  PI_SESSIONS_DIR: join(agentDir, 'sessions'), NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1'
});

const model = 'test-attachments';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const marker = '附件内容 ' + randomUUID();
const requests = [];
let textFile;
let host;
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(body.messages);
  const read = requests.length === 1;
  const turn = read ? { tool_calls: [{ index: 0, id: 'call_file', type: 'function',
    function: { name: 'read', arguments: JSON.stringify({ path: textFile.path, limit: 1 }) } }] } : { content: 'received' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const delta of [{ role: 'assistant' }, turn, {}]) {
    const response = {
      id: 'test', model, created: Math.floor(Date.now() / 1000), object: 'chat.completion.chunk',
      ...(!Object.keys(delta).length ? { usage: {
        prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 }
      } } : {}),
      choices: [{ index: 0, delta, finish_reason: Object.keys(delta).length ? null : read ? 'tool_calls' : 'stop' }]
    };
    res.write('data: ' + JSON.stringify(response) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

const request = (method, params, operationId) => host.dispatchRpc({ id: randomUUID(), method, params, operationId }, 'test-device');
async function upload(target, name, buffer) {
  const start = { target, name, size: buffer.length, sha256: sha256Hex(buffer) };
  const { uploadId } = await request('attachments.begin', start);
  for (let offset = 0; offset < buffer.length; offset += ATTACHMENT_CHUNK_BYTES) {
    const data = buffer.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES).toString('base64url');
    await request('attachments.write', { uploadId, offset, data });
    if (offset === 0) {
      const resumed = await request('attachments.begin', { ...start, resumeId: uploadId });
      assert.equal(resumed.offset, Math.min(ATTACHMENT_CHUNK_BYTES, buffer.length));
    }
  }
  return request('attachments.finish', { uploadId });
}

async function settled(count) {
  const deadline = Date.now() + 22_000;
  while ((requests.length < count || host.pool.busyWorkerCount) && Date.now() < deadline) await delay(40);
  assert.equal(host.pool.busyWorkerCount, 0);
  assert.equal(requests.length, count);
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const info = await runtime.inspect(process.env.PI_BIN || 'pi');
  assert(info.binaryPath, 'Install Pi or set PI_BIN to an installed CLI');
  mkdirSync(agentDir);
  mkdirSync(workspace);
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({
    providers: { loopback: {
      api: 'openai-completions', apiKey: 'local-only', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      models: [{ id: model, name: model, reasoning: false, input: ['text', 'image'], contextWindow: 65536, maxTokens: 512,
        cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 2 } }]
    } }
  }));
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'loopback', defaultModel: model, defaultThinkingLevel: 'off',
    retry: { enabled: false }, images: { autoResize: false }
  }));
  const store = new HostStore(configDir);
  store.loadOrCreateConfig({ listenPort: 0, listenHost: '127.0.0.1', piCommand: info.binaryPath });
  const indexer = new ReadOnlySessionIndexer(join(agentDir, 'sessions'));
  host = new PiGoHostDaemon({ store, indexer, piConfig: new PiConfigManager(agentDir), forceMockPi: false });
  const workspaceId = store.addWorkspace(workspace).id;
  textFile = await upload({ workspaceId }, '消息 & 数据.txt', Buffer.from(marker + '\n' + 'x'.repeat(400_000)));
  const image = await upload({ workspaceId }, '截图.png', Buffer.from(png, 'base64'));
  const first = { workspaceId, prompt: 'Read the attached text.', attachmentIds: [textFile.uploadId, image.uploadId] };
  const operation = randomUUID();
  const { sessionId } = await request('sessions.create', first, operation);
  await settled(2);
  const user = requests[0].find(m => m.role === 'user');
  assert(user.content.some(c => c.image_url?.url === 'data:image/png;base64,' + png), 'Pi did not deliver the image');
  assert(user.content.some(c => c.text?.includes('消息 & 数据.txt')), 'Missing file reference');
  assert(requests[1].some(m => m.role === 'tool' && JSON.stringify(m.content).includes(marker)), 'Pi did not read the file');
  assert.equal((await request('sessions.create', first, operation)).sessionId, sessionId);
  const again = await upload({ sessionId }, '第二张.png', Buffer.from(png, 'base64'));
  await request('sessions.prompt', { sessionId, text: '', attachmentIds: [again.uploadId] }, randomUUID());
  await settled(3);
  const latest = requests.at(-1).filter(m => m.role === 'user').at(-1);
  assert(latest.content.some(c => c.image_url?.url === 'data:image/png;base64,' + png));
  const page = await request('sessions.get', { sessionId, tailTurns: 5, compactToolResults: true });
  assert(!JSON.stringify(page).includes(png), 'Image bytes leaked into compact history');
  const stats = () => request('host.usage', { range: 'all', refresh: true });
  const report = await stats();
  // Two prompts but three model calls because Pi made a read tool call.
  assert.equal(report.turns, 2);
  assert.equal(report.totals.requests, 3);
  assert.equal(report.totals.totalTokens, 360);
  assert.equal(report.totals.cacheRead, 120);
  assert(Math.abs(report.totals.totalCost - 0.00072) < 1e-10, JSON.stringify(report.totals));
  assert(!JSON.stringify(report).includes(marker), 'Usage contained tool output');
  assert.equal(indexer.readSessionEntries(sessionId).filter(e => e.message?.role === 'user').length, 2);
  const rewind = () => request('sessions.rewind', { sessionId, userIndexFromEnd: 0, requireAttachments: true });
  const edited = await rewind();
  assert.equal((await stats()).totals.totalTokens, 240);
  assert.equal(edited.attachments?.length, 1, 'the Host did not restore the image');
  assert.equal(edited.attachments[0].path, again.path);
  assert.notEqual(edited.attachments[0].uploadId, again.uploadId);
  await request('sessions.prompt', { sessionId, text: 'regenerated', attachmentIds: [edited.attachments[0].uploadId] }, randomUUID());
  await settled(4);
  const regenerated = requests.at(-1).filter(m => m.role === 'user').at(-1);
  assert(regenerated.content.some(c => c.text?.includes('regenerated')));
  assert(regenerated.content.some(c => c.image_url?.url === 'data:image/png;base64,' + png), 'Image was lost on regenerate');
  const changed = Buffer.from(png, 'base64');
  changed[changed.length - 1] ^= 1;
  writeFileSync(again.path, changed);
  await assert.rejects(rewind, /原附件已过期或已改变/);
  assert.equal(indexer.readSessionEntries(sessionId).filter(e => e.message?.role === 'user').length, 2,
    'rewind removed a turn despite a changed attachment');
  writeFileSync(again.path, Buffer.from(png, 'base64'));
  const [, u2] = indexer.readSessionEntries(sessionId).filter(e => e.message?.role === 'user');
  const branch = await request('sessions.fork', { sessionId, entryId: u2.id });
  assert.notEqual(branch.sessionId, sessionId);
  assert.equal(branch.attachments?.[0]?.path, again.path, 'Pi fork lost its file reference');
  const afterFork = await stats();
  assert.equal(afterFork.totals.totalTokens, 360);
  assert(afterFork.diagnostics.duplicates > 0, 'Missing shared Pi branch history');
  console.log('PASS', process.platform, 'Host usage from Pi: 2 turns, 3 calls, 360 tokens, 120 cached, $0.00072, branch counted once');
  assert.deepEqual(readdirSync(workspace), [], 'The upload wrote into the Git workspace');
  console.log('PASS', process.platform, 'Pi', info.currentVersion, 'multi-chunk read, image, receipt, compact history, regenerate and mutation guard');
} finally {
  server.close();
  server.closeAllConnections();
  if (host) {
    for (const session of host.pool.listLiveWorkerSessions([])) await host.pool.stopWorkerAndWait(session.id);
    await host.stop();
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
