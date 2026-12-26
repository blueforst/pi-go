import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostUsageIndex } from '../usage/index.js';
import { SessionUsageReader, type SessionRows } from '../usage/sessionRows.js';

let root: string;
let index: HostUsageIndex;
let now: Date;
const at = (day: number, hour = 12) => new Date(2026, 2, day, hour, 5);
const write = (name: string, ...entries: unknown[]) => {
  const file = path.join(root, name + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map(e => JSON.stringify(e) + '\r\n').join(''));
  return file;
};
const user = (id: string, day = 10) => ({
  type: 'message', id, timestamp: at(day).toISOString(), message: { role: 'user', content: 'do not disclose this text' }
});
const response = (id: string, day = 10, usage: unknown = { input: 30, output: 10, cacheRead: 50, cacheWrite: 10, cost: { total: 0.5 } },
  model = 'one', provider = 'alpha', hour = 13) => ({
  type: 'message', id, timestamp: at(day, hour).toISOString(),
  message: { role: 'assistant', model, provider, usage, content: [{ type: 'text', text: 'private response' }] }
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-go-使用统计-'));
  now = at(10, 23);
  index = new HostUsageIndex(root, () => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('usage of current Host', () => {
  it('aggregates every model response, cache costs and unpriced usage without returning private content', async () => {
    const first = response('a1', 9);
    write('project A/original', { type: 'session', cwd: '/secret' }, user('u', 9), first,
      response('a2', 9, { input: 10, output: 20, cost: { input: 0.25, output: 0.5 } }, 'two'));
    write('project A/branch', { type: 'session', parentSession: '/secret/original' }, user('u', 9), { ...first, parentId: 'new' },
      user('u2'), response('a3', 10, { totalTokens: 50 }, 'one', 'beta'));
    write('agents/subagent', { type: 'session', isSubagent: true },
      response('a4', 10, { totalTokens: 20, cost: 0 }, 'two'),
      { type: 'message', message: { role: 'toolResult', usage: { totalTokens: 1000, cost: 50 } } });
    const r = await index.report();
    expect(r.totals).toEqual({
      input: 40, output: 30, cacheRead: 50, cacheWrite: 10,
      requests: 4, pricedRequests: 3, totalTokens: 200, totalCost: 1.25
    });
    expect(r.turns).toBe(2);
    expect(r.models).toHaveLength(3);
    expect(r.providers).toMatchObject([
      { provider: 'alpha', totalTokens: 150, requests: 3, totalCost: 1.25 },
      { provider: 'beta', totalTokens: 50, requests: 1, pricedRequests: 0 }
    ]);
    expect(r.diagnostics.duplicates).toBe(2);
    expect(r.calendar.map(d => d.totalTokens)).toEqual([130, 70]);
    expect(r.currentStreak).toBe(2);
    expect(r.peakDay).toMatchObject({ date: '2026-03-09', totalTokens: 130 });
    expect(JSON.stringify(r)).not.toMatch(/private response|secret|disclose|original|project A/);
  });

  it('uses the Host calendar through DST, midnight and exact range boundaries', async () => {
    write('file', response('pre', 3, undefined, 'one', 'alpha', 23),
      ...[4, 5, 6, 7, 8, 9].map(day => response(String(day), day, undefined, 'one', 'alpha', 0)),
      response('after', 10, undefined, 'one', 'beta', 0));
    const r = await index.report(7);
    expect(r.trend.map(t => t.date)).toEqual(['04', '05', '06', '07', '08', '09', '10'].map(d => '2026-03-' + d));
    expect(r.startDate).toBe('2026-03-04');
    expect(r.activeDays).toBe(7);
    expect(r.currentStreak).toBe(8);
    expect(r.longestStreak).toBe(8);
    expect(r.totals.totalTokens).toBe(700);
    const today = await index.report(1);
    expect(today.trend).toHaveLength(24);
    expect(today.trend[0]?.totalTokens).toBe(100);
    expect(today.sessions).toBe(1);
    now = at(11, 0);
    expect((await index.report(1)).sessions).toBe(0);
    expect((await index.report(1)).currentStreak).toBe(8);
    now = at(12, 0);
    expect((await index.report(7)).currentStreak).toBe(0);
  });

  it('uses the next Host-local hour or midnight even when an earlier report is still cached', async () => {
    now = new Date(2026, 2, 8, 0, 59, 59);
    const tomorrow = new Date(2026, 2, 9, 0, 0, 0).toISOString();
    expect((await index.report(7)).nextBoundaryAt).toBe(tomorrow);
    expect((await index.report(1)).nextBoundaryAt).toBe(new Date(2026, 2, 8, 1).toISOString());
    now = new Date(2026, 2, 8, 1, 0, 1);
    expect((await index.report(1)).nextBoundaryAt).toBe(new Date(2026, 2, 8, 2).toISOString());
    now = new Date(2026, 2, 8, 23, 59, 59);
    expect((await index.report(1)).nextBoundaryAt).toBe(tomorrow);
    now = new Date(2026, 2, 9, 0, 0, 1);
    expect((await index.report(7)).endDate).toBe('2026-03-09');
  });

  it('refreshes external-only writes on demand or after 30 seconds, and Host activity immediately', async () => {
    const file = write('external', response('first'));
    const snapshot = await index.report('all');
    const append = (id: string) => fs.appendFileSync(file, JSON.stringify(response(id)) + '\n');
    append('external-1');
    now = new Date(now.getTime() + 5_000);
    expect((await index.report(1)).generatedAt).toBe(snapshot.generatedAt);
    expect((await index.report(1, true)).totals.requests).toBe(2);
    append('external-2');
    now = new Date(now.getTime() + 30_000);
    expect((await index.report(7)).totals.requests).toBe(3);
    append('completed-turn');
    index.invalidate();
    expect((await index.report(7)).totals.requests).toBe(4);
  });

  it('picks up appends, replacements, deletions and repairs without double counting', async () => {
    const file = write('log', response('first'));
    const scan = vi.spyOn(SessionUsageReader.prototype, 'scan');
    const [a, b] = await Promise.all([index.report(7, true), index.report(30, true)]);
    expect(scan).toHaveBeenCalledOnce();
    expect(a.totals.totalTokens).toBe(b.totals.totalTokens);
    fs.appendFileSync(file, '{"type":');
    expect((await index.report(30, true)).diagnostics.invalidEntries).toBe(1);
    fs.appendFileSync(file, JSON.stringify(response('second')).slice('{"type":'.length));
    expect((await index.report(30, true)).totals.requests).toBe(2);
    expect((await index.report(30)).diagnostics.invalidEntries).toBe(0);
    fs.renameSync(file, file + '.bak');
    write('log', response('replacement', 5));
    expect((await index.report(1, true)).totals.requests).toBe(0);
    fs.unlinkSync(file);
    expect((await index.report('all', true)).totals.requests).toBe(0);
  });

  it('resumes a large live session after a whole record, keeping the model fallback and no prompt text', async () => {
    const file = write('live', user('u1'), response('one'),
      { type: 'message', message: { role: 'toolResult', content: 'private'.repeat(50_000) } },
      { type: 'model_change', modelId: 'next', provider: 'beta' });
    const reader = new SessionUsageReader(root);
    const snapshots: SessionRows[] = [];
    const read = () => reader.scan(async session => { snapshots.push(session); }, true);
    await read();
    const second = response('two', 10, undefined, '', '');
    const append = (value: string) => fs.appendFileSync(file, value);
    append(JSON.stringify(second) + '\r\n');
    await read();
    expect(snapshots[1]!.rows[0]).toBe(snapshots[0]!.rows[0]);
    expect(snapshots[0]!.rows).toHaveLength(2);
    expect(snapshots[1]!.rows).toHaveLength(3);
    expect(snapshots[1]!.rows.at(-1)?.usage).toMatchObject({ provider: 'beta', model: 'next' });
    expect(JSON.stringify(snapshots)).not.toContain('private');
    append('{"type":');
    await read();
    expect(snapshots.at(-1)?.invalidEntries).toBe(1);
    append(JSON.stringify(response('repair')).slice('{"type":'.length) + '\n');
    await read();
    expect(snapshots.at(-1)?.invalidEntries).toBe(0);
    expect(snapshots.at(-1)?.rows).toHaveLength(4);
  });

  it('rechecks a large file after external replacement, rewrite, truncation or manual refresh', async () => {
    const tool = { type: 'message', message: { role: 'toolResult', content: 'x'.repeat(310_000) } };
    const file = write('big', response('before'), tool);
    expect((await index.report(7)).totals.requests).toBe(1);
    const live = async () => {
      index.invalidate();
      return (await index.report(7)).totals.requests;
    };
    write('big', user('changed'), tool, tool);
    expect(await live()).toBe(0);
    fs.renameSync(file, file + '.old');
    write('big', user('changed'), response('replaced'), tool, tool, tool);
    expect(await live()).toBe(1);
    write('big', tool, response('first'), tool, response('end'));
    expect(await live()).toBe(2);
    fs.appendFileSync(file, JSON.stringify(response('tail')) + '\n');
    expect(await live()).toBe(3);
    // Rewrite the interior in place with a matching prefix and suffix.
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('"first"', '"other"').replace('"assistant"', '"ignoredxx"') + '\n');
    await live();
    expect((await index.report(7, true)).totals.requests).toBe(2);
    fs.truncateSync(file, 0);
    expect(await live()).toBe(0);
  });

  it('verifies resumed rows within 30 seconds even when new replies keep arriving', async () => {
    const file = write('long', response('first'), { type: 'ignored', payload: 'x'.repeat(320_000) });
    const scan = vi.spyOn(SessionUsageReader.prototype, 'scan');
    for (const elapsed of [0, 8, 14, 29, 30]) {
      now = new Date(at(10, 23).getTime() + elapsed * 1000);
      fs.appendFileSync(file, JSON.stringify(response('id-' + elapsed)) + '\n');
      index.invalidate();
      await index.report('all');
    }
    expect(scan.mock.calls.map(([, live]) => live)).toEqual([false, true, true, true, false]);
    expect((await index.report('all')).totals.requests).toBe(6);
    index.invalidate();
    const [live, manual] = await Promise.all([index.report(30), index.report(30, true)]);
    expect(live.totals).toEqual(manual.totals);
    expect(scan.mock.calls.slice(-2).map(([, live]) => live)).toEqual([true, false]);
  });

  it('bounds parallel reads, isolates large sessions and publishes rows in file order despite errors', async () => {
    const reader = new SessionUsageReader(root);
    const paths = Array.from({ length: 139 }, (_, i) => write('session-' + i, user(String(i))));
    const large = paths[4]!;
    fs.appendFileSync(large, JSON.stringify({ type: 'tool', data: 'a'.repeat(150_000) }) + '\n');
    const unavailable = paths[77]!;
    const order = fs.readdirSync(root).map(name => path.join(root, name)).filter(file => file !== unavailable);
    const load = reader['load'].bind(reader);
    const running = new Set<string>();
    let peak = 0;
    let overlap = false;
    reader['load'] = async (file, stat, live) => {
      running.add(file);
      peak = Math.max(peak, running.size);
      if (running.has(large) && running.size > 1) overlap = true;
      try {
        if (file === unavailable) throw new Error('unreadable');
        if (file === order[0]) await new Promise(resolve => setTimeout(resolve, 10));
        return await load(file, stat, live);
      } finally {
        running.delete(file);
      }
    };
    const observed: string[] = [];
    const unreadable = await reader.scan(async session => {
      const id = Number(session.rows[0]!.unique!.split(':').pop());
      observed.push(paths[id]!);
    });
    expect(unreadable).toBe(1);
    expect(observed).toEqual(order);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(overlap).toBe(false);
    expect(running.size).toBe(0);
  });

  it.each([{ files: 2, rows: 10 }, { files: 8, rows: 4 }])(
    'keeps unchanged files cached when a scan exceeds the budget %j', async limits => {
      const reader = new SessionUsageReader(root, limits);
      const files = ['a', 'b', 'c'].map(name => write(name, user(name), response(name)));
      const scan = async () => {
        const parsed = new Set<object>();
        await reader.scan(async session => { parsed.add(session); });
        return parsed;
      };
      const first = await scan();
      const next = await scan();
      expect(first.size).toBe(3);
      expect(next.size).toBe(3);
      expect([...next].filter(item => first.has(item))).toHaveLength(2);
      fs.unlinkSync(files[0]!);
      await scan();
      const stable = await scan();
      const last = await scan();
      expect(last.size).toBe(2);
      expect([...last].every(item => stable.has(item))).toBe(true);
    }
  );

  it('retires an in-flight snapshot after changes and shares the next scan between devices', async () => {
    const file = write('changing', response('first'));
    const original = SessionUsageReader.prototype.scan;
    let resume!: () => void;
    let read!: () => void;
    const doneReading = new Promise<void>(resolve => { read = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const scan = vi.spyOn(SessionUsageReader.prototype, 'scan')
      .mockImplementationOnce(async function(this: SessionUsageReader, accept) {
        const count = await original.call(this, accept);
        read();
        await gate;
        return count;
      });
    const old = index.report(7);
    await doneReading;
    fs.appendFileSync(file, JSON.stringify(response('second')) + '\n');
    index.invalidate();
    const next = Promise.all([index.report(7), index.report(30), index.report('all')]);
    expect(scan).toHaveBeenCalledOnce();
    resume();
    expect((await old).totals.requests).toBe(1);
    for (const report of await next) expect(report.totals.requests).toBe(2);
    expect(scan).toHaveBeenCalledTimes(2);
    expect((await index.report(7)).totals.requests).toBe(2);
    fs.unlinkSync(file);
    index.invalidate();
    expect((await index.report(7)).totals.requests).toBe(0);
    expect(scan).toHaveBeenCalledTimes(3);
  });

  it('counts missing dates only in all time, keeps provider fallback, ignores symlinks, and reads UTF-8 across chunks', async () => {
    const entry = response('no-date');
    const msg = response('fallback').message;
    const file = write('unicode', { type: 'model_change', provider: 'p', modelId: 'm' },
      { ...entry, timestamp: 'invalid' },
      { type: 'message', message: { ...msg, model: null, provider: null, timestamp: at(10).getTime(), content: '测\u2028试'.repeat(80_000) } },
      { type: 'message', message: { role: 'assistant', content: [] } });
    fs.symlinkSync(root, path.join(root, 'loop'), 'junction');
    fs.writeFileSync(file + '.tmp', JSON.stringify(response('ignored')));
    const r = await index.report(30);
    expect(r.models).toMatchObject([{ provider: 'p', model: 'm', totalTokens: 100 }]);
    expect(r.diagnostics).toMatchObject({ invalidEntries: 0, missingDates: 1, missingUsage: 1 });
    expect((await index.report('all')).totals.totalTokens).toBe(200);
    await expect(index.report(-1 as 7)).rejects.toThrow(/时间范围/);
  });

  it('counts large inline image prompts once and ignores large tool dumps without losing the following usage', async () => {
    const data = 'A'.repeat(704_000);
    const content = [{ type: 'image', mimeType: 'image/png', data }];
    const image = { ...user('image'), message: { role: 'user', content } };
    const tool = { ...user('tool'), message: { role: 'toolResult', content } };
    const file = write('large', image, tool, response('answer'));
    fs.appendFileSync(file, JSON.stringify({ ...image, id: 'truncated' }).slice(0, -40));
    const r = await index.report(30);
    expect(r.turns).toBe(1);
    expect(r.totals.totalTokens).toBe(100);
    expect(r.diagnostics.invalidEntries).toBe(1);
  });

  it('conserves totals while bounding long trends and high-cardinality model series', async () => {
    write('many', ...Array.from({ length: 305 }, (_, i) => response('x' + i, 10 - i * 3, undefined, 'm' + i, 'p' + i)));
    const r = await index.report('all');
    expect(r.calendar.length).toBeLessThanOrEqual(365);
    expect(r.trend.length).toBeLessThanOrEqual(90);
    expect(r.models.at(-1)?.other).toBe(true);
    expect(r.providers.at(-1)?.other).toBe(true);
    expect(r.totals.totalTokens).toBe(30500);
    expect(r.models.reduce((sum, m) => sum + m.totalTokens, 0)).toBe(30500);
    expect(r.trend.flatMap(b => b.series).reduce((sum, s) => sum + s[1], 0)).toBe(30500);
    expect(r.trend.reduce((sum, b) => sum + b.totalCost, 0)).toBe(152.5);
  });
});
