import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { encodePiCommand, writeParts } from '../pi-input.js';
import { SessionPool } from '../session-pool.js';
import { TestCleanup } from './helpers/cleanup.js';

const data = 'A'.repeat(256 * 1024 - 1) + '🐈"\\\n' + 'b'.repeat(256 * 1024);
const prompt = {
  type: 'prompt', message: '请看附件\n"图片"', streamingBehavior: 'followUp',
  images: [{ type: 'image', mimeType: 'image/png', data }, { data: 'second' }]
};

describe('Pi input pipe', () => {
  const cleanup = new TestCleanup();
  afterEach(() => cleanup.run());

  it('keeps small messages simple and encodes a large prompt as one lossless line', () => {
    const small = { type: 'prompt', images: [{ data: 'abc' }] };
    expect(encodePiCommand(small, 'a')).toBe(JSON.stringify({ ...small, id: 'a' }));
    const parts = [...encodePiCommand(prompt, 'b')];
    expect(Math.max(...parts.map(chunk => chunk.length))).toBeLessThan(data.length);
    const line = parts.join('');
    expect(line.split('\n')).toHaveLength(2);
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({ ...prompt, id: 'b' });
    expect(() => encodePiCommand({ ...prompt, images: [{ data, bad: 1n }] }, 'c')).toThrow();
  });

  it('does not buffer the next chunk before a slow write finishes or after cancellation', async () => {
    let active = true;
    let release!: () => void;
    const sink = new Writable({ write(_chunk, _encoding, done) { release = done; } });
    const writing = writeParts(sink, encodePiCommand(prompt, 'a'), () => active);
    expect(sink.writableLength).toBeGreaterThan(0);
    expect(sink.writableLength).toBeLessThan(1024);
    active = false;
    release();
    await writing;
    expect(sink.writableLength).toBe(0);
  });

  function createWorker() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-input-'));
    cleanup.removeDirectories(root);
    const piCommand = path.join(root, 'echo.mjs');
    fs.writeFileSync(piCommand, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
let count = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, type, message, images } = JSON.parse(line);
  const sizes = images?.map(image => image.data.length);
  console.log(JSON.stringify({ type: 'response', id, success: true, data: { count: ++count, type, message, sizes } }));
});
`, { mode: 0o755 });
    const pool = new SessionPool({
      indexer: new ReadOnlySessionIndexer(path.join(root, 'sessions')), piCommand, forceMock: false, onEvent() {}
    });
    cleanup.push(() => pool.stopAll());
    const worker = pool.ensureWorker('test', root, { create: true });
    const send = (payload: Record<string, unknown>) => pool.sendRpc('test', root, payload);
    return { worker, send };
  }

  it('does not interleave two large image prompts and a control command', async () => {
    const { worker, send } = createWorker();
    const first = { type: 'prompt', message: prompt.message, sizes: [data.length, 6] };
    await expect(Promise.all([send(prompt), send({ type: 'abort' }), send({ ...prompt, message: '下一条' })]))
      .resolves.toEqual([
        { ...first, count: 1 },
        { type: 'abort', count: 2 },
        { ...first, count: 3, message: '下一条' }
      ]);
    expect(worker.pendingRpc.size).toBe(0);
    expect(worker.writing).toBeUndefined();
  });

  it('rejects active and queued commands together when the input pipe fails', async () => {
    const { worker, send } = createWorker();
    const proc = worker.proc!;
    const closed = once(proc, 'close');
    const results = Promise.allSettled([send(prompt), send({ type: 'abort' })]);
    await Promise.resolve();
    proc.stdin.destroy(new Error('broken pipe'));
    for (const result of await results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('PI_PIPE_ERROR') } });
    }
    await closed;
    await worker.writing;
    expect(worker.pendingRpc.size).toBe(0);
    expect(worker.terminated).toBe(true);
  });
});
