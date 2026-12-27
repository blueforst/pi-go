// After pnpm build: node --import tsx scripts/check-multi-client.mjs
// Real loopback relay, Host, pairing and JSONL files. Pi generation alone is mocked.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = mkdtempSync(join(tmpdir(), 'pi-go-paired-'));
process.env.HOME = root;
process.env.PI_OFFLINE = '1';
const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) }
});

async function until(check, label) {
  const end = Date.now() + 15000;
  while (!check()) {
    if (Date.now() >= end) throw new Error('Timeout: ' + label);
    await delay(15);
  }
}

async function main() {
  const { PiGoHostDaemon, HostStore, PiConfigManager, ReadOnlySessionIndexer } = await import('../packages/host/dist/index.js');
  const { PiGoRelayServer } = await import('../packages/relay/dist/index.js');
  const { generateIdentityKeyPair, parsePairingLink } = await import('../packages/protocol/dist/index.js');
  const { PiGoTransport } = await import('../packages/web/src/lib/transport.ts');
  const { useAppStore: app, liveTransport: wire, MAX_LOADED_TURNS_IN_MEMORY } = await import('../packages/web/src/store/useAppStore.ts');
  const relaySecret = randomUUID();
  const relay = new PiGoRelayServer({ host: '127.0.0.1', port: 0, relaySecret });
  const peer = new PiGoTransport();
  const state = app.getState;
  let host;
  try {
    const { port } = await relay.start();
    const relayUrl = 'ws://127.0.0.1:' + port;
    const store = new HostStore(join(root, 'config'));
    const { identity } = store.loadOrCreateConfig({ listenHost: '127.0.0.1', listenPort: 0, relayUrl, relaySecret });
    const cwd = join(root, 'workspace');
    mkdirSync(cwd);
    store.addWorkspace(cwd);
    const agent = join(root, 'agent');
    host = new PiGoHostDaemon({
      store, piConfig: new PiConfigManager(agent),
      indexer: new ReadOnlySessionIndexer(join(agent, 'sessions')), forceMockPi: true
    });
    const ready = () => wire.isConnected && state().connectedHostId === identity.id && !wire.pendingCount;
    const chat = () => state().hosts.find(h => h.id === identity.id)?.chats.find(c => c.id === state().activeChatId);
    const idle = () => ready() && chat()?.loaded && chat().status === 'idle';
    const pairTarget = async () => {
      const target = parsePairingLink(host.startPairWindow(60).pairLink);
      await until(() => relay.shortCodes.codes.has(target.credentialHash), 'link registration');
      return target;
    };
    await host.start();
    await until(() => relay.getHubSnapshot().hosts.length === 1, 'Host registration');
    await state().pairHost({ ...await pairTarget(), onError: console.error });
    await until(ready, 'Web client');
    const firstSocket = [...relay.clients][0].ws;
    assert(state().sendMessageOrCommand('first question'));
    await until(() => idle() && !chat().id.startsWith('pending-'), 'first prompt');
    const sessionId = chat().id;
    const answer = chat().turns[0].reply;
    assert.match(answer, /first question/);
    await peer.pair({
      ...await pairTarget(), identity: generateIdentityKeyPair(),
      deviceName: 'second device', platform: 'web', callbacks: { onError: console.error }
    });
    await until(() => peer.isConnected, 'second client');
    const send = text => peer.rpc({ method: 'sessions.prompt', params: { sessionId, text } });
    await send('second question');
    await until(() => idle() && chat().totalTurns === 2, 'remote prompt');
    assert.equal(chat().turns[0].reply, answer);
    assert.match(chat().turns[1].reply, /second question/);

    // Drop only the first connection. The other client continues to use the same session.
    firstSocket.terminate();
    await until(() => !state().connectedHostId, 'connection loss');
    await send('while offline 1');
    await send('while offline 2');
    await until(() => idle() && chat().totalTurns === 4, 'missed prompts');
    assert.deepEqual(chat().turns.map(t => t.userText), ['first question', 'second question', 'while offline 1', 'while offline 2']);
    console.log('PASS separate replies and reconnect replay');

    let peak = 0;
    const count = MAX_LOADED_TURNS_IN_MEMORY + 42;
    for (let i = 4; i < count; i++) {
      const text = 'question ' + i;
      assert(state().sendMessageOrCommand(text));
      await until(idle, text);
      assert.equal(chat().totalTurns, i + 1);
      assert.equal(chat().turns.at(-1).userText, text);
      assert(chat().turns.at(-1).reply.includes(text));
      peak = Math.max(peak, chat().turns.length);
    }
    assert(peak <= MAX_LOADED_TURNS_IN_MEMORY);
    const seen = new Set();
    const record = () => chat().turns.forEach(t => seen.add(t.userText));
    record();
    while (chat().hasOlderTurns) {
      const before = chat().oldestEntryIndex;
      await state().loadOlderTurns(sessionId);
      assert(chat().oldestEntryIndex < before);
      record();
    }
    assert.equal(chat().turns[0].reply, answer);
    assert.equal(seen.size, count);
    while (chat().hasNewerTurns) {
      const after = chat().newestEntryIndex;
      await state().loadNewerTurns(sessionId);
      assert(!chat().hasNewerTurns || chat().newestEntryIndex > after);
    }
    assert.equal(chat().turns.at(-1).userText, 'question ' + (count - 1));
    console.log('PASS both paging directions', { turns: seen.size, peak });

    const result = await state().rewindTurn(chat().turns.at(-1).id);
    assert(result.ok);
    assert.equal(chat().totalTurns, count - 1);
    assert.equal(chat().turns.at(-1).userText, 'question ' + (count - 2));
    const snapshot = await peer.rpc({ method: 'sessions.get', params: { sessionId, tailTurns: 1, maxEntries: 20 } });
    assert.equal(snapshot.totalTurns, count - 1);
    await send('after rewind');
    await until(() => idle() && chat().turns.at(-1).userText === 'after rewind', 'new stream after rewind');
    assert.equal(chat().totalTurns, count);
    console.log('PASS rewind, peer history and next prompt');

    if (process.argv.includes('--large')) {
      // One indivisible turn exceeds the shared socket's 64 MiB queue.
      // A healthy connection must stream it, even with another read queued.
      const id = 'large-response';
      const file = host.indexer.createSessionFile(id, cwd);
      const size = 72 * 1024 * 1024;
      const add = (role, content) => appendFileSync(file, JSON.stringify({
        type: 'message', id: role, message: { role, content }
      }) + '\n');
      add('user', 'large response');
      add('assistant', 'x'.repeat(size) + '完成');
      const read = async transport => {
        const page = await transport.rpc({
          method: 'sessions.get', params: { sessionId: id, tailTurns: 1, maxEntries: 240, compactToolResults: true }
        }, { timeoutMs: 60_000 });
        const answer = page.entries.at(-1).message.content;
        assert.equal(answer.length, size + 2);
        assert(answer.endsWith('完成'));
      };
      const socket = host.relayWs;
      await Promise.all([read(wire), read(peer)]);
      assert.equal(host.relayWs, socket);
      assert(wire.isConnected && peer.isConnected);
      console.log('PASS concurrent 72 MiB replies over the original shared socket');
    }
  } finally {
    peer.disconnect();
    wire.disconnect();
    await host?.stop();
    await relay.stop();
  }
}

try {
  await main();
} finally {
  rmSync(root, { recursive: true, force: true });
}
