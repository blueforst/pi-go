import { describe, expect, it, vi } from 'vitest';
import type { CtxStatusResult } from '@pi-go/protocol';
import { contextKey, ContextStatusCache } from '../plugins/contextStatus';

const status = (rawText: string): CtxStatusResult => ({
  installed: true, sessionId: null, fields: { warnings: [] }, availableCommands: [], rawText, fetchedAt: Date.now()
});

describe('Magic Context status', () => {
  it('keeps separate targets even before a session exists and when hosts have the same session IDs', async () => {
    const cache = new ContextStatusCache();
    const keys = [
      contextKey('host', 'a', null), contextKey('host', 'b', null),
      contextKey('host', 'a', 'same'), contextKey('other', 'a', 'same')
    ];
    await Promise.all(keys.map((key, i) => cache.load(key, '', false, async () => status(String(i)))));
    expect(keys.map(key => cache.get(key)?.data?.rawText)).toEqual(['0', '1', '2', '3']);
    expect(cache.get(null)).toBeUndefined();
  });

  it('ignores a delayed passive read after a refresh and coalesces duplicate requests', async () => {
    const cache = new ContextStatusCache();
    const key = contextKey('host', 'ws', 'session');
    const ignored = vi.fn(async () => status('duplicate'));
    let finish!: (value: CtxStatusResult) => void;
    const old = cache.load(key, 'idle:1', false, () => new Promise(resolve => { finish = resolve; }));
    await cache.load(key, 'idle:1', false, ignored);
    const active = cache.load(key, 'idle:1', true, async () => status('fresh'));
    await cache.load(key, 'idle:1', true, ignored);
    await active;
    finish(status('late'));
    await old;
    expect(cache.get(key)).toMatchObject({ loading: false, error: null, data: { rawText: 'fresh' } });
    await cache.load(key, 'idle:1', false, ignored);
    expect(ignored).not.toHaveBeenCalled();
    await cache.load(key, 'idle:2', false, async () => status('new turn'));
    expect(cache.get(key)?.data?.rawText).toBe('new turn');
  });

  it('bounds retained history and never recreates evicted entries from stale failures', async () => {
    const cache = new ContextStatusCache();
    let fail!: (error: Error) => void;
    const old = cache.load('old', '', false, () => new Promise((_, reject) => { fail = reject; }));
    for (let i = 0; i < 16; i++) await cache.load(String(i), '', false, async () => status('latest'));
    fail(new Error('offline'));
    await old;
    expect(cache.get('old')).toBeUndefined();
    await cache.load('15', '', true, async () => { throw new Error('cannot refresh'); });
    expect(cache.get('15')).toMatchObject({ loading: false, error: 'cannot refresh', data: { rawText: 'latest' } });
  });
});
