import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageService, type UsageRequest } from '../usage/service.js';

class Reader extends EventEmitter {
  readonly sent: UsageRequest[] = [];
  ref = vi.fn();
  unref = vi.fn();
  terminate = vi.fn(async () => 0);
  postMessage(request: UsageRequest) {
    this.sent.push(request);
  }
  complete(i: number) {
    const { id, range } = this.sent[i]!;
    this.emit('message', { id, data: { range } });
  }
}

function setup() {
  const readers: Reader[] = [];
  const service = new UsageService('temporary sessions', () => {
    const worker = new Reader();
    readers.push(worker);
    return worker as unknown as Worker;
  });
  return { readers, service };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Host usage background reader', () => {
  it('shares a single worker reply for concurrent readers of one range, without caching completed results', async () => {
    const { readers, service } = setup();
    const requests = Array.from({ length: 48 }, () => service.report('all', true));
    const reader = readers[0]!;
    expect(reader.sent).toHaveLength(1);
    reader.complete(0);
    const results = await Promise.all(requests);
    expect(new Set(results).size).toBe(1);
    const again = service.report('all');
    expect(reader.sent).toHaveLength(2);
    reader.complete(1);
    expect(await again).not.toBe(results[0]);
    await service.close();
  });

  it('keeps refresh and invalidation boundaries when older requests finish late', async () => {
    const { readers, service } = setup();
    const initial = service.report(30);
    const manual = service.report(30, true);
    const joined = service.report(30);
    service.invalidate();
    const latest = service.report(30);
    const reader = readers[0]!;
    expect(reader.sent).toMatchObject([
      { refresh: false, invalidated: false }, { refresh: true, invalidated: false },
      { refresh: false, invalidated: true }
    ]);
    reader.complete(1);
    expect(await joined).toBe(await manual);
    reader.complete(0);
    expect(await initial).not.toBe(await manual);
    const current = service.report(30);
    expect(reader.sent).toHaveLength(3);
    reader.complete(2);
    expect(await current).toBe(await latest);
    expect(await latest).not.toBe(await manual);
    await service.close();
  });

  it('starts lazily, matches out-of-order results, and retires only an idle reader', async () => {
    vi.useFakeTimers();
    const { readers, service } = setup();
    await expect(service.report(0 as 1)).rejects.toThrow(/时间范围/);
    service.invalidate();
    expect(readers).toHaveLength(0);
    const day = service.report(1);
    const week = service.report(7, true);
    expect(readers).toHaveLength(1);
    const reader = readers[0]!;
    expect(reader.sent).toMatchObject([
      { range: 1, invalidated: true, refresh: false }, { range: 7, invalidated: false, refresh: true }
    ]);
    reader.complete(1);
    await expect(week).resolves.toEqual({ range: 7 });
    vi.advanceTimersByTime(125_000);
    expect(reader.terminate).not.toHaveBeenCalled();
    reader.complete(0);
    await expect(day).resolves.toEqual({ range: 1 });
    expect(reader.unref).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(90_000);
    service.invalidate();
    const next = service.report('all');
    expect(reader.sent[2]?.invalidated).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(reader.terminate).not.toHaveBeenCalled();
    reader.complete(2);
    await next;
    vi.advanceTimersByTime(120_000);
    expect(reader.terminate).toHaveBeenCalledOnce();
    const reopened = service.report();
    expect(readers).toHaveLength(2);
    readers[1]!.complete(0);
    await expect(reopened).resolves.toEqual({ range: 30 });
    await service.close();
  });

  it('recovers from errors and exits without accepting late replies or hanging clients', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { readers, service } = setup();
    const initial = service.report(7);
    const old = readers[0]!;
    old.emit('message', { id: old.sent[0]!.id, error: 'unavailable' });
    await expect(initial).rejects.toThrow(/unavailable/);
    const requests = [service.report(30), service.report(365)];
    old.emit('error', new Error('reader failed'));
    for (const req of requests) await expect(req).rejects.toThrow(/已中断/);
    const retry = service.report(1);
    old.emit('exit', 1);
    old.complete(1);
    readers[1]!.complete(0);
    await expect(retry).resolves.toEqual({ range: 1 });
    const aborted = service.report(90);
    await service.close();
    await expect(aborted).rejects.toThrow(/已中断/);
    expect(old.terminate).toHaveBeenCalledOnce();
    expect(readers[1]!.terminate).toHaveBeenCalledOnce();
  });

  it('rejects every waiter on a failed transfer and lets the next reader retry the same range', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { readers, service } = setup();
    const requests = Promise.allSettled([service.report(7), service.report(7)]);
    const old = readers[0]!;
    old.emit('messageerror', new Error('reply could not be cloned'));
    expect((await requests).map(r => r.status)).toEqual(['rejected', 'rejected']);
    const retry = service.report(7);
    old.complete(0);
    readers[1]!.complete(0);
    await expect(retry).resolves.toEqual({ range: 7 });
    await service.close();
  });
});
