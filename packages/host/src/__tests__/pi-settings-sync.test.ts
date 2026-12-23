import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPiSpawnArgs,
  DEFAULT_PI_RUNTIME_PROFILE,
  normalizePiRuntimeProfile,
  type PiSettingsApplyResult,
  type PiSettingsState
} from '@pi-go/protocol';
import { PiGoRelayServer } from '@pi-go/relay';
import { PiGoHostDaemon } from '../daemon.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { PiConfigManager } from '../pi-config.js';
import { HostStore } from '../store.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Pi runtime settings: global fleet defaults via Relay + per-host override + CLI spawn flags', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('normalizes profiles, derives exact Pi CLI flags, and preserves unrelated settings.json keys', () => {
    const profile = normalizePiRuntimeProfile({
      toolsEnabled: true,
      enabledTools: ['write', 'read', 'grep', 'not_a_real_tool'],
      excludeTools: ['ask_question', 'mcp__prod__*', 'bad tool name with space', 'ask_question'],
      builtinExtensions: { mcp: false, codemode: true, 'tool-search': false, 'llama.cpp': true },
      extensionsEnabled: true,
      skillsEnabled: false,
      promptTemplatesEnabled: false,
      contextFilesEnabled: false,
      autoCompaction: false,
      autoRetry: true,
      maxRetries: 99,
      cacheWarming: 'streaming',
      transport: 'websocket',
      steeringMode: 'all',
      followUpMode: 'one-at-a-time',
      blockImages: true,
      autoResizeImages: false,
      codemodeMode: 'only',
      defaultProjectTrust: 'always',
      offline: true
    });

    expect(profile.enabledTools).toEqual(['read', 'write', 'grep']);
    expect(profile.excludeTools).toEqual(['ask_question', 'mcp__prod__*']);
    expect(profile.maxRetries).toBe(10);

    expect(buildPiSpawnArgs(profile)).toEqual([
      '--exclude-tools',
      'ask_question,mcp__prod__*',
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--offline'
    ]);

    expect(buildPiSpawnArgs({ ...profile, toolsEnabled: false, extensionsEnabled: false })).toEqual([
      '--no-tools',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--offline'
    ]);

    // Preserves unrelated settings.json fields (models, packages, compaction budgets, custom extensions)
    const agentDir = makeTempDir('pigo-pi-cfg-');
    cleanups.push(() => fs.rmSync(agentDir, { recursive: true, force: true }));
    const settingsPath = path.join(agentDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        defaultProvider: 'opencode-go',
        defaultModel: 'deepseek-v4.1-flash',
        enabledModels: ['opencode-go/deepseek-v4.1-flash'],
        packages: ['npm:@cortexkit/pi-magic-context'],
        extensions: ['./custom-ext.ts', '-builtin:llama.cpp'],
        compaction: { enabled: false, reserveTokens: 24576, keepRecentTokens: 16000 }
      })
    );

    const mgr = new PiConfigManager(agentDir);
    const baseline = mgr.readRuntimeProfile();
    expect(baseline.autoCompaction).toBe(false);
    expect(baseline.builtinExtensions['llama.cpp']).toBe(false);
    expect(baseline.builtinExtensions.mcp).toBe(true);

    mgr.applyRuntimeProfile(profile);
    const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(written.defaultProvider).toBe('opencode-go');
    expect(written.packages).toEqual(['npm:@cortexkit/pi-magic-context']);
    expect(written.defaultTools).toEqual(['read', 'write', 'grep']);
    expect(written.extensions).toEqual(['./custom-ext.ts', '-builtin:mcp', '-builtin:tool-search']);
    expect(written.compaction).toEqual({ enabled: false, reserveTokens: 24576, keepRecentTokens: 16000 });
    expect(written.cacheWarming).toBe('streaming');
    expect(written.transport).toBe('websocket');
    expect(written.defaultProjectTrust).toBe('always');
  });

  it('syncs global Pi defaults across multiple Hosts via Relay while keeping per-Host overrides isolated', async () => {
    const relayDataDir = makeTempDir('pigo-relay-pi-');
    cleanups.push(() => fs.rmSync(relayDataDir, { recursive: true, force: true }));
    const relay = new PiGoRelayServer({
      host: '127.0.0.1',
      port: 0,
      relaySecret: 'test-pi-secret',
      dataDir: relayDataDir
    });
    const { port: relayPort } = await relay.start();
    cleanups.push(() => relay.stop());

    const makeHost = async (hostName: string) => {
      const cfgDir = makeTempDir(`pigo-host-${hostName}-`);
      const agentDir = makeTempDir(`pigo-agent-${hostName}-`);
      const sessDir = path.join(agentDir, 'sessions');
      fs.mkdirSync(sessDir, { recursive: true });
      cleanups.push(() => {
        fs.rmSync(cfgDir, { recursive: true, force: true });
        fs.rmSync(agentDir, { recursive: true, force: true });
      });

      const store = new HostStore(cfgDir);
      store.loadOrCreateConfig({
        hostName,
        relayUrl: `http://127.0.0.1:${relayPort}`,
        relaySecret: 'test-pi-secret',
        listenHost: '127.0.0.1',
        listenPort: 0
      });
      const piConfig = new PiConfigManager(agentDir);
      const daemon = new PiGoHostDaemon({
        store,
        piConfig,
        indexer: new ReadOnlySessionIndexer(sessDir),
        forceMockPi: true
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      const dispatch = (req: Record<string, unknown>) =>
        (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);
      return { daemon, store, piConfig, dispatch };
    };

    const hostA = await makeHost('Host-A');
    const hostB = await makeHost('Host-B');

    await waitFor(() => relay.getHubSnapshot().hosts.length === 2);

    // 1. Update global defaults from Host A -> Relay persists & syncs to Host B
    const globalProfile = normalizePiRuntimeProfile({
      ...DEFAULT_PI_RUNTIME_PROFILE,
      enabledTools: ['read', 'grep', 'find', 'ls'],
      builtinExtensions: { mcp: false, codemode: true, 'tool-search': true, 'llama.cpp': true },
      cacheWarming: 'off'
    });
    const resA = (await hostA.dispatch({
      id: 'p1',
      method: 'piSettings.updateGlobal',
      params: { profile: globalProfile }
    })) as PiSettingsApplyResult;

    expect(resA.syncedToRelay).toBe(true);
    expect(resA.state.globalConfigured).toBe(true);
    expect(resA.state.effective.enabledTools).toEqual(['read', 'grep', 'find', 'ls']);

    // Wait for Host B to receive hub_pi_defaults from Relay and materialize settings.json
    await waitFor(() => {
      const stB = hostB.store.getPiProfileRecord();
      return Boolean(stB.globalDefaults && stB.globalDefaults.revision >= 1);
    });

    const stateB = (await hostB.dispatch({ id: 'p2', method: 'piSettings.get' })) as PiSettingsState;
    expect(stateB.overrideEnabled).toBe(false);
    expect(stateB.effective.enabledTools).toEqual(['read', 'grep', 'find', 'ls']);
    expect(stateB.effective.builtinExtensions.mcp).toBe(false);
    expect(hostB.piConfig.readRuntimeProfile().enabledTools).toEqual(['read', 'grep', 'find', 'ls']);

    // 2. Enable independent override on Host B (disable all tools -> pure chat mode)
    const overrideProfile = normalizePiRuntimeProfile({
      ...DEFAULT_PI_RUNTIME_PROFILE,
      toolsEnabled: false
    });
    const resB = (await hostB.dispatch({
      id: 'p3',
      method: 'piSettings.updateHostOverride',
      params: { overrideEnabled: true, profile: overrideProfile }
    })) as PiSettingsApplyResult;
    expect(resB.state.overrideEnabled).toBe(true);
    expect(resB.state.effective.toolsEnabled).toBe(false);
    expect(hostB.piConfig.readRuntimeProfile().enabledTools).toEqual([]);
    // Host A remains untouched
    expect(hostA.piConfig.readRuntimeProfile().enabledTools).toEqual(['read', 'grep', 'find', 'ls']);

    // 3. Updating global defaults again from Host A updates Host B's globalDefaults cache
    //    WITHOUT overwriting Host B's local override
    const globalV2 = normalizePiRuntimeProfile({
      ...DEFAULT_PI_RUNTIME_PROFILE,
      enabledTools: ['read', 'bash', 'edit', 'write', 'grep']
    });
    await hostA.dispatch({
      id: 'p4',
      method: 'piSettings.updateGlobal',
      params: { profile: globalV2 }
    });
    await waitFor(() => (hostB.store.getPiProfileRecord().globalDefaults?.revision ?? 0) >= 2);
    const stateBAfterV2 = (await hostB.dispatch({ id: 'p5', method: 'piSettings.get' })) as PiSettingsState;
    expect(stateBAfterV2.overrideEnabled).toBe(true);
    expect(stateBAfterV2.effective.toolsEnabled).toBe(false);
    expect(stateBAfterV2.globalDefaults.profile.enabledTools).toEqual(['read', 'bash', 'edit', 'write', 'grep']);

    // 4. Turning OFF Host B's override immediately restores Host B to global v2
    const resBOff = (await hostB.dispatch({
      id: 'p6',
      method: 'piSettings.updateHostOverride',
      params: { overrideEnabled: false }
    })) as PiSettingsApplyResult;
    expect(resBOff.state.overrideEnabled).toBe(false);
    expect(resBOff.state.effective.toolsEnabled).toBe(true);
    expect(resBOff.state.effective.enabledTools).toEqual(['read', 'bash', 'edit', 'write', 'grep']);
    expect(hostB.piConfig.readRuntimeProfile().enabledTools).toEqual(['read', 'bash', 'edit', 'write', 'grep']);

    // 5. A newly connecting Host C automatically receives persisted global v2 from Relay
    const hostC = await makeHost('Host-C');
    await waitFor(() => (hostC.store.getPiProfileRecord().globalDefaults?.revision ?? 0) >= 2);
    expect(hostC.piConfig.readRuntimeProfile().enabledTools).toEqual(['read', 'bash', 'edit', 'write', 'grep']);
  });

  it('passes derived CLI flags (--no-tools, --no-context-files, --offline) when spawning Pi RPC worker', async () => {
    const cfgDir = makeTempDir('pigo-spawn-cfg-');
    const agentDir = makeTempDir('pigo-spawn-agent-');
    const wsDir = makeTempDir('pigo-spawn-ws-');
    const sessDir = path.join(agentDir, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    const argvLogPath = path.join(cfgDir, 'spawn-argv.json');
    const stubPi = path.join(cfgDir, 'stub-pi.js');
    fs.writeFileSync(
      stubPi,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: msg.type, success: true, data: {} }) + '\\n');
  } catch {}
});
`,
      { mode: 0o755 }
    );
    cleanups.push(() => {
      fs.rmSync(cfgDir, { recursive: true, force: true });
      fs.rmSync(agentDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    });

    const store = new HostStore(cfgDir);
    store.loadOrCreateConfig({ piCommand: stubPi });
    const ws = store.addWorkspace(wsDir, 'ws');
    const daemon = new PiGoHostDaemon({
      store,
      piConfig: new PiConfigManager(agentDir),
      indexer: new ReadOnlySessionIndexer(sessDir),
      forceMockPi: false
    });
    cleanups.push(() => daemon.stop());
    const dispatch = (req: Record<string, unknown>) =>
      (daemon as unknown as { dispatchRpc: (r: Record<string, unknown>) => Promise<unknown> }).dispatchRpc(req);

    await dispatch({
      id: 's1',
      method: 'piSettings.updateHostOverride',
      params: {
        overrideEnabled: true,
        profile: normalizePiRuntimeProfile({
          ...DEFAULT_PI_RUNTIME_PROFILE,
          toolsEnabled: false,
          contextFilesEnabled: false,
          offline: true
        })
      }
    });

    await dispatch({
      id: 's2',
      method: 'sessions.create',
      params: { workspaceId: ws.id, prompt: 'hello pure chat' }
    });

    await waitFor(() => fs.existsSync(argvLogPath));
    const argv = JSON.parse(fs.readFileSync(argvLogPath, 'utf8')) as string[];
    expect(argv).toContain('--mode');
    expect(argv).toContain('rpc');
    expect(argv).toContain('--no-tools');
    expect(argv).toContain('--no-context-files');
    expect(argv).toContain('--offline');
  });
});
