import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { SessionPool } from '../session-pool.js';

describe('Magic Context status polling', () => {
  let dir: string;
  let file: string;
  let indexer: ReadOnlySessionIndexer;
  let pool: SessionPool;
  const status = (text: string) =>
    JSON.stringify({ type: 'custom', customType: 'ctx-status', data: { text } }) + '\n';

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-ctx-'));
    vi.stubEnv('MAGIC_CONTEXT_STORAGE_DIR', dir);
    file = path.join(dir, 'first.jsonl');
    fs.writeFileSync(file, '{"type":"session","id":"s"}\n' + status('initial'));
    indexer = new ReadOnlySessionIndexer(dir);
    pool = new SessionPool({ indexer, agentDir: dir, forceMock: true, onEvent: () => {} });
    vi.spyOn(pool, 'sendRpc').mockResolvedValue({});
  });

  afterEach(async () => {
    await pool.stopAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does a single lookup when refresh is disabled', async () => {
    const lookup = vi.spyOn(fs, 'readdirSync');
    const resolveDir = vi.fn(() => dir);
    expect((await pool.queryCtxStatus('s', resolveDir, { refresh: false })).rawText).toBe('initial');
    expect(resolveDir).not.toHaveBeenCalled();
    expect(pool.sendRpc).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('checks only the target between the first lookup and the timeout', async () => {
    const lookup = vi.spyOn(fs, 'readdirSync');
    const pending = pool.queryCtxStatus('s', dir);
    await vi.waitFor(() => expect(pool.sendRpc).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).rawText).toBe('initial');
    expect(pool.sendRpc).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('shares a passive lookup with the page and tree without calling Pi', async () => {
    const reads = vi.spyOn(fs, 'readdirSync');
    const [status, page, tree] = await Promise.all([
      pool.queryCtxStatus('s', dir, { refresh: false }),
      indexer.readSessionPageAsync('s'),
      indexer.buildSessionTreeAsync('s')
    ]);
    expect(status.rawText).toBe('initial');
    expect(page.entries).toHaveLength(2);
    expect(tree.sessionId).toBe('s');
    expect(pool.sendRpc).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('does not interrupt a worker that started while status was loading', async () => {
    const pending = pool.queryCtxStatus('s', dir);
    pool.ensureWorker('s', dir).running = true;
    expect((await pending).rawText).toBe('initial');
    expect(pool.sendRpc).not.toHaveBeenCalled();
  });

  it('stops polling on shutdown without starting a final scan', async () => {
    const controller = new AbortController();
    const stopping = new SessionPool({
      indexer, agentDir: dir, forceMock: true, onEvent: () => {}, getShutdownSignal: () => controller.signal
    });
    vi.spyOn(stopping, 'sendRpc').mockResolvedValue({});
    const reads = vi.spyOn(fs, 'readdirSync');
    const pending = expect(stopping.queryCtxStatus('s', dir)).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(stopping.sendRpc).toHaveBeenCalledTimes(1));
    controller.abort();
    await vi.advanceTimersByTimeAsync(300);
    await pending;
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('picks up a delayed reply before the timeout and rechecks the ID', async () => {
    const lookup = vi.spyOn(fs, 'readdirSync');
    const pending = pool.queryCtxStatus('s', dir);
    await vi.waitFor(() => expect(pool.sendRpc).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(700);
    fs.appendFileSync(file, status('updated'));
    await vi.advanceTimersByTimeAsync(150);
    expect((await pending).rawText).toBe('updated');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('rejects an ID collision even if the original changed (%s)', async changed => {
    const pending = expect(pool.queryCtxStatus('s', dir)).rejects.toThrow(/SESSION_ID_CONFLICT/);
    await vi.waitFor(() => expect(pool.sendRpc).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(200);
    fs.copyFileSync(file, path.join(dir, 'duplicate.jsonl'));
    if (changed) fs.appendFileSync(file, status('ambiguous'));
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
  });
});
