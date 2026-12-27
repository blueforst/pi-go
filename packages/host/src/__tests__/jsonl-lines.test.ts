import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonlLines, parseEntry, scanJsonl } from '../jsonl-lines.js';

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

  it('retains invalid cursors across pauses without treating partial objects as separate records', () => {
    const entry = JSON.stringify({ type: 'message', text: '一行\\0\u0000🐈' });
    const rows = [
      '\r', '', '\t', '\r\r', 'x', '\0', '\t'.repeat(160), entry + '\r',
      ' '.repeat(800) + entry, 'null', '[[{"type":"message"}]]',
      'noise ' + entry, '{"s":"' + 'a'.repeat(256) + '\0"}', entry, '    ', '\r', entry, '!'
    ];
    fs.writeFileSync(file, rows.join('\n'));
    const expected = [];
    let offset = 0;
    for (const raw of rows) {
      const line = raw.replace(/\r$/, '');
      if (line) expected.push({ offset, entry: parseEntry(line) });
      offset += Buffer.byteLength(raw) + 1;
    }
    for (const blockSize of [1, 2, 3, 7, 13, 16, 64, 512]) {
      for (const skipImages of [true, false]) {
        const source = scanJsonl(file, 0, Infinity, { blockSize, skipImages, objectsOnly: true }, () => true);
        const steps = [...source];
        expect(steps).toContain(undefined);
        const parsed = steps.flatMap(r => r ? [{ offset: r.offset, entry: r.projected ?? parseEntry(r.line) }] : []);
        expect(parsed).toEqual(expected);
      }
    }
  });

  it('re-reads a complete long prefix, including when an image appears after it', () => {
    const text = '长文🐈'.repeat(500_000);
    const data = 'z'.repeat(600_000);
    const message = (content: unknown) => JSON.stringify({ type: 'message', message: { role: 'user', content } });
    const plain = message(text);
    const mixed = message([{ type: 'text', text }, { type: 'image', data }]);
    const partial = plain.slice(0, -2);
    const padding = ' '.repeat(160_000);
    fs.writeFileSync(file, [partial, padding + plain + padding, mixed, partial].join('\r\n'));
    const options = { objectsOnly: true, blockSize: 65537 };
    const raw = [...jsonlLines(file, 0, Infinity, options)];
    expect(raw[0]!.line).toBe('');
    expect(raw[1]!.line.trim()).toBe(plain);
    expect(raw[2]!.line).toBe(mixed);
    expect(raw[3]!.line).toBe('');
    const compact = [...jsonlLines(file, 0, Infinity, { ...options, skipImages: true })];
    expect(compact[1]!.line.trim()).toBe(plain);
    expect(compact[2]!.projected?.message?.content).toEqual([
      { type: 'text', text }, { type: 'image', data: { length: data.length } }
    ]);
    expect(compact.map(r => r.offset)).toEqual(raw.map(r => r.offset));
    fs.appendFileSync(file, '}}\n');
    const [last] = jsonlLines(file, raw[3]!.offset, Infinity, options);
    expect(last!.line).toBe(plain);
  });

  it('releases the open file if a read stops mid-record', () => {
    fs.writeFileSync(file, '{"text":"' + 'x'.repeat(512) + '"}');
    const close = vi.spyOn(fs, 'closeSync');
    for (const step of scanJsonl(file, 0, Infinity, { blockSize: 32, objectsOnly: true }, () => true)) {
      expect(step).toBeUndefined();
      break;
    }
    expect(close).toHaveBeenCalledOnce();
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
