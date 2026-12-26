import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  completeClientHandshake,
  createClientHello,
  generateIdentityKeyPair,
  hashShortCode,
  unwrapRelayBinary,
  wrapRelayBinary,
  type HostRpcMessage,
  type RelayServerToClientMessage
} from '@pi-go/protocol';
import { PiGoRelayServer } from '@pi-go/relay';
import {
  checkoutWorkspaceGitBranch,
  EventRingBuffer,
  getWorkspaceGitBranches,
  HostStore,
  LineSplitter0x0A,
  listWorkspaceFiles,
  PiConfigManager,
  PiGoHostDaemon,
  ReadOnlySessionIndexer,
  readWorkspaceFile
} from '../index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createJsonReader<T>(ws: WebSocket): () => Promise<T> {
  const queue: T[] = [];
  const waiters: Array<(msg: T) => void> = [];
  ws.on('message', (raw: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) return;
    const msg = JSON.parse(raw.toString('utf8')) as T;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  return () => {
    if (queue.length > 0) return Promise.resolve(queue.shift()!);
    return new Promise<T>((resolve) => waiters.push(resolve));
  };
}

function nextBinary(ws: WebSocket): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return;
      cleanup();
      resolve(raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer));
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off('message', onMsg);
      ws.off('error', onErr);
    };
    ws.on('message', onMsg);
    ws.on('error', onErr);
  });
}

describe('@pi-go/host core & end-to-end Relay bridge', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it('splits JSONL strictly on byte 0x0A without breaking on U+2028/U+2029 (Magic Context guardrail)', () => {
    const splitter = new LineSplitter0x0A();
    const lineWithLS = JSON.stringify({ text: 'hello\u2028world\u2029ok' });
    const raw = Buffer.from(lineWithLS + '\n{"n":2}\n', 'utf8');
    // Feed in awkward byte slices
    const out1 = splitter.push(raw.subarray(0, 12));
    const out2 = splitter.push(raw.subarray(12));
    const lines = [...out1, ...out2, ...splitter.flush()];
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({ text: 'hello\u2028world\u2029ok' });
    expect(JSON.parse(lines[1]!)).toEqual({ n: 2 });
  });

  it('replays delta events inside ring window and falls back to snapshot on overflow', () => {
    const ring = new EventRingBuffer(20);
    for (let i = 1; i <= 30; i++) {
      ring.push({ n: i });
    }
    expect(ring.minSeq).toBe(11);
    expect(ring.maxSeq).toBe(30);

    // Exactly on boundary (minSeq - 1 === 10) -> delta works
    const onEdge = ring.replaySince(10);
    expect(onEdge.mode).toBe('delta');
    if (onEdge.mode === 'delta') {
      expect(onEdge.events).toHaveLength(20);
      expect(onEdge.events[0]!.seq).toBe(11);
    }

    // Overflowed (lastSeq === 9 < minSeq - 1) -> snapshot fallback
    const overflow = ring.replaySince(9);
    expect(overflow.mode).toBe('snapshot');
  });

  it('persists custom providers, HTTP headers, custom models, and enabledModels to Pi native files', () => {
    const agentDir = makeTempDir('pigo-pi-agent-');
    cleanups.push(() => fs.rmSync(agentDir, { recursive: true, force: true }));
    const mgr = new PiConfigManager(agentDir);

    mgr.upsertProvider({
      id: 'my-gateway',
      name: 'Company Gateway',
      custom: true,
      api: 'openai-completions',
      baseUrl: 'https://llm.internal/v1',
      apiKey: 'sk-gateway-1234567890',
      headers: [
        { key: 'CF-Access-Client-Id', value: '$CF_ID' },
        { key: 'X-Team', value: 'platform' }
      ]
    });
    mgr.addCustomModel('my-gateway', {
      id: 'qwen3-coder-480b',
      name: 'Qwen3 Coder 480B',
      contextWindow: 256_000,
      reasoning: true,
      vision: false
    });
    mgr.setEnabledModels(['my-gateway/qwen3-coder-480b'], 'my-gateway/qwen3-coder-480b');

    const listed = mgr.listProviders();
    const gw = listed.providers.find((p) => p.id === 'my-gateway');
    expect(gw).toBeDefined();
    expect(gw?.custom).toBe(true);
    expect(gw?.headers).toHaveLength(2);
    expect(gw?.models[0]?.id).toBe('qwen3-coder-480b');
    expect(gw?.models[0]?.pinned).toBe(true);
    expect(listed.defaultModel).toBe('my-gateway/qwen3-coder-480b');

    // Adding a custom model to a built-in provider must keep all built-in models + append the custom one
    const builtinBefore = listed.providers.find((p) => !p.custom && p.models.length > 0)!;
    const prevCount = builtinBefore.models.length;
    mgr.addCustomModel(builtinBefore.id, {
      id: 'custom-extra-model',
      name: 'Custom Extra',
      contextWindow: 128_000,
      reasoning: true,
      vision: false,
      pinned: true
    });
    const afterAdd = mgr.listProviders().providers.find((p) => p.id === builtinBefore.id)!;
    expect(afterAdd.models.length).toBe(prevCount + 1);
    expect(afterAdd.models.find((m) => m.id === 'custom-extra-model')).toMatchObject({
      custom: true,
      pinned: true
    });
  });

  it('updates model contextWindow, maxTokens, image/video multimodal, and reasoning levels while keeping models.json schema-valid', () => {
    const agentDir = makeTempDir('pigo-pi-model-meta-');
    cleanups.push(() => fs.rmSync(agentDir, { recursive: true, force: true }));
    const mgr = new PiConfigManager(agentDir);

    mgr.upsertProvider({
      id: 'my-gw',
      name: 'My GW',
      custom: true,
      api: 'openai-completions',
      baseUrl: 'https://example.invalid/v1',
      headers: []
    });
    mgr.addCustomModel('my-gw', {
      id: 'omni-1',
      name: 'Omni 1',
      contextWindow: 128_000,
      reasoning: false,
      vision: false
    });

    const initialBuiltinProv = mgr.listProviders().providers.find((p) => !p.custom && p.models.length > 0)!;
    const targetBuiltinModel = initialBuiltinProv.models[0]!;

    // Update custom model + a built-in provider model override
    mgr.updateModel('my-gw', 'omni-1', {
      contextWindow: 1_000_000,
      maxTokens: 32_000,
      vision: true,
      video: true,
      thinkingLevels: ['off', 'minimal', 'medium', 'max']
    });
    mgr.updateModel(initialBuiltinProv.id, targetBuiltinModel.id, {
      maxTokens: 16_384,
      vision: true,
      video: true,
      thinkingLevels: ['off', 'low', 'high']
    });

    // Verify models.json never writes unsupported "video" into Pi's input enum
    const rawModelsJson = JSON.parse(fs.readFileSync(mgr.modelsPath, 'utf8')) as {
      providers: Record<string, { models?: Array<{ id: string; input?: string[] }>; modelOverrides?: Record<string, { input?: string[]; maxTokens?: number; reasoning?: boolean }> }>;
    };
    expect(rawModelsJson.providers['my-gw']?.models?.[0]?.input).toEqual(['text', 'image']);
    expect(rawModelsJson.providers[initialBuiltinProv.id]?.modelOverrides?.[targetBuiltinModel.id]?.input).toEqual(['text', 'image']);
    expect(rawModelsJson.providers[initialBuiltinProv.id]?.modelOverrides?.[targetBuiltinModel.id]?.maxTokens).toBe(16_384);
    expect(rawModelsJson.providers[initialBuiltinProv.id]?.modelOverrides?.[targetBuiltinModel.id]?.reasoning).toBe(true);

    // Verify listProviders merges models.json + pi-go-model-meta.json cleanly
    const listed = mgr.listProviders();
    const customModel = listed.providers.find((p) => p.id === 'my-gw')?.models.find((m) => m.id === 'omni-1');
    expect(customModel).toMatchObject({
      contextWindow: 1_000_000,
      maxTokens: 32_000,
      vision: true,
      video: true,
      reasoning: true,
      thinkingLevels: ['off', 'minimal', 'medium', 'max']
    });

    const builtinUpdated = listed.providers
      .find((p) => p.id === initialBuiltinProv.id)
      ?.models.find((m) => m.id === targetBuiltinModel.id);
    expect(builtinUpdated).toMatchObject({
      maxTokens: 16_384,
      vision: true,
      video: true,
      reasoning: true,
      thinkingLevels: ['off', 'low', 'high']
    });
  });

  it('lists and reads workspace files safely while building session branch trees and token usage', async () => {
    const wsDir = makeTempDir('pigo-ws-inspect-');
    const sessDir = makeTempDir('pigo-sess-tree-');
    cleanups.push(() => {
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(sessDir, { recursive: true, force: true });
    });

    fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');

    const rootList = await listWorkspaceFiles(wsDir);
    expect(rootList.entries[0]).toMatchObject({ name: 'src', isDir: true });
    const fileRes = await readWorkspaceFile(wsDir, 'src/app.ts');
    expect(fileRes).toMatchObject({ relativePath: 'src/app.ts', binary: false, lineCount: 2 });
    expect(fileRes.content).toContain('answer = 42');
    await expect(readWorkspaceFile(wsDir, '../etc/passwd')).rejects.toThrow(/escapes workspace/);

    const indexer = new ReadOnlySessionIndexer(sessDir);
    const sessFile = indexer.ensureSessionFile('sess-tree-1', wsDir);
    fs.appendFileSync(
      sessFile,
      [
        JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'Hello tree' } }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          message: { role: 'assistant', content: 'Hi!', usage: { input: 500, output: 120, cacheRead: 200 } }
        })
      ].join('\n') + '\n'
    );
    const tree = indexer.buildSessionTree('sess-tree-1');
    expect(tree.nodes).toHaveLength(2);
    expect(tree.nodes[1]?.isLeaf).toBe(true);
    expect(tree.usage).toMatchObject({
      totalInput: 500,
      totalOutput: 120,
      cacheRead: 200,
      // Context occupancy counts the whole prompt: uncached input + cache reads/writes.
      latestInput: 700,
      turnCount: 1
    });

    // Git branches & checkout inside workspace
    execFileSync('git', ['init', '-b', 'main'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@pi-go.dev'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Pi-Go Test'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init commit'], { cwd: wsDir, stdio: 'ignore' });

    const initialBranches = await getWorkspaceGitBranches(wsDir);
    expect(initialBranches.isGitRepo).toBe(true);
    expect(initialBranches.currentBranch).toBe('main');
    expect(initialBranches.recentCommits[0]?.subject).toBe('init commit');

    const switched = await checkoutWorkspaceGitBranch(wsDir, 'feat/demo', true);
    expect(switched.currentBranch).toBe('feat/demo');
    expect(switched.local.map((b) => b.name)).toContain('main');
    await expect(checkoutWorkspaceGitBranch(wsDir, '--bad-flag', false)).rejects.toThrow(/无效的分支名/);
  });

  it('completes full Client <-> Relay <-> Headless Host 8-char code pair + SAS approval + E2EE RPC roundtrip', async () => {
    const cfgDir = makeTempDir('pigo-cfg-');
    const agentDir = makeTempDir('pigo-agent-');
    const sessDir = makeTempDir('pigo-sess-');
    const wsDir = makeTempDir('pigo-ws-');
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(sessDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const relay = new PiGoRelayServer({ port: 0, host: '127.0.0.1', relaySecret: 'e2e-secret' });
    const { port: relayPort } = await relay.start();
    cleanups.push(() => relay.stop());

    const store = new HostStore(cfgDir);
    store.loadOrCreateConfig({
      hostName: 'ubuntu-box',
      relayUrl: `ws://127.0.0.1:${relayPort}`,
      relaySecret: 'e2e-secret',
      listenHost: '127.0.0.1',
      listenPort: 0
    });
    const wsRec = store.addWorkspace(wsDir, 'my-repo');

    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer: new ReadOnlySessionIndexer(sessDir),
      forceMockPi: true
    });
    const hostInfo = await daemon.start();
    cleanups.push(() => daemon.stop());

    // Wait briefly for host to register with relay
    await new Promise((r) => setTimeout(r, 80));
    const pairWin = daemon.startPairWindow(60);

    // Client connects to Relay using 8-char code hash
    const clientWs = new WebSocket(`ws://127.0.0.1:${relayPort}/ws/client`);
    await new Promise<void>((res, rej) => {
      clientWs.once('open', () => res());
      clientWs.once('error', rej);
    });
    cleanups.push(() => { clientWs.close(); });

    const clientId = generateIdentityKeyPair();
    const connId = 'e2e-conn-1';
    const codeHash = hashShortCode(pairWin.code);
    const { hello, ephemeral } = createClientHello({
      connId,
      hostId: hostInfo.hostId,
      identity: clientId,
      pairCodeHash: codeHash,
      deviceName: 'Test Browser',
      platform: 'web'
    });

    const readJson = createJsonReader<RelayServerToClientMessage>(clientWs);
    clientWs.send(JSON.stringify({ type: 'client_pair_lookup', connId, codeHash, hello }));
    const ackMsg = await readJson();
    expect(ackMsg.type).toBe('relay_signal');
    if (ackMsg.type !== 'relay_signal' || ackMsg.payload.type !== 'e2ee_hello_ack') {
      throw new Error('Expected e2ee_hello_ack');
    }
    expect(ackMsg.payload.pairingPending).toBe(false);

    const clientCh = completeClientHandshake({ hello, clientEphemeral: ephemeral, ack: ackMsg.payload });
    const approved = await readJson();
    expect(approved.type).toBe('relay_signal');

    // Send encrypted workspaces.list RPC over Relay
    const respBinP = nextBinary(clientWs);
    for (const f of clientCh.encryptJson({ id: 'rpc-ws', method: 'workspaces.list' })) {
      clientWs.send(wrapRelayBinary(connId, f), { binary: true });
    }
    const respEnv = unwrapRelayBinary(await respBinP);
    const resp = clientCh.decryptJson<HostRpcMessage>(respEnv.e2eeFrame);
    expect(resp).toMatchObject({
      type: 'rpc_response',
      id: 'rpc-ws',
      ok: true,
      data: { workspaces: [{ id: wsRec.id, name: 'my-repo' }] }
    });

    // Test plugins.magicContext.updateConfig & getConfig roundtrip over isolated XDG_CONFIG_HOME
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const xdgDir = makeTempDir('pigo-xdg-');
    process.env.XDG_CONFIG_HOME = xdgDir;
    cleanups.push(() => {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      fs.rmSync(xdgDir, { recursive: true, force: true });
    });

    const cfgRespBinP = nextBinary(clientWs);
    for (const f of clientCh.encryptJson({
      id: 'rpc-mc-update',
      method: 'plugins.magicContext.updateConfig',
      params: {
        enabled: true,
        historianModel: 'opencode-go/iceman-contributor-free',
        dreamerEnabled: true,
        dreamerModel: 'opencode-go/glm-5',
        executeThresholdPct: 70
      }
    })) {
      clientWs.send(wrapRelayBinary(connId, f), { binary: true });
    }
    const cfgResp = clientCh.decryptJson<HostRpcMessage>(unwrapRelayBinary(await cfgRespBinP).e2eeFrame);
    expect(cfgResp).toMatchObject({
      type: 'rpc_response',
      id: 'rpc-mc-update',
      ok: true,
      data: {
        enabled: true,
        historianModel: 'opencode-go/iceman-contributor-free',
        dreamerEnabled: true,
        dreamerModel: 'opencode-go/glm-5',
        executeThresholdPct: 70
      }
    });

    // Test host.updateSettings (titleSummaryModel) persistence & host.info exposure
    const titleCfgBinP = nextBinary(clientWs);
    for (const f of clientCh.encryptJson({
      id: 'rpc-host-settings',
      method: 'host.updateSettings',
      params: { titleSummaryModel: 'opencode-go/iceman-contributor-free' }
    })) {
      clientWs.send(wrapRelayBinary(connId, f), { binary: true });
    }
    const titleCfgResp = clientCh.decryptJson<HostRpcMessage>(unwrapRelayBinary(await titleCfgBinP).e2eeFrame);
    expect(titleCfgResp).toMatchObject({
      type: 'rpc_response',
      id: 'rpc-host-settings',
      ok: true,
      data: { titleSummaryModel: 'opencode-go/iceman-contributor-free' }
    });

    // Test host.diskUsage RPC roundtrip
    const diskBinP = nextBinary(clientWs);
    for (const f of clientCh.encryptJson({ id: 'rpc-disk', method: 'host.diskUsage' })) {
      clientWs.send(wrapRelayBinary(connId, f), { binary: true });
    }
    const diskResp = clientCh.decryptJson<HostRpcMessage>(unwrapRelayBinary(await diskBinP).e2eeFrame);
    expect(diskResp).toMatchObject({
      type: 'rpc_response',
      id: 'rpc-disk',
      ok: true
    });
    if (diskResp && diskResp.type === 'rpc_response' && diskResp.ok) {
      const d = diskResp.data as { totalBytes: number; categories: Array<{ key: string }> };
      expect(typeof d.totalBytes).toBe('number');
      expect(d.categories.map((c) => c.key)).toContain('sessions');
    }
  });

  it('persists session pin/archive metadata, renames directly, and safely deletes session files', () => {
    const cfgDir = makeTempDir('pigo-meta-');
    const sessDir = makeTempDir('pigo-sess-del-');
    const wsDir = makeTempDir('pigo-ws-del-');
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(sessDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    const ws = store.addWorkspace(wsDir, 'repo');
    const indexer = new ReadOnlySessionIndexer(sessDir);

    const file = indexer.ensureSessionFile('sess-abc', ws.path);
    expect(fs.existsSync(file)).toBe(true);
    expect(indexer.appendSessionName('sess-abc', '重构侧边栏', ws.path)).toBe(true);

    const list1 = indexer.listSessions([ws], new Set());
    expect(list1).toHaveLength(1);
    expect(list1[0]?.title).toBe('重构侧边栏');
    expect((list1[0]?.sizeBytes ?? 0) > 0).toBe(true);

    // Pin -> archive clears pin -> restore -> delete meta & file
    expect(store.setSessionMeta('sess-abc', { pinned: true })).toMatchObject({ pinned: true, archived: false });
    expect(store.setSessionMeta('sess-abc', { archived: true })).toMatchObject({ pinned: false, archived: true });
    expect(store.getSessionMetaMap()['sess-abc']?.archived).toBe(true);
    expect(store.setSessionMeta('sess-abc', { archived: false })).toMatchObject({ pinned: false, archived: false });
    expect(store.getSessionMetaMap()['sess-abc']).toBeUndefined();

    expect(indexer.deleteSessionFile('sess-abc')).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(indexer.listSessions([ws], new Set())).toHaveLength(0);
  });
});
