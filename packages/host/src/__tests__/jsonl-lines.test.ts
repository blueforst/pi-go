import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonlLines } from '../jsonl-lines.js';

describe('JSONL file buffers', () => {
  let file: string;

  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-lines-')), 'session.jsonl');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('preserves byte positions across short reads, multibyte splits and sliced ranges', () => {
    const data = Buffer.from('\ufeffa\r\n\n😁🐈\u2028\u2029\n\r\n' + '大'.repeat(43) + '\r\nbad\rdata\n短\n末行');
    fs.writeFileSync(file, data);
    for (const [start, end] of [[0, data.length], [6, 22], [5, 78], [11, data.length + 7]] as const) {
      const expected = [];
      const range = data.subarray(start, end);
      let i = 0;
      while (i < range.length) {
        const newline = range.indexOf(10, i);
        const stop = newline < 0 ? range.length : newline;
        const line = range.toString('utf8', i, stop).replace(/\r$/, '');
        if (line) expected.push({ offset: i + start, line, projected: undefined });
        i = stop + 1;
      }
      for (const blockSize of [1, 2, 3, 5, 7, 9, 16, 31, 64, 128, 191]) {
        for (const skipImages of [false, true]) {
          expect([...jsonlLines(file, start, end, { blockSize, skipImages })]).toEqual(expected);
        }
      }
    }
  });

  it('reuses the read buffer for ordinary records spanning a block boundary', () => {
    const lines = Array.from({ length: 24 }, (_, i) => JSON.stringify({ i, text: '行'.repeat(16 * 1024) }));
    fs.writeFileSync(file, lines.join('\r\n'));
    const concat = vi.spyOn(Buffer, 'concat');
    const records = [...jsonlLines(file, 0, Infinity, { skipImages: true })];
    const copies = concat.mock.calls.length;
    concat.mockRestore();
    expect(copies).toBe(0);
    expect(records.map(r => r.line)).toEqual(lines);
    expect(records.at(-1)?.offset).toBe(Buffer.byteLength(lines.slice(0, -1).join('\r\n')) + 2);
  });
});
