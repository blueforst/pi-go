import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPACT_PAGE_INPUT_BYTES, LineSplitter0x0A, ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { liveEventSplitter } from '../jsonl-lines.js';
import { EventRingBuffer } from '../ring-buffer.js';
import { SessionPool } from '../session-pool.js';

describe('Long session resource bounds', () => {
  let dir: string;
  let file: string;
  let indexer: ReadOnlySessionIndexer;
  const user = (id: string) =>
    JSON.stringify({ type: 'message', id, message: { role: 'user', content: id } });
  const header = JSON.stringify({ type: 'session', id: 's' });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-index-'));
    file = path.join(dir, 's.jsonl');
    indexer = new ReadOnlySessionIndexer(dir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves totals from a loaded page without scanning the tree, including old compactions and appends', async () => {
    const assistant = (usage: unknown) => JSON.stringify({
      type: 'message', message: { role: 'assistant', content: 'private answer', usage }
    });
    const compact = JSON.stringify({ type: 'compaction', summary: 'private context' });
    const tool = JSON.stringify({ type: 'message', message: { role: 'toolResult', content: 'tool output' } });
    fs.writeFileSync(file, [
      header, user('first'), assistant({ input: 11, cacheRead: 20, cacheWrite: 3, output: 4, cost: { total: 0.5 } }),
      compact, ...Array(450).fill(tool), user('second'), assistant({ output: 6 }), ''
    ].join('\n'));
    const summary = () => indexer.buildSessionTreeAsync('s', undefined, true);
    indexer.readSessionPage('s', { tailTurns: 1 });
    const read = vi.spyOn(fs, 'readSync');
    const first = await summary();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(indexer['treeCache'].size).toBe(0);
    expect(first).toMatchObject({
      sessionId: 's', nodes: [], totalCompactions: 1,
      usage: { totalInput: 11, totalOutput: 10, cacheRead: 20, cacheWrite: 3,
        totalTokens: 44, totalCost: 0.5, latestInput: 34, turnCount: 2 }
    });
    expect(JSON.stringify(first)).not.toContain('private');
    expect(indexer.buildSessionTree('s').usage).toEqual(first.usage);
    fs.appendFileSync(file, [compact, user('third'), assistant({ input: 43, output: 7 }), ''].join('\n'));
    const next = await summary();
    expect(next).toMatchObject({ totalCompactions: 2, usage: { totalTokens: 94, latestInput: 43, turnCount: 3 } });
    expect(next.usage).toEqual(indexer.buildSessionTree('s').usage);
    expect(first.usage.totalTokens).toBe(44);
    fs.writeFileSync(file, [header, user('after rewind'), ''].join('\n'));
    expect(await summary()).toMatchObject({ totalCompactions: 0, usage: { totalTokens: 0, turnCount: 1 } });
  });

  it('ignores non-event stdout without advancing the replay cursor or worker progress', () => {
    const events: unknown[] = [];
    const pool = new SessionPool({ indexer, forceMock: true, onEvent: (_, e) => events.push(e.event) });
    try {
      const worker = pool.ensureWorker('s', dir, { create: true });
      const feed = (line: string) =>
        (pool as unknown as { handleWorkerLine(w: unknown, s: string): void }).handleWorkerLine(worker, line);
      const before = worker.lastProgressAt;
      for (const line of ['ordinary output', 'null', '1', '"hello"', '[]', '{}', '{"type":0}', '{"type":"  "}']) {
        feed(line);
      }
      expect(worker.lastProgressAt).toBe(before);
      expect(events).toEqual([]);
      feed('{"type":"agent_start"}');
      feed('{"type":"agent_end"}');
      expect(worker.ring.maxSeq).toBe(2);
      expect(worker.running).toBe(false);
    } finally {
      pool.stopAll();
    }
  });

  it('keeps malformed JSON values out of history without shifting cursors or authorizing a rewind', () => {
    const original = ['null', header, '[]', user('first'), '3', user('second'), ''].join('\n');
    fs.writeFileSync(file, original);
    expect(indexer.resolveSessionFile('s').status).toBe('found');
    expect(indexer.readSessionEntries('s').map(e => e.type)).toEqual(['session', 'message', 'message']);
    for (const compactToolResults of [true, false]) {
      const page = indexer.readSessionPage('s', { tailTurns: 1, compactToolResults });
      expect(page).toMatchObject({ totalEntries: 6, totalTurns: 2, startEntryIndex: 5 });
      const older = indexer.readSessionPage('s', { beforeEntryIndex: 5, tailTurns: 1, compactToolResults });
      expect(older.entries.map(e => e.type)).toEqual(['session', 'message']);
    }
    expect(() => indexer.prepareRewind('s', { entryId: 'first' })).toThrow('REWIND_INVALID_JSONL');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('skips zero-filled spans without joining them or losing valid turns on either side', async () => {
    const broken = '{"type":"message","text":"' + '\0'.repeat(2 ** 21) + '"}';
    const diagnostics = 'extension: ' + 'x'.repeat(2 ** 20) + user('embedded');
    const original = [header, user('first'), broken, diagnostics, user('last'), ''].join('\r\n');
    fs.writeFileSync(file, original);
    const concat = vi.spyOn(Buffer, 'concat');
    const tail = await indexer.readSessionPageAsync('s', { tailTurns: 1, compactToolResults: true });
    const older = await indexer.readSessionPageAsync('s', { beforeEntryIndex: 4, tailTurns: 1 });
    const entries = indexer.readSessionEntries('s');
    const tree = await indexer.buildSessionTreeAsync('s');
    const maxJoined = Math.max(0, ...concat.mock.calls.map(([parts]) => parts.reduce((n, p) => n + p.length, 0)));
    concat.mockRestore();
    expect(maxJoined).toBeLessThan(128 * 1024);
    expect(tail).toMatchObject({ totalEntries: 5, totalTurns: 2, startEntryIndex: 4 });
    expect(older.entries.map(e => e.id)).toEqual(['s', 'first']);
    expect(tail.entries.map(e => e.id)).toEqual(['last']);
    expect(entries.map(e => e.id)).toEqual(['s', 'first', 'last']);
    expect(tree.nodes.map(e => e.id)).toEqual(['first', 'last']);
    expect(() => indexer.prepareRewind('s', { entryId: 'last' })).toThrow('REWIND_INVALID_JSONL');
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
  });

  it('bounds nested tool previews without dropping the event, the whole page or original details', () => {
    const depth = 500;
    const nested = '['.repeat(depth) + '"payload"' + ']'.repeat(depth);
    const message = '{"type":"message","message":{"role":"toolResult","details":' + nested + '}}';
    fs.writeFileSync(file, [header, user('first'), message, ''].join('\n'));
    const compact = indexer.readSessionPage('s', { tailTurns: 1, compactToolResults: true });
    expect(compact.entries).toHaveLength(3);
    expect(JSON.stringify(compact.entries.at(-1))).toContain('omitted deeply nested');
    expect(JSON.stringify(indexer.readSessionEntries('s').at(-1))).toContain(nested);
  });

  it('keeps byte offsets and raw cursors across malformed lines, large UTF-8, CRLF and incomplete appends', () => {
    const big = '好\u2028\u2029'.repeat(60000);
    const status = JSON.stringify({ type: 'custom', customType: 'ctx-status', data: { text: 'ok' } });
    const lines = [
      header,
      user('a'),
      'bad',
      user(big),
      status,
      user('compaction').replace('"role":', '"role" :  ')
    ];
    fs.writeFileSync(file, lines.join('\r\n\r\n'));
    const tail = indexer.readSessionPage('s', { tailTurns: 1 });
    expect(tail).toMatchObject({ totalEntries: 6, totalTurns: 3, startEntryIndex: 5, totalCompactions: 0 });
    expect(tail.entries.map((e) => e.id)).toEqual(['compaction']);
    const prev = indexer.readSessionPage('s', { tailTurns: 1, beforeEntryIndex: tail.startEntryIndex });
    expect(prev.entries[0]?.id === big).toBe(true);
    expect(prev.startEntryIndex).toBe(3);
    expect(indexer.readSessionPage('s', { tailTurns: 1, beforeEntryIndex: 4 }).entries).toHaveLength(1);
    expect(indexer.readSessionPage('s', { beforeEntryIndex: 0 }).entries).toEqual([]);
    expect(indexer.readLatestCtxStatus('s')).toMatchObject({ count: 5, entry: { text: 'ok' } });
    fs.appendFileSync(file, '\n{"type":"compac');
    expect(indexer.readSessionPage('s', { tailTurns: 1 }).totalCompactions).toBe(0);
    fs.appendFileSync(file, 'tion"}\n' + user('new') + '\n');
    expect(indexer.readSessionPage('s', { tailTurns: 1 })).toMatchObject({
      totalCompactions: 1,
      totalTurns: 4,
      startEntryIndex: 7
    });
    fs.writeFileSync(file, header + '\n' + user('reset') + '\n');
    expect(indexer.readSessionPage('s', { tailTurns: 1 })).toMatchObject({
      totalTurns: 1,
      startEntryIndex: 0
    });
    expect(indexer.readLatestCtxStatus('s').entry).toBeNull();
  });

  it('applies a soft byte budget in both directions but never splits an oversized turn or raw export', () => {
    const large = (id: string, size: number) => JSON.stringify({
      type: 'message', id, message: { role: 'assistant', content: 'x'.repeat(size) }
    });
    const oversized = COMPACT_PAGE_INPUT_BYTES + 1024;
    fs.writeFileSync(file, [header, user('a'), large('r1', 2048), user('b'),
      large('r2', oversized), user('c'), large('r3', 2048), ''].join('\n'));
    const opts = { tailTurns: 40, maxEntries: 240, compactToolResults: true };
    const latest = indexer.readSessionPage('s', opts);
    expect(latest.entries.map(e => e.id)).toEqual(['c', 'r3']);
    const middle = indexer.readSessionPage('s', { ...opts, beforeEntryIndex: latest.startEntryIndex });
    expect(middle.entries.map(e => e.id)).toEqual(['b', 'r2']);
    expect(middle.entries[1]?.message?.content).toHaveLength(oversized);
    const first = indexer.readSessionPage('s', { ...opts, beforeEntryIndex: middle.startEntryIndex });
    expect(first.entries.map(e => e.id)).toEqual(['s', 'a', 'r1']);
    expect(first.hasMore).toBe(false);
    const next = indexer.readSessionPage('s', { ...opts, afterEntryIndex: first.endEntryIndex });
    expect(next.entries.map(e => e.id)).toEqual(['b', 'r2']);
    const end = indexer.readSessionPage('s', { ...opts, afterEntryIndex: next.endEntryIndex });
    expect(end.entries.map(e => e.id)).toEqual(['c', 'r3']);
    expect(end.hasNewer).toBe(false);
    expect(indexer.readSessionPage('s', { ...opts, rangesOnly: true }).turnRanges).toHaveLength(3);
    expect(indexer.readSessionPage('s', { ...opts, compactToolResults: false }).entries).toHaveLength(7);
  });

  // Advance the slice clock deterministically. Queue work after the file is
  // opened, not during the earlier (also asynchronous) directory lookup.
  function duringFirstIndex(action: () => void, warm = false) {
    fs.writeFileSync(file, [header, ...Array.from({ length: 512 }, (_, i) => user('u' + i)), ''].join('\n'));
    expect(indexer.findSessionFile('s')).toBe(file);
    if (warm) indexer.readSessionPage('s', { rangesOnly: true });
    let tick = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (tick += 3));
    const open = fs.openSync;
    let handle = -1;
    const ran = new Promise<void>((resolve, reject) => {
      vi.spyOn(fs, 'openSync').mockImplementationOnce((...args) => {
        handle = open(...args);
        setImmediate(() => {
          try { action(); resolve(); } catch (e) { reject(e); }
        });
        return handle;
      });
    });
    const reads = vi.spyOn(fs, 'readSync');
    const closed = vi.spyOn(fs, 'closeSync');
    return {
      ran, closed: () => closed.mock.calls.some(([fd]) => fd === handle),
      largeReads: () => reads.mock.calls.filter(args => Number(args.at(3)) > 8192).length
    };
  }

  it.each(['forward', 'backward', 'tree'] as const)('can cancel an in-progress %s read with a warm index', async type => {
    const controller = new AbortController();
    const probe = duringFirstIndex(() => controller.abort(), true);
    const read = (signal?: AbortSignal) => type === 'tree' ? indexer.buildSessionTreeAsync('s', signal)
      : indexer.readSessionPageAsync('s', type === 'forward' ? { firstTurn: 1 } : {}, signal);
    await expect(read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await probe.ran;
    expect(probe.closed()).toBe(true);
    expect(indexer['treeCache'].size).toBe(0);
    const complete = await read();
    expect('totalTurns' in complete ? complete.totalTurns : complete.usage.turnCount).toBe(512);
  });

  it.each(['forward', 'backward', 'tree'] as const)('discards stale %s data if a replacement changes the ID', async type => {
    const probe = duringFirstIndex(() => {
      fs.writeFileSync(file, [header.replace('"s"', '"other"'), user('unrelated'), ''].join('\n'));
    }, true);
    const result = await (type === 'tree' ? indexer.buildSessionTreeAsync('s')
      : indexer.readSessionPageAsync('s', type === 'forward' ? { firstTurn: 1 } : {}));
    await probe.ran;
    expect('totalTurns' in result ? result.totalTurns : result.usage.turnCount).toBe(0);
    expect(indexer.readSessionPage('other').entries.at(-1)?.id).toBe('unrelated');
  });

  it('shares only matching pages in flight and never retains response bodies between requests', async () => {
    const probe = duringFirstIndex(() => {}, true);
    const page = () => indexer.readSessionPageAsync('s', { tailTurns: 512, compactToolResults: true });
    const [one, two, latest] = await Promise.all([page(), page(), indexer.readSessionPageAsync('s', { tailTurns: 1 })]);
    await probe.ran;
    expect(one.entries.at(-1)?.id).toBe('u511');
    expect(two.entries).toEqual(one.entries);
    expect(latest.entries).toHaveLength(1);
    expect(probe.largeReads()).toBe(1);
    await page();
    expect(probe.largeReads()).toBe(2);
  });

  it.each(['latest', 'earlier', 'tree'] as const)('extends %s reads when more records arrive during a slice', async type => {
    const probe = duringFirstIndex(() => fs.appendFileSync(file, user('new') + '\n'), true);
    if (type === 'tree') {
      const result = await indexer.buildSessionTreeAsync('s');
      expect(result.usage.turnCount).toBe(513);
      expect(result.nodes.at(-1)?.id).toBe('new');
    } else {
      const opts = type === 'earlier' ? { beforeEntryIndex: 420 } : {};
      const result = await indexer.readSessionPageAsync('s', opts);
      expect(result.totalTurns).toBe(513);
      expect(result.entries.at(-1)?.id).toBe(type === 'earlier' ? 'u418' : 'new');
      expect(result.hasNewer).toBe(type === 'earlier');
    }
    await probe.ran;
    expect(probe.largeReads()).toBe(1);
    expect(probe.closed()).toBe(true);
  });

  it('discards a completed prefix if the old tail was rewritten before an append', async () => {
    const probe = duringFirstIndex(() => {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.replaceAll('u511', 'edit') + user('more') + '\n');
    }, true);
    const result = await indexer.readSessionPageAsync('s');
    await probe.ran;
    expect(result.entries.slice(-2).map(entry => entry.id)).toEqual(['edit', 'more']);
  });

  it('can finish queued page reads after the offset cache has been trimmed', async () => {
    fs.writeFileSync(file, [header, user('one'), ''].join('\n'));
    indexer.readSessionPage('s', { rangesOnly: true });
    const scan = indexer['indexScans'];
    const run = scan.run.bind(scan);
    vi.spyOn(scan, 'run').mockImplementationOnce((open, signal) => {
      indexer['summaryCache'].get(file)!.turnStarts = undefined;
      return run(open, signal);
    });
    const result = await indexer.readSessionPageAsync('s', { tailTurns: 1 });
    expect(result.entries.at(-1)?.id).toBe('one');
  });

  it('shares a cold foreground index and includes an append made between slices in every result', async () => {
    const probe = duringFirstIndex(() => fs.appendFileSync(file, user('new') + '\n'));
    const [page, summary, ctx] = await Promise.all([
      indexer.readSessionPageAsync('s', { tailTurns: 1 }),
      indexer.buildSessionTreeAsync('s', undefined, true),
      indexer.observeCtxStatus('s')
    ]);
    await probe.ran;
    expect(page.totalTurns).toBe(513);
    expect(page.entries.at(-1)?.id).toBe('new');
    expect(summary.usage.turnCount).toBe(513);
    expect(ctx.status.count).toBe(514);
    expect(ctx.changed()).toBe(false);
    expect(probe.largeReads()).toBe(1);
    expect(probe.closed()).toBe(true);
  });

  it.each(['delete', 'replace'] as const)('does not expose a stale history after %s between slices', async change => {
    const probe = duringFirstIndex(() => {
      fs.unlinkSync(file);
      if (change === 'replace') fs.writeFileSync(file, [header.replace('"s"', '"other"'), user('private'), ''].join('\n'));
    });
    const page = await indexer.readSessionPageAsync('s', { tailTurns: 1 });
    await probe.ran;
    expect(page.entries).toEqual([]);
    expect(page.totalTurns).toBe(0);
    expect(probe.closed()).toBe(true);
    if (change === 'replace') expect(indexer.readSessionPage('other').entries.at(-1)?.id).toBe('private');
  });

  it('closes a foreground scan on abort without publishing a partial index or poisoning retries', async () => {
    const controller = new AbortController();
    const probe = duringFirstIndex(() => controller.abort());
    await expect(indexer.readSessionPageAsync('s', { tailTurns: 1 }, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(probe.closed()).toBe(true);
    expect(indexer['summaryCache'].size).toBe(0);
    expect((await indexer.readSessionPageAsync('s', { rangesOnly: true })).totalTurns).toBe(512);
  });

  it('bounds concurrent open histories when many different cold sessions are selected together', async () => {
    const ids = Array.from({ length: 16 }, (_, i) => 'history-' + i);
    const body = Array.from({ length: 512 }, (_, i) => user('u' + i)).join('\n') + '\n';
    for (const id of ids) fs.writeFileSync(path.join(dir, id + '.jsonl'), body);
    const open = fs.openSync;
    const close = fs.closeSync;
    const files = new Set<number>();
    let peak = 0;
    let tick = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (tick += 3));
    vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = open(...args);
      files.add(fd);
      peak = Math.max(peak, files.size);
      return fd;
    });
    vi.spyOn(fs, 'closeSync').mockImplementation(fd => { files.delete(fd); close(fd); });
    const results = await Promise.all(ids.map(id => indexer.readSessionPageAsync(id, { tailTurns: 1 })));
    expect(results.every(page => page.totalTurns === 512 && page.entries.at(-1)?.id === 'u511')).toBe(true);
    expect(peak).toBeLessThanOrEqual(3); // Two histories plus a brief boundary or page read.
    expect(files.size).toBe(0);
    expect(indexer['pendingIndexes'].size).toBe(0);
  });

  function pauseDuringListScan(signal?: AbortSignal) {
    fs.writeFileSync(file, [header, ...Array.from({ length: 256 }, (_, i) => user('u' + i)), ''].join('\n'));
    let tick = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (tick += 3));
    const reads = vi.spyOn(fs, 'readSync');
    const scan = indexer.prepareSessionList(signal);
    expect(indexer.prepareSessionList()).toBe(scan);
    expect(reads).toHaveBeenCalled();
    clock.mockRestore();
    return { scan, reads };
  }

  it('closes the open history and discards partial offsets when shutting down', async () => {
    const controller = new AbortController();
    const closed = vi.spyOn(fs, 'closeSync');
    const { scan } = pauseDuringListScan(controller.signal);
    closed.mockClear();
    controller.abort();
    expect(await scan).toEqual([]);
    expect(closed).toHaveBeenCalled();
    await indexer.prepareSessionList();
    expect(indexer.readSessionPage('s', { rangesOnly: true }).totalTurns).toBe(256);
  });

  it('shares a cold sidebar scan and never overwrites a newer foreground title or turn index', async () => {
    const { scan, reads } = pauseDuringListScan();
    indexer.appendSessionName('s', 'updated while scanning', dir);
    fs.appendFileSync(file, user('new') + '\n');
    expect(indexer.readSessionPage('s', { tailTurns: 1 }).totalTurns).toBe(257);
    expect(await scan).toMatchObject([
      { id: 's', title: 'updated while scanning', messageCount: 257, preview: 'new' }
    ]);
    reads.mockClear();
    expect(indexer.listSessions([], new Set())).toMatchObject([
      { id: 's', title: 'updated while scanning', messageCount: 257, preview: 'new' }
    ]);
    const result = indexer.readSessionPage('s', { tailTurns: 1, rangesOnly: true });
    expect(result.turnRanges?.[0]?.userEntryId).toBe('new');
    expect(reads).not.toHaveBeenCalled();
  });

  it('leaves deleted sessions out of the list even if they had an open scan', async () => {
    const { scan } = pauseDuringListScan();
    fs.unlinkSync(file);
    expect(await scan).toEqual([]);
    expect(indexer.listSessions([], new Set())).toEqual([]);
    fs.writeFileSync(file, [header, user('replacement')].join('\n'));
    await indexer.prepareSessionList();
    expect(indexer.listSessions([], new Set())).toMatchObject([{ id: 's', messageCount: 1, preview: 'replacement' }]);
  });

  it('returns a coherent snapshot on an external append and a concurrent Host create', async () => {
    const { scan } = pauseDuringListScan();
    fs.appendFileSync(file, user('external') + '\n');
    const created = indexer.createSessionFile('created', dir);
    fs.appendFileSync(created, user('new chat') + '\n');
    const listings = await scan;
    expect(listings).toHaveLength(2);
    expect(listings).toContainEqual(expect.objectContaining({ id: 's', messageCount: 257, preview: 'external' }));
    expect(listings).toContainEqual(expect.objectContaining({ id: 'created', messageCount: 1, preview: 'new chat' }));
  });

  it('serves persisted turn ids and cursors without loading message bodies from a warm index', () => {
    const content = 'x'.repeat(1024 * 1024);
    const large = JSON.stringify({ type: 'message', message: { role: 'assistant', content } });
    fs.writeFileSync(file, [header, user('a'), user('b'), large, user('c'), ''].join('\n'));
    indexer.listSessions([], new Set());
    const reads = vi.spyOn(fs, 'readSync');
    const page = indexer.readSessionPage('s', { tailTurns: 2, rangesOnly: true });
    expect(page).toMatchObject({
      entries: [], totalTurns: 3, hasMore: true, startEntryIndex: 2, endEntryIndex: 5,
      turnRanges: [{ start: 2, end: 4, userEntryId: 'b' }, { start: 4, end: 5, userEntryId: 'c' }]
    });
    const forward = indexer.readSessionPage('s', { afterEntryIndex: 2, rangesOnly: true });
    expect(forward.turnRanges).toEqual(page.turnRanges);
    expect(reads).not.toHaveBeenCalled();
    expect(indexer.readSessionPage('s', { tailTurns: 2 }).entries[1]?.message?.content).toBe(content);
  });

  it('reads only the requested range on a warm index and reuses the existing prefix on append', () => {
    const data = JSON.stringify({
      type: 'message',
      message: { role: 'toolResult', content: 'x'.repeat(2 ** 20) }
    });
    fs.writeFileSync(file, [header, user('a'), data, user('b'), user('c'), ''].join('\n'));
    indexer.listSessions([], new Set());
    const reads = vi.spyOn(fs, 'readSync');
    const fullReads = vi.spyOn(fs, 'readFileSync');
    const tail = indexer.readSessionPage('s', { tailTurns: 1 });
    const older = indexer.readSessionPage('s', { tailTurns: 1, beforeEntryIndex: tail.startEntryIndex });
    expect(older.entries.map((e) => e.id)).toEqual(['b']);
    fs.appendFileSync(file, user('d') + '\n');
    expect(indexer.readSessionPage('s', { tailTurns: 1 }).entries.map((e) => e.id)).toEqual(['d']);
    expect(indexer.readLatestCtxStatus('s').count).toBe(6);
    expect(fullReads.mock.calls.some(([f]) => f === file)).toBe(false);
    expect(reads.mock.results.reduce((n, r) => n + Number(r.value), 0)).toBeLessThan(128 * 1024);
  });

  it('handles split codepoints, multiple lines per chunk and a final unterminated line', () => {
    const splitter = new LineSplitter0x0A();
    const input = Buffer.from('a\r\n\n好\u2028b\r\nc');
    const result = Array.from(input).flatMap((b) => splitter.push(Buffer.of(b)));
    expect([...result, ...splitter.flush()]).toEqual(['a', '好\u2028b', 'c']);
    expect(splitter.push(Buffer.from('1\n2\r\n'))).toEqual(['1', '2']);
  });

  it('bounds replay bytes, keeps a contiguous suffix and falls back on a gap', () => {
    const event = { text: '好' };
    const cost = Buffer.byteLength(JSON.stringify(event));
    const ring = new EventRingBuffer(64, 0, 'stream', cost * 2);
    for (let i = 0; i < 100; i++) ring.push(event);
    expect(ring.minSeq).toBe(99);
    expect(ring.replaySince(97).mode).toBe('snapshot');
    expect(ring.replaySince(98)).toMatchObject({ mode: 'delta', events: [{ seq: 99 }, { seq: 100 }] });
    expect(ring.push({ text: 'x'.repeat(1024) }).seq).toBe(101);
    expect(ring.replaySince(100).mode).toBe('snapshot');
    ring.push(event);
    expect(ring.replaySince(101)).toMatchObject({ mode: 'delta', events: [{ seq: 102 }] });
  });

  it('keeps delta payloads, stream ordering and final messages without retaining duplicate partials', () => {
    const events: unknown[] = [];
    const pool = new SessionPool({ indexer, forceMock: true, onEvent: (_, e) => events.push(e.event) });
    const worker = pool.ensureWorker('s', dir, { create: true });
    const feed = (event: unknown) =>
      (pool as unknown as { handleWorkerLine(w: unknown, s: string): void }).handleWorkerLine(
        worker,
        JSON.stringify(event)
      );
    const message = { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(80000) }] };
    for (const type of ['text_delta', 'thinking_delta', 'toolcall_delta']) {
      const update = { type, delta: '好', contentIndex: 1 };
      feed({ type: 'message_update', message, assistantMessageEvent: { ...update, partial: message } });
      expect(events.at(-1)).toEqual({ type: 'message_update', assistantMessageEvent: update });
    }
    feed({ type: 'message_end', message });
    expect(events.at(-1)).toEqual({ type: 'message_end', message });
    const replay = pool.replay('s', 0);
    expect(replay.mode === 'delta' && replay.events.map((e) => e.event)).toEqual(events);
    pool.stopAll();
  });

  it('sheds old tree maps while reusing unchanged results and rebuilding branches after an append', () => {
    const branch = (id: string) => JSON.stringify({
      type: 'message', id, parentId: 'root', message: { role: 'user', content: 'branch' }
    });
    fs.writeFileSync(file, [header, user('root'), branch('first'), ''].join('\n'));
    const initial = indexer.buildSessionTree('s');
    // Simulate a cache filled by older trees without parsing 250,000 JSON
    // entries in every test run.
    const trees = (indexer as unknown as {
      treeCache: Map<string, { childrenMap: Map<string, number>; depthById: Map<string, number> }>
    }).treeCache;
    const old = trees.get(file)!;
    for (let i = 0; i < 250_000; i++) old.childrenMap.set(String(i), 1);
    fs.writeFileSync(path.join(dir, 'new.jsonl'), [
      JSON.stringify({ type: 'session', id: 'new' }), user('root'), branch('new-branch'), ''
    ].join('\n'));
    indexer.buildSessionTree('new');
    expect(old.childrenMap.size).toBe(0);
    expect(old.depthById.size).toBe(0);
    expect(indexer.buildSessionTree('s')).toBe(initial);
    fs.appendFileSync(file, branch('second') + '\n');
    const refreshed = indexer.buildSessionTree('s');
    expect(refreshed).toEqual(new ReadOnlySessionIndexer(dir).buildSessionTree('s'));
    expect(refreshed.nodes.at(-1)?.depth).toBe(1);
  });

  it('updates buildSessionTree incrementally on append and matches a fresh full scan across forks and rewrites', () => {
    const bigTool = JSON.stringify({
      type: 'message',
      id: 't1',
      parentId: 'u1',
      message: { role: 'toolResult', content: [{ type: 'text', text: 'Z'.repeat(2 ** 20) }] }
    });
    const u1 = JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: 'first' } });
    const a1 = JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 't1',
      message: { role: 'assistant', content: 'ans1', usage: { input: 100, output: 20, totalTokens: 120 } }
    });
    fs.writeFileSync(file, [header, u1, bigTool, a1, ''].join('\n'));

    const initial = indexer.buildSessionTree('s');
    expect(initial.usage).toMatchObject({ totalInput: 100, totalOutput: 20, totalTokens: 120, latestInput: 100, turnCount: 1 });
    expect(initial.nodes.find((n) => n.id === 'a1')?.isLeaf).toBe(true);

    // Append a second turn + a forked branch off a1 and verify incremental read avoids re-scanning the 1 MiB prefix
    const reads = vi.spyOn(fs, 'readSync');
    const u2 = JSON.stringify({ type: 'message', id: 'u2', parentId: 'a1', message: { role: 'user', content: 'second' } });
    const a2 = JSON.stringify({
      type: 'message',
      id: 'a2',
      parentId: 'u2',
      message: { role: 'assistant', content: 'ans2', usage: { input: 250, output: 50, totalTokens: 300 } }
    });
    const forkU = JSON.stringify({ type: 'message', id: 'u3', parentId: 'a1', message: { role: 'user', content: 'forked' } });
    fs.appendFileSync(file, [u2, a2, forkU, ''].join('\n'));

    const updated = indexer.buildSessionTree('s');
    const bytesRead = reads.mock.results.reduce((n, r) => n + Number(r.value), 0);
    expect(bytesRead).toBeLessThan(64 * 1024);

    // Must match a brand-new cold indexer scan identically
    const fresh = new ReadOnlySessionIndexer(dir).buildSessionTree('s');
    expect(updated).toEqual(fresh);
    expect(updated.usage).toMatchObject({ totalInput: 350, totalOutput: 70, totalTokens: 420, latestInput: 250, turnCount: 3 });
    expect(updated.nodes.find((n) => n.id === 'a1')?.isLeaf).toBe(false);
    expect(updated.nodes.find((n) => n.id === 'u2')?.depth).toBe(1);
    expect(updated.nodes.find((n) => n.id === 'u3')?.depth).toBe(1);

    // Rewrite/truncation must rebuild from scratch cleanly
    fs.writeFileSync(file, [header, u1, ''].join('\n'));
    const reset = indexer.buildSessionTree('s');
    expect(reset.totalNodes).toBe(1);
    expect(reset.usage.turnCount).toBe(1);
    expect(reset.usage.totalTokens).toBe(0);
  });

  it('bounds cumulative tool progress and nested result details before replay without changing the saved result', () => {
    let bytes = 0;
    const pool = new SessionPool({
      indexer, forceMock: true, onEvent: (_, e) => { bytes += Buffer.byteLength(JSON.stringify(e.event)); }
    });
    const worker = pool.ensureWorker('s', dir, { create: true });
    const feed = (event: unknown) =>
      (pool as unknown as { handleWorkerLine(w: unknown, line: string): void }).handleWorkerLine(
        worker, JSON.stringify(event)
      );
    const text = 'large'.repeat(40_000);
    const details = { diff: text, nested: { data: text }, exitCode: 7 };
    const result = { content: [{ type: 'text', text }], details };
    for (let i = 0; i < 24; i++) {
      feed({ type: 'tool_execution_update', toolCallId: 'tc', toolName: 'bash',
        args: { command: text }, partialResult: result });
    }
    const message = { ...result, role: 'toolResult', toolCallId: 'tc', isError: true };
    feed({ type: 'message_end', message });
    expect(bytes).toBeLessThan(200 * 1024);
    const replay = pool.replay('s', 0);
    expect(replay.mode).toBe('delta');
    if (replay.mode !== 'delta') throw new Error('Expected a continuous replay');
    expect(replay.events).toHaveLength(25);
    expect(replay.events[0]?.event).toMatchObject({
      type: 'tool_execution_update', toolCallId: 'tc',
      partialResult: { details: { diff: expect.stringContaining('truncated'), exitCode: 7 } }
    });
    expect(replay.events.at(-1)?.event).toMatchObject({
      message: { role: 'toolResult', toolCallId: 'tc', isError: true, details: { exitCode: 7 } }
    });
    fs.appendFileSync(worker.sessionFile, JSON.stringify({ type: 'message', message }) + '\n');
    const page = indexer.readSessionPage('s', { compactToolResults: true });
    expect(JSON.stringify(page).length).toBeLessThan(8192);
    expect(indexer.readSessionEntries('s').at(-1)?.message).toEqual(message);
    pool.stopAll();
  });

  it('compacts oversized live lifecycle events and user binary attachments while preserving metadata', () => {
    const events: Array<Record<string, unknown>> = [];
    const pool = new SessionPool({ indexer, forceMock: true, onEvent: (_, e) => events.push(e.event) });
    const worker = pool.ensureWorker('s', dir, { create: true });
    const feed = (event: unknown) =>
      (pool as unknown as { handleWorkerLine(w: unknown, s: string): void }).handleWorkerLine(
        worker,
        JSON.stringify(event)
      );

    const huge = 'A'.repeat(200_000);
    const hugeB64 = 'B'.repeat(200_000);

    feed({
      type: 'tool_execution_start',
      toolCallId: 'tc-1',
      toolName: 'write',
      args: { path: 'big.txt', content: huge }
    });
    feed({
      type: 'tool_execution_end',
      toolCallId: 'tc-1',
      toolName: 'write',
      isError: false,
      result: { content: [{ type: 'text', text: huge }, { type: 'image', data: hugeB64 }] }
    });
    feed({
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'text', text: huge }] },
      assistantMessageEvent: {
        type: 'toolcall_end',
        partial: { role: 'assistant', content: [{ type: 'text', text: huge }] },
        toolCall: { id: 'tc-1', name: 'write', arguments: { path: 'big.txt', content: huge } }
      }
    });
    feed({
      type: 'turn_end',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'tc-1', name: 'write', arguments: { content: huge } }] },
      toolResults: [{ role: 'toolResult', toolCallId: 'tc-1', content: [{ type: 'text', text: huge }] }]
    });
    feed({
      type: 'agent_end',
      messages: [
        { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: hugeB64 } }] },
        { role: 'toolResult', toolCallId: 'tc-1', content: [{ type: 'text', text: huge }] },
        {
          role: 'assistant',
          stopReason: 'stop',
          usage: { input: 500, output: 100, totalTokens: 600 },
          content: [{ type: 'text', text: huge }]
        }
      ]
    });

    for (const ev of events) {
      expect(Buffer.byteLength(JSON.stringify(ev))).toBeLessThan(12 * 1024);
    }
    const agentEnd = events.at(-1)!;
    const msgs = agentEnd.messages as Array<Record<string, unknown>>;
    expect(msgs.at(-1)).toMatchObject({
      role: 'assistant',
      stopReason: 'stop',
      usage: { input: 500, output: 100, totalTokens: 600 }
    });
    pool.stopAll();

    // Also verify readSessionPage compacts base64 images inside user messages
    const imgHeader = JSON.stringify({ type: 'session', id: 's-img' });
    const imgUser = JSON.stringify({
      type: 'message',
      id: 'u-img',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'check screenshot' },
          { type: 'image', mimeType: 'image/png', data: 'small-image-1' },
          { type: 'image', source: { type: 'base64', data: 'small-image-2' } },
          { type: 'image', data: hugeB64 },
          { type: 'image', source: { type: 'base64', data: hugeB64 } }
        ]
      }
    });
    fs.writeFileSync(path.join(dir, 's-img.jsonl'), [imgHeader, imgUser, ''].join('\n'));
    const page = indexer.readSessionPage('s-img', { tailTurns: 1, compactToolResults: true });
    expect(JSON.stringify(page.entries)).not.toContain('small-image');
    expect(JSON.stringify(page.entries)).toContain('image/png');
    expect(JSON.stringify(indexer.readSessionEntries('s-img'))).toContain('small-image-1');
    expect(Buffer.byteLength(JSON.stringify(page.entries))).toBeLessThan(2048);
  });

  it('drops unframed extension logs across chunks without treating embedded objects as events', () => {
    const pipe = liveEventSplitter();
    const line = JSON.stringify({ type: 'message_delta', delta: '🐈\u2028你好\u2029' });
    const bytes = Buffer.from(' \t诊断输出 ' + line + '\r\n[{}]\n \t' + line + '\r\n' + line);
    const output = [...bytes].flatMap(b => pipe.push(Buffer.of(b)));
    expect([...output, ...pipe.flush()]).toEqual([line, line]);
    vi.stubEnv('PI_GO_MAX_EVENT_MB', '1');
    const diagnostics = liveEventSplitter();
    diagnostics.push(Buffer.from('progress: '));
    for (let i = 0; i < 64; i++) diagnostics.push(Buffer.alloc(32768, 65));
    expect(diagnostics.push(Buffer.from(line + '\n' + line + '\n'))).toEqual([line]);
    expect(diagnostics.flush()).toEqual([]);
  });

  it('bounds incomplete live objects while accepting exact limits and large verified images', () => {
    vi.stubEnv('PI_GO_MAX_EVENT_MB', '1');
    const limit = 1024 * 1024;
    const text = '{"type":"event","value":"';
    const exact = text + 'a'.repeat(limit - text.length - 2) + '"}';
    const stream = liveEventSplitter();
    stream.push(Buffer.from(exact));
    expect(stream.flush()).toEqual([exact]);
    stream.push(Buffer.from(exact + '\r'));
    expect(stream.push(Buffer.from('\n'))).toEqual([exact]);
    const partial = liveEventSplitter();
    expect(() => partial.push(Buffer.from(text + 'x'.repeat(limit + 65536)))).toThrow('PI_EVENT_TOO_LARGE');
    expect(() => liveEventSplitter().push(Buffer.from(exact + ' \n'))).toThrow('PI_EVENT_TOO_LARGE');
    const data = 'a'.repeat(limit * 2);
    const image = JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'image', data }] } });
    const next = '{"type":"agent_settled"}';
    const frames = stream.push(Buffer.from(image + '\n' + next + '\n'));
    expect(frames[0]).toMatchObject({ type: 'message_end', message: { content: [{ data: { length: data.length } }] } });
    expect(JSON.stringify(frames).length).toBeLessThan(500);
    expect(frames[1]).toBe(next);
    // Never replace arbitrary tool metadata or RPC data with an image placeholder.
    const response = Buffer.from(JSON.stringify({ type: 'response', data }));
    const rpc = liveEventSplitter();
    rpc.push(response);
    expect(() => rpc.flush()).toThrow('PI_EVENT_TOO_LARGE');
  });

  it('projects images in live Pi events while preserving raw RPC responses and other events on the same pipe', () => {
    const events: unknown[] = [];
    const pool = new SessionPool({ indexer, forceMock: true, onEvent: (_, e) => events.push(e.event) });
    try {
      const worker = pool.ensureWorker('pipe', dir, { create: true });
      const data = 'a+/b'.repeat(155_000);
      const content = [{ type: 'image', data }, { type: 'text', text: '截图🐈\u2028\u2029' }];
      const user = { role: 'user', content };
      const tool = { role: 'toolResult', toolCallId: 'tool-1', content };
      const feed = (input: string, width = 16384) => {
        const bytes = Buffer.from(input);
        for (let i = 0; i < bytes.length; i += width) {
          for (const frame of worker.splitter.push(bytes.subarray(i, i + width))) pool['handleWorkerLine'](worker, frame);
        }
      };
      const input = [
        { type: 'message_start', message: user },
        { type: 'message_end', message: user },
        { type: 'tool_execution_update', partialResult: { content } },
        { type: 'tool_execution_end', result: { content } },
        { type: 'turn_end', message: user, toolResults: [tool] },
        { type: 'agent_end', messages: [user, tool] },
        { type: 'agent_settled', messages: [user, tool] }
      ];
      const parse = JSON.parse;
      let largest = 0;
      const watch = vi.spyOn(JSON, 'parse').mockImplementation((line, reviver) => {
        largest = Math.max(largest, line.length);
        return parse(line, reviver);
      });
      try {
        feed(input.map(event => JSON.stringify(event)).join('\r\n') + '\r\n');
      } finally {
        watch.mockRestore();
      }
      expect(largest).toBeLessThan(100_000);
      expect(events).toHaveLength(input.length);
      for (const event of events) {
        const output = JSON.stringify(event);
        expect(output).toContain('[omitted binary payload: 620000 chars]');
        expect(output).toContain('截图🐈\u2028\u2029');
        expect(output.length).toBeLessThan(1024);
      }
      const resolve = vi.fn();
      worker.pendingRpc.set('read', { resolve, reject: vi.fn() });
      const raw = JSON.stringify({ type: 'response', id: 'read', success: true, data });
      feed(raw + '\n{"type":"agent_start"}\n');
      expect(resolve).toHaveBeenCalledWith(data);
      expect(events.at(-1)).toEqual({ type: 'agent_start' });
      const extension = { type: 'custom', content };
      feed(JSON.stringify(extension) + '\n');
      expect(events.at(-1)).toEqual(extension);
    } finally {
      pool.stopAll();
    }
  });

  it('indexes multi-block images without decoding them, preserving Unicode, original offsets and raw exports', () => {
    const data = 'SW1hZ2UrLw=='.repeat(128 * 1024);
    const text = '截图🐈\u2028\u2029';
    const entry = {
      type: 'message', id: 'pictures', message: { role: 'user', content: [
        { type: 'text', text }, { type: 'image', mimeType: 'image/png', data },
        { type: 'image', source: { type: 'base64', data } }, { type: 'text', text: 'end' }
      ] }
    };
    const prefix = [header, user('first'), ''].join('\r\n');
    const record = JSON.stringify(entry);
    fs.writeFileSync(file, prefix + record);
    const sizes: number[] = [];
    const parse = JSON.parse;
    const watch = vi.spyOn(JSON, 'parse').mockImplementation((line, reviver) => {
      sizes.push(line.length);
      return parse(line, reviver);
    });
    try {
      expect(indexer.listSessions([], new Set())[0]).toMatchObject({ id: 's', messageCount: 2 });
      expect(indexer.buildSessionTree('s').usage.turnCount).toBe(2);
      const opts = { tailTurns: 1, compactToolResults: true };
      const page = indexer.readSessionPage('s', opts);
      const omitted = `[omitted binary payload: ${data.length} chars]`;
      expect(page.entries).toMatchObject([{ id: 'pictures', message: { content: [
        { text }, { data: omitted, mimeType: 'image/png' }, { source: { data: omitted } }, { text: 'end' }
      ] } }]);
      expect(indexer.readSessionPage('s', { ...opts, afterEntryIndex: 2 }).entries).toEqual(page.entries);
      expect(Math.max(...sizes)).toBeLessThan(600 * 1024);
    } finally {
      watch.mockRestore();
    }
    expect(indexer.readSessionEntries('s').at(-1)).toEqual(entry);
    expect(indexer.readSessionPage('s', { tailTurns: 1 }).entries).toEqual([entry]);
    fs.appendFileSync(file, '\r\n' + user('last') + '\r\n');
    expect(indexer.findUserMessageEntry('s', { entryId: 'last' })?.offset).toBe(Buffer.byteLength(prefix + record + '\r\n'));
    indexer.rewindSessionFile('s', { entryId: 'last' });
    expect(fs.readFileSync(file, 'utf8')).toBe(prefix + record + '\r\n');
  });

  it('never shortens plugin data or repairs invalid records by skipping a block of image bytes', () => {
    const huge = 'x'.repeat(650_000);
    const plugin = { type: 'custom', id: 'plugin', payload: { type: 'image', data: huge } };
    const mixed = { type: 'message', id: 'mixed', message: { role: 'user', content: [
      { type: 'image', data: huge }, { type: 'text', text: 'caption', plugin: { data: huge } }
    ] } };
    const original = [header, JSON.stringify(plugin), JSON.stringify(mixed)].join('\n');
    fs.writeFileSync(file, original);
    const opts = { tailTurns: 5, compactToolResults: true };
    const page = indexer.readSessionPage('s', opts);
    expect(page.entries[1]).toEqual(plugin);
    expect(page.entries[2]?.message?.content).toMatchObject([
      { data: '[omitted binary payload: 650000 chars]' }, { text: 'caption', plugin: { data: huge } }
    ]);
    for (const bad of ['\x01', '\t', '\\q', '"']) {
      const invalid = JSON.stringify(mixed).replace(huge, huge + bad + huge);
      fs.writeFileSync(file, [header, user('first'), invalid, user('second')].join('\n'));
      const check = new ReadOnlySessionIndexer(dir);
      expect(check.readSessionPage('s', opts)).toMatchObject({ totalEntries: 4, totalTurns: 2 });
      expect(() => check.prepareRewind('s', { entryId: 'second' })).toThrow('REWIND_INVALID_JSONL');
    }
  });

  it('budgets readSessionPage by maxEntries (agent steps) and supports bidirectional afterEntryIndex round-trip', () => {
    const agentFile = path.join(dir, 'agent.jsonl');
    const lines: string[] = [JSON.stringify({ type: 'session', id: 'agent' })];

    // 10 multi-step turns: each turn has 1 user + 10*(assistant toolCall + toolResult) + 1 final assistant = 22 entries
    for (let t = 1; t <= 10; t++) {
      lines.push(JSON.stringify({ type: 'message', id: `u-${t}`, message: { role: 'user', content: `Task ${t}` } }));
      for (let s = 1; s <= 10; s++) {
        lines.push(
          JSON.stringify({
            type: 'message',
            id: `tc-${t}-${s}`,
            message: {
              role: 'assistant',
              content: [{ type: 'toolCall', id: `call-${t}-${s}`, name: 'read', arguments: { path: `f${s}.ts` } }]
            }
          })
        );
        lines.push(
          JSON.stringify({
            type: 'message',
            id: `tr-${t}-${s}`,
            message: { role: 'toolResult', toolCallId: `call-${t}-${s}`, content: [{ type: 'text', text: 'ok' }] }
          })
        );
      }
      lines.push(JSON.stringify({ type: 'message', id: `a-${t}`, message: { role: 'assistant', content: `Done ${t}` } }));
    }
    fs.writeFileSync(agentFile, lines.join('\n') + '\n');

    // Budget 70 entries -> should return 3 complete turns (66 entries), NOT all 10 turns
    const tail = indexer.readSessionPage('agent', { tailTurns: 40, maxEntries: 70 });
    expect(tail.entries.length).toBeLessThanOrEqual(70);
    expect(tail.turnRanges).toHaveLength(3);
    expect(tail.hasMore).toBe(true);
    expect(tail.hasNewer).toBe(false);
    expect(tail.entries.filter((e) => e.message?.role === 'user').map((e) => e.id)).toEqual(['u-8', 'u-9', 'u-10']);

    // Walk backward all the way to the beginning using beforeEntryIndex
    const backwardUserIds: string[] = [];
    let cursor: number | undefined = undefined;
    let guard = 0;
    while (guard++ < 20) {
      const p = indexer.readSessionPage('agent', { tailTurns: 40, maxEntries: 70, beforeEntryIndex: cursor });
      const uIds = p.entries.filter((e) => e.message?.role === 'user').map((e) => e.id!);
      backwardUserIds.unshift(...uIds);
      expect(p.turnRanges).toHaveLength(uIds.length);
      if (!p.hasMore) break;
      cursor = p.startEntryIndex;
    }
    expect(backwardUserIds).toEqual(['u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6', 'u-7', 'u-8', 'u-9', 'u-10']);

    // Walk forward from the first turn's entryStart all the way to totalEntries using afterEntryIndex
    const forwardUserIds: string[] = [];
    let fwdCursor = 1; // entry 0 is session header, entry 1 is u-1
    guard = 0;
    while (guard++ < 20) {
      const p = indexer.readSessionPage('agent', { tailTurns: 40, maxEntries: 70, afterEntryIndex: fwdCursor });
      const uIds = p.entries.filter((e) => e.message?.role === 'user').map((e) => e.id!);
      forwardUserIds.push(...uIds);
      expect(p.entries.length).toBeLessThanOrEqual(70);
      expect(p.turnRanges).toHaveLength(uIds.length);
      if (!p.hasNewer) {
        expect(p.endEntryIndex).toBe(p.totalEntries);
        break;
      }
      expect(p.endEntryIndex).toBeGreaterThan(fwdCursor);
      fwdCursor = p.endEntryIndex;
    }
    expect(forwardUserIds).toEqual(['u-1', 'u-2', 'u-3', 'u-4', 'u-5', 'u-6', 'u-7', 'u-8', 'u-9', 'u-10']);

    // Past-end cursor returns empty cleanly
    const pastEnd = indexer.readSessionPage('agent', { afterEntryIndex: 999999, maxEntries: 70 });
    expect(pastEnd.entries).toEqual([]);
    expect(pastEnd.hasNewer).toBe(false);

    // Mega-turn larger than maxEntries still returns at least 1 complete turn in both directions
    const megaBack = indexer.readSessionPage('agent', { tailTurns: 40, maxEntries: 5 });
    expect(megaBack.turnRanges).toHaveLength(1);
    expect(megaBack.entries.filter((e) => e.message?.role === 'user').map((e) => e.id)).toEqual(['u-10']);
    const megaFwd = indexer.readSessionPage('agent', { tailTurns: 40, maxEntries: 5, afterEntryIndex: 1 });
    expect(megaFwd.turnRanges).toHaveLength(1);
    expect(megaFwd.entries.filter((e) => e.message?.role === 'user').map((e) => e.id)).toEqual(['u-1']);
    expect(megaFwd.hasNewer).toBe(true);
  });
});

