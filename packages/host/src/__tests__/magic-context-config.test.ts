import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultMagicContextSettings } from '@pi-go/protocol';
import {
  getMagicContextConfig,
  parseJsoncObject,
  resolveMagicContextConfigPath,
  stripJsonc,
  updateMagicContextConfig
} from '../magic-context.js';

describe('Magic Context JSONC & full configuration sync', () => {
  let tmpXdg: string;
  let prevXdg: string | undefined;

  beforeEach(() => {
    prevXdg = process.env.XDG_CONFIG_HOME;
    tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-mc-cfg-'));
    process.env.XDG_CONFIG_HOME = tmpXdg;
  });

  afterEach(() => {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(tmpXdg, { recursive: true, force: true });
  });

  it('parses JSONC with inline comments, block comments, URLs in strings, and trailing commas', () => {
    const sample = `{
      // Top-level schema URL containing // must NOT be stripped
      "$schema": "https://raw.githubusercontent.com/cortexkit/magic-context/master/assets/magic-context.schema.json",
      /* Multi-line
         block comment */
      "enabled": true, // inline trailing comment
      "historian": {
        "two_pass": true,
        "pi": {
          "model": "opencode-go/iceman-contributor-free",
          "fallback_models": ["openai/gpt-5.4",],
        },
      },
    }`;
    const parsed = parseJsoncObject(sample);
    expect(parsed.$schema).toBe(
      'https://raw.githubusercontent.com/cortexkit/magic-context/master/assets/magic-context.schema.json'
    );
    expect(parsed.enabled).toBe(true);
    expect((parsed.historian as Record<string, unknown>).two_pass).toBe(true);
    expect(stripJsonc('"http://example.com//x" // trailing')).toBe('"http://example.com//x" ');
  });

  it('roundtrips historian.two_pass and full structured settings while losslessly preserving OpenCode/OMP/per-model maps', () => {
    const cfgPath = resolveMagicContextConfigPath();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      `{
        // Pre-existing multi-harness + per-model overrides
        "$schema": "https://raw.githubusercontent.com/cortexkit/magic-context/master/assets/magic-context.schema.json",
        "profile": "work",
        "profiles": { "work": { "historian": { "opencode": { "model": "openai/gpt-5.4" } } } },
        "cache_ttl": {
          "default": "5m",
          "anthropic/claude-opus-4-6": "60m"
        },
        "execute_threshold_percentage": {
          "default": 65,
          "anthropic/claude-opus-4-6": 50
        },
        "protected_tools": { "todowrite": 1, "ctx_reduce": 5 },
        "historian": {
          "opencode": { "model": "anthropic/claude-sonnet-4-6", "variant": "high" },
          "expand_tools": { "read": false }
        },
        "dreamer": {
          "omp": { "model": "opencode/gpt-5.4", "thinking_level": "auto" }
        },
      }\n`
    );

    const initial = getMagicContextConfig();
    expect(initial.perModelMapKeys).toEqual(expect.arrayContaining(['cache_ttl', 'execute_threshold_percentage']));
    expect(initial.settings?.historian.twoPass).toBe(false);

    const next = createDefaultMagicContextSettings();
    next.language = 'zh';
    next.allowHomeProject = true;
    next.toastDurationMs = 8000;
    next.historian.model = 'opencode-go/hy4-flash';
    next.historian.thinkingLevel = 'medium';
    next.historian.fallbackModels = ['openai/gpt-5.4', 'anthropic/claude-sonnet-4-6'];
    next.historian.twoPass = true;
    next.historian.maxTokens = 8192;
    next.historian.temperature = 0.2;
    next.historian.timeoutMs = 300000;
    next.compaction.enabled = true;
    next.compaction.executeThresholdPct = 72;
    next.compaction.historyBudgetPct = 0.25;
    next.compaction.protectedTokens = 24000;
    next.compaction.keepReasoningTokens = 4000;
    next.compaction.outputReserve = 16384;
    next.compaction.cacheTtl = '30m';
    next.compaction.temporalAwareness = true;
    next.compaction.commitClusterTrigger = { enabled: true, minClusters: 4 };
    next.compaction.cavemanTextCompression = { enabled: true, minChars: 800 };
    next.dreamer.enabled = true;
    next.dreamer.model = 'opencode-go/glm-5';
    next.dreamer.thinkingLevel = 'low';
    next.dreamer.fallbackModels = ['openai/gpt-5.4'];
    next.dreamer.injectDocs = false;
    next.dreamer.tasks.retrospective = { schedule: '0 6 * * *', recencyDays: 45 };
    next.dreamer.tasks['maintain-docs'] = { schedule: '0 4 * * 0', maxTokens: 16000 };
    next.dreamer.tasks['review-user-memories'] = { schedule: '', promotionThreshold: 5 };
    next.memory.autoPromote = false;
    next.memory.injectionBudgetTokens = 6000;
    next.memory.autoSearch = { enabled: true, scoreThreshold: 0.55, minPromptChars: 30 };
    next.memory.gitCommitIndexing = { enabled: true, sinceDays: 180, maxCommits: 1000 };
    next.embedding.provider = 'local';
    next.embedding.model = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
    next.embedding.localDtype = 'q8';
    next.embedding.localRuntime = 'native';
    next.rerank = {
      provider: 'remote',
      endpoint: 'https://api.cohere.com/v2',
      model: 'rerank-v3.5',
      apiKey: '{env:RERANK_API_KEY}',
      timeoutMs: 2500,
      topN: 15
    };
    next.promptSurface.defaultPreset = 'light';
    next.todowrite = { enabled: true, overlay: false };
    next.sqlite = { cacheSizeMb: 128, mmapSizeMb: 256 };

    const updated = updateMagicContextConfig({ settings: next });
    expect(updated.historianModel).toBe('opencode-go/hy4-flash');
    expect(updated.dreamerEnabled).toBe(true);
    expect(updated.dreamerModel).toBe('opencode-go/glm-5');
    expect(updated.executeThresholdPct).toBe(72);
    expect(updated.settings?.historian.twoPass).toBe(true);
    expect(updated.settings?.historian.thinkingLevel).toBe('medium');
    expect(updated.settings?.historian.fallbackModels).toEqual(['openai/gpt-5.4', 'anthropic/claude-sonnet-4-6']);
    expect(updated.settings?.historian.maxTokens).toBe(8192);
    expect(updated.settings?.historian.temperature).toBe(0.2);
    expect(updated.settings?.compaction.protectedTokens).toBe(24000);
    expect(updated.settings?.compaction.cavemanTextCompression).toEqual({ enabled: true, minChars: 800 });
    expect(updated.settings?.dreamer.tasks.retrospective).toMatchObject({ schedule: '0 6 * * *', recencyDays: 45 });
    expect(updated.settings?.dreamer.tasks['maintain-docs']).toMatchObject({ schedule: '0 4 * * 0', maxTokens: 16000 });
    expect(updated.settings?.dreamer.tasks['review-user-memories']).toMatchObject({ schedule: '', promotionThreshold: 5 });
    expect(updated.settings?.embedding.localDtype).toBe('q8');
    expect(updated.settings?.rerank).toMatchObject({ provider: 'remote', model: 'rerank-v3.5', topN: 15 });
    expect(updated.settings?.todowrite).toEqual({ enabled: true, overlay: false });
    expect(updated.settings?.sqlite).toEqual({ cacheSizeMb: 128, mmapSizeMb: 256 });

    // Verify lossless preservation of untouched OpenCode/OMP/per-model/profile keys on disk
    const onDisk = parseJsoncObject(fs.readFileSync(cfgPath, 'utf8'));
    expect(onDisk.profile).toBe('work');
    expect(onDisk.profiles).toBeTruthy();
    expect(onDisk.protected_tools).toEqual({ todowrite: 1, ctx_reduce: 5 });
    expect(onDisk.cache_ttl).toEqual({ default: '30m', 'anthropic/claude-opus-4-6': '60m' });
    expect(onDisk.execute_threshold_percentage).toEqual({ default: 72, 'anthropic/claude-opus-4-6': 50 });
    expect((onDisk.historian as Record<string, unknown>).opencode).toEqual({
      model: 'anthropic/claude-sonnet-4-6',
      variant: 'high'
    });
    expect((onDisk.historian as Record<string, unknown>).expand_tools).toEqual({ read: false });
    expect((onDisk.dreamer as Record<string, unknown>).omp).toEqual({
      model: 'opencode/gpt-5.4',
      thinking_level: 'auto'
    });

    // Disabling Dreamer preserves saved dreamer.pi model & tasks instead of wiping them
    next.dreamer.enabled = false;
    const disabledDreamer = updateMagicContextConfig({ settings: next });
    expect(disabledDreamer.dreamerEnabled).toBe(false);
    expect(disabledDreamer.dreamerModel).toBe('opencode-go/glm-5');
    expect(disabledDreamer.settings?.dreamer.tasks.retrospective.recencyDays).toBe(45);
  });

  it('validates rawJsonc writes and rejects malformed JSONC without clobbering existing config', () => {
    const validRaw = `{\n  // Custom comment preserved\n  "enabled": true,\n  "historian": { "two_pass": true, "pi": { "model": "openai/gpt-5" } }\n}\n`;
    const saved = updateMagicContextConfig({ rawJsonc: validRaw });
    expect(saved.settings?.historian.twoPass).toBe(true);
    expect(saved.rawJsonc).toContain('// Custom comment preserved');

    expect(() => updateMagicContextConfig({ rawJsonc: '{ "broken": ' })).toThrow();
    // Existing config remains untouched after failed rawJsonc write
    expect(getMagicContextConfig().settings?.historian.model).toBe('openai/gpt-5');
  });
});
