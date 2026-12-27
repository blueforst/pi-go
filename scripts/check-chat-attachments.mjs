// After pnpm build, run with an installed Pi. The only API endpoint is a
// disposable loopback server. Ask Pi's real read tool to open a test file.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAttachmentModel, png as tinyImage } from './fixtures/attachment-model.mjs';
import { crc32, deflateSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HostStore, PiGoHostDaemon, PiRuntimeManager, ReadOnlySessionIndexer } from '../packages/host/dist/index.js';
import { ATTACHMENT_CHUNK_BYTES, sha256Hex } from '../packages/protocol/dist/index.js';

// A valid uncompressed RGB fixture crosses many pipe and JSONL block
// boundaries while staying below Pi's automatic image resize threshold.
function largeImage() {
  const word = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  function chunk(tag, bytes) {
    const body = Buffer.concat([Buffer.from(tag), bytes]);
    return Buffer.concat([word(bytes.length), body, word(crc32(body))]);
  }
  const header = Buffer.concat([word(768), word(512), Buffer.from([8, 2, 0, 0, 0])]);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((768 * 3 + 1) * 512), { level: 0 })), chunk('IEND', Buffer.alloc(0))
  ]).toString('base64');
}
const large = process.argv.includes('--large');
const png = large ? largeImage() : tinyImage;
const root = mkdtempSync(join(tmpdir(), 'Pi 聊天 & 100% '));
const agentDir = join(root, 'agent');
const configDir = join(root, 'host');
const workspace = join(root, 'project');
const runtime = new PiRuntimeManager({ configDir, desktopRuntimeDir: join(homedir(), '.pi-go', 'runtime', 'pi') });
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir,
  // Test an explicit Host root different from Pi's own default and override.
  PI_SESSIONS_DIR: join(root, '会话'), PI_CODING_AGENT_SESSION_DIR: join(root, 'other'),
  NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1'
});

const fixture = createAttachmentModel();
const { requests } = fixture;
const marker = '附件内容 ' + randomUUID();
let host;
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
  const info = await runtime.inspect(process.env.PI_BIN || 'pi', { checkLatest: false });
  assert(info.binaryPath, 'Install Pi or set PI_BIN to an installed CLI');
  mkdirSync(agentDir);
  mkdirSync(workspace);
  await fixture.start(agentDir);
  const store = new HostStore(configDir);
  store.loadOrCreateConfig({ listenPort: 0, listenHost: '127.0.0.1', piCommand: info.binaryPath });
  host = new PiGoHostDaemon({ store, forceMockPi: false });
  const { indexer } = host;
  assert.equal(indexer.sessionsRoot, process.env.PI_SESSIONS_DIR);
  const workspaceId = store.addWorkspace(workspace).id;
  const textFile = await upload({ workspaceId }, '消息 & 数据.txt', Buffer.from(marker + '\n' + 'x'.repeat(400_000)));
  const image = await upload({ workspaceId }, '截图.png', Buffer.from(png, 'base64'));
  const first = { workspaceId, prompt: 'Read the attached text.', attachmentIds: [textFile.uploadId, image.uploadId] };
  const operation = randomUUID();
  const { sessionId } = await request('sessions.create', first, operation);
  await settled(2);
  const user = requests[0].find(m => m.role === 'user');
  assert(user.content.some(c => c.image_url?.url === 'data:image/png;base64,' + png), 'Pi did not deliver the image');
  if (large) {
    const replay = host.pool.replay(sessionId, 0);
    assert.equal(replay.mode, 'delta');
    const payload = JSON.stringify(replay.events);
    assert(payload.includes(`[omitted binary payload: ${png.length} chars]`), 'Missing image length in Pi replay');
    assert(!payload.includes(png.slice(0, 1000)), 'Image bytes leaked into live replay');
    console.log('PASS compact Pi replay for', png.length, 'base64 characters in', payload.length, 'event characters');
  }
  assert(user.content.some(c => c.text?.includes('消息 & 数据.txt')), 'Missing file reference');
  assert(requests[1].some(m => m.role === 'tool' && JSON.stringify(m.content).includes(marker)), 'Pi did not read the file');
  assert.equal((await request('sessions.create', first, operation)).sessionId, sessionId);
  const changedText = await upload({ sessionId }, 'report.txt', Buffer.from('original'));
  const pendingDir = 'incoming-' + basename(dirname(changedText.path));
  writeFileSync(join(configDir, 'attachments', pendingDir, changedText.name), 'modified');
  await assert.rejects(request('sessions.prompt', {
    sessionId, text: '', attachmentIds: [changedText.uploadId]
  }, randomUUID()), /附件已改变/);
  assert.equal(requests.length, 2, 'Pi saw a file that changed after upload');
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
  const pathMessage = '/tmp/示例.png regenerated';
  await request('sessions.prompt', { sessionId, text: pathMessage, attachmentIds: [edited.attachments[0].uploadId] }, randomUUID());
  await settled(4);
  const regenerated = requests.at(-1).filter(m => m.role === 'user').at(-1);
  assert(regenerated.content.some(c => c.text?.includes(pathMessage)));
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
  await host.pool.stopWorkerAndWait(branch.sessionId);
  const fresh = new ReadOnlySessionIndexer();
  assert.equal(fresh.findSessionFile(branch.sessionId), branch.sessionFile, 'Pi fork left the Host session root');
  assert.equal(fresh.readSessionEntries(branch.sessionId).filter(e => e.message?.role === 'user').length, 1);
  const afterFork = await stats();
  assert.equal(afterFork.totals.totalTokens, 360);
  assert(afterFork.diagnostics.duplicates > 0, 'Missing shared Pi branch history');
  console.log('PASS', process.platform, 'Host usage from Pi: 2 turns, 3 calls, 360 tokens, 120 cached, $0.00072, branch reopened and counted once');
  assert.deepEqual(readdirSync(workspace), [], 'The upload wrote into the Git workspace');
  console.log('PASS', process.platform, 'Pi', info.currentVersion, 'multi-chunk read, image, receipt, compact history, regenerate, changed text and image rejection');
  // Run the same test against the desktop Host bundle under Windows. Pi has
  // to load the Host extension and resolve its imports outside the workspace.
  await host.pool.stopWorkerAndWait(sessionId);
  const count = requests.length;
  await request('sessions.create', { workspaceId, prompt: sessionId }, randomUUID());
  await settled(count + 2);
  const sent = requests[count].filter(m => m.role === 'user').at(-1).content;
  assert.equal(typeof sent === 'string' ? sent : sent.map(p => p.text).join(''), sessionId);
  const tool = requests.at(-1).at(-1);
  assert.equal(tool.role, 'tool');
  const body = JSON.stringify(tool.content);
  assert(body.includes(first.prompt) && body.includes(pathMessage), body.slice(0, 500));
  assert(!body.includes(marker) && !body.includes(png) && !body.includes(again.path));
  console.log('PASS', process.platform, 'Pi read_session by plain ID after worker shutdown, no attachment data');

  // Drop the response *after* a real Pi has switched its runtime to a
  // branch. The next source prompt must see the original second turn.
  const send = host.pool.sendRpc;
  let switched;
  try {
    host.pool.sendRpc = async function (id, cwd, command, opts) {
      const result = await send.call(this, id, cwd, command, opts);
      if (id === sessionId && command.type === 'get_state' && result?.sessionId !== sessionId) {
        switched = result;
        throw new Error('test: lost fork state');
      }
      return result;
    };
    await assert.rejects(request('sessions.fork', { sessionId, entryId: u2.id }), /lost fork state|FORK_UNCONFIRMED/);
  } finally {
    host.pool.sendRpc = send;
  }
  assert(switched?.sessionId && switched.sessionId !== sessionId);
  await settled(count + 2);
  await request('sessions.prompt', { sessionId, text: 'Continue on the original.' }, randomUUID());
  await settled(count + 3);
  assert(JSON.stringify(requests.at(-1)).includes(pathMessage), 'Source prompt lost its previous turn');
  const turns = id => fresh.readSessionEntries(id).filter(entry => entry.message?.role === 'user').length;
  assert.equal(turns(sessionId), 3);
  assert.equal(turns(switched.sessionId), 1);
  console.log('PASS', process.platform, 'Lost fork confirmation preserved source history and isolated subsequent writes');
} finally {
  fixture.stop();
  if (host) {
    for (const session of host.pool.listLiveWorkerSessions([])) await host.pool.stopWorkerAndWait(session.id);
    await host.stop();
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
