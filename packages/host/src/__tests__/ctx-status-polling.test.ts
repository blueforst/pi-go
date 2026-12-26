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
    pool = new SessionPool({ indexer, forceMock: true, onEvent: () => {} });
    vi.spyOn(pool, 'sendRpc').mockResolvedValue({});
  });

  afterEach(() => {
    pool.stopAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does a single lookup when refresh is disabled', async () => {
    const lookup = vi.spyOn(indexer, 'resolveSessionFile');
    expect((await pool.queryCtxStatus('s', dir, { refresh: false })).rawText).toBe('initial');
    expect(pool.sendRpc).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('checks only the target between the first lookup and the timeout', async () => {
    const lookup = vi.spyOn(indexer, 'resolveSessionFile');
    const pending = pool.queryCtxStatus('s', dir);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await pending).rawText).toBe('initial');
    expect(pool.sendRpc).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('picks up a delayed reply before the timeout and rechecks the ID', async () => {
    const lookup = vi.spyOn(indexer, 'resolveSessionFile');
    const pending = pool.queryCtxStatus('s', dir);
    await vi.advanceTimersByTimeAsync(700);
    fs.appendFileSync(file, status('updated'));
    await vi.advanceTimersByTimeAsync(150);
    expect((await pending).rawText).toBe('updated');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('rejects an ID collision even if the original changed (%s)', async changed => {
    const pending = expect(pool.queryCtxStatus('s', dir)).rejects.toThrow(/SESSION_ID_CONFLICT/);
    await vi.advanceTimersByTimeAsync(200);
    fs.copyFileSync(file, path.join(dir, 'duplicate.jsonl'));
    if (changed) fs.appendFileSync(file, status('ambiguous'));
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
  });
});
