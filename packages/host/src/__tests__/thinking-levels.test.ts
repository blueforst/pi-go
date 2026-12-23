import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@pi-go/protocol';
import {
  buildBuiltinCatalog,
  PiConfigManager,
  setBuiltinCatalogForTests
} from '../pi-config.js';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Pi-compatible per-model thinking levels', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    setBuiltinCatalogForTests(null);
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('computes exact Pi supported thinking levels from reasoning and thinkingLevelMap', () => {
    expect(
      getSupportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: 'low',
          medium: null,
          high: 'high',
          xhigh: null,
          max: 'max'
        }
      })
    ).toEqual(['low', 'high', 'max']);

    expect(
      getSupportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: 'minimal',
          low: 'low',
          medium: 'medium',
          high: 'high',
          xhigh: 'xhigh',
          max: 'max'
        }
      })
    ).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

    expect(
      getSupportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: {
          off: 'none',
          minimal: null,
          low: null,
          medium: null,
          high: 'high',
          xhigh: null,
          max: null
        }
      })
    ).toEqual(['off', 'high']);

    expect(
      getSupportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: null,
          medium: null,
          high: null,
          xhigh: null,
          max: 'max'
        }
      })
    ).toEqual(['max']);

    expect(
      getSupportedThinkingLevels({
        reasoning: true,
        thinkingLevelMap: { max: 'max' }
      })
    ).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'max']);

    expect(getSupportedThinkingLevels({ reasoning: true })).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high'
    ]);

    expect(getSupportedThinkingLevels({ reasoning: false })).toEqual(['off']);
  });

  it('clamps thinking levels identically to Pi (exact, then upward, then downward)', () => {
    expect(clampThinkingLevel(['low', 'high', 'max'], 'high')).toBe('high');
    expect(clampThinkingLevel(['low', 'high', 'max'], 'off')).toBe('low');
    expect(clampThinkingLevel(['low', 'high', 'max'], 'medium')).toBe('high');
    expect(clampThinkingLevel(['off', 'minimal', 'low', 'medium', 'high'], 'max')).toBe('high');
    expect(clampThinkingLevel(['max'], 'off')).toBe('max');
    expect(clampThinkingLevel(['off'], 'high')).toBe('off');
    expect(clampThinkingLevel(['off', 'high'], 'low')).toBe('high');
  });

  it('preserves per-model Pi thinkingLevels in PiConfigManager.listProviders and supports reset to default', () => {
    const agentDir = makeTempDir('pigo-thinking-cfg-');
    cleanups.push(() => fs.rmSync(agentDir, { recursive: true, force: true }));

    setBuiltinCatalogForTests(
      buildBuiltinCatalog([
        [
          'opencode-go',
          [
            {
              id: 'subq-savant-1.4-free',
              name: 'Savant 1.4 Free',
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: 'low',
                medium: null,
                high: 'high',
                xhigh: null,
                max: 'max'
              }
            },
            {
              id: 'iceman-contributor-free',
              name: 'Iceman Contributor Free',
              reasoning: true
            },
            {
              id: 'kimi-k3',
              name: 'Kimi K3',
              reasoning: true,
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: null,
                medium: null,
                high: null,
                xhigh: null,
                max: 'max'
              }
            },
            {
              id: 'plain-chat',
              name: 'Plain Chat',
              reasoning: false
            }
          ]
        ]
      ])
    );

    fs.writeFileSync(
      path.join(agentDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'opencode-go',
        defaultModel: 'subq-savant-1.4-free',
        defaultThinkingLevel: 'high',
        enabledModels: ['opencode-go/subq-savant-1.4-free', 'opencode-go/iceman-contributor-free']
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'opencode-go': {
            models: [
              {
                id: 'custom-mapped',
                name: 'Custom Mapped',
                reasoning: true,
                thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: null, high: 'high' }
              }
            ]
          }
        }
      }),
      'utf8'
    );

    const mgr = new PiConfigManager(agentDir);
    const listed = mgr.listProviders();
    expect(listed.defaultModel).toBe('opencode-go/subq-savant-1.4-free');
    expect(listed.defaultThinkingLevel).toBe('high');

    const oc = listed.providers.find((p) => p.id === 'opencode-go')!;
    const byId = new Map(oc.models.map((m) => [m.id, m]));

    expect(byId.get('subq-savant-1.4-free')?.thinkingLevels).toEqual(['low', 'high', 'max']);
    expect(byId.get('subq-savant-1.4-free')?.defaultThinkingLevels).toEqual(['low', 'high', 'max']);
    expect(byId.get('subq-savant-1.4-free')?.thinkingLevelsCustom).toBeUndefined();

    expect(byId.get('iceman-contributor-free')?.thinkingLevels).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high'
    ]);
    expect(byId.get('kimi-k3')?.thinkingLevels).toEqual(['max']);
    expect(byId.get('plain-chat')?.thinkingLevels).toEqual(['off']);
    expect(byId.get('custom-mapped')?.thinkingLevels).toEqual(['off', 'high']);

    // Customizing thinkingLevels marks thinkingLevelsCustom=true, and resetThinkingLevels restores Pi default
    mgr.updateModel('opencode-go', 'subq-savant-1.4-free', {
      thinkingLevels: ['low', 'max']
    });
    const customized = mgr
      .listProviders()
      .providers.find((p) => p.id === 'opencode-go')!
      .models.find((m) => m.id === 'subq-savant-1.4-free')!;
    expect(customized.thinkingLevels).toEqual(['low', 'max']);
    expect(customized.defaultThinkingLevels).toEqual(['low', 'high', 'max']);
    expect(customized.thinkingLevelsCustom).toBe(true);

    mgr.updateModel('opencode-go', 'subq-savant-1.4-free', {
      resetThinkingLevels: true
    });
    const reset = mgr
      .listProviders()
      .providers.find((p) => p.id === 'opencode-go')!
      .models.find((m) => m.id === 'subq-savant-1.4-free')!;
    expect(reset.thinkingLevels).toEqual(['low', 'high', 'max']);
    expect(reset.thinkingLevelsCustom).toBeUndefined();
  });

  it('extracts full provider/modelId and thinkingLevel from Pi session JSONL entries', () => {
    const wsDir = makeTempDir('pigo-thinking-ws-');
    const sessDir = makeTempDir('pigo-thinking-sess-');
    cleanups.push(() => {
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(sessDir, { recursive: true, force: true });
    });

    const indexer = new ReadOnlySessionIndexer(sessDir);
    const file = indexer.ensureSessionFile('sess-think-1', wsDir);
    fs.appendFileSync(
      file,
      [
        JSON.stringify({
          type: 'model_change',
          id: 'mc1',
          provider: 'opencode-go',
          modelId: 'subq-savant-1.4-free'
        }),
        JSON.stringify({
          type: 'thinking_level_change',
          id: 'tc1',
          thinkingLevel: 'max'
        }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          message: { role: 'user', content: 'hello' }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const summaries = indexer.listSessions(
      [{ id: 'ws-1', name: 'ws', path: wsDir, createdAt: new Date().toISOString() }],
      new Set()
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.model).toBe('opencode-go/subq-savant-1.4-free');
    expect(summaries[0]?.thinkingLevel).toBe('max');

    const page = indexer.readSessionPage('sess-think-1', { tailTurns: 10 });
    expect(page.model).toBe('opencode-go/subq-savant-1.4-free');
    expect(page.thinkingLevel).toBe('max');
  });
});
