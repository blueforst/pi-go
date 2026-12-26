import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_FILE_BYTES, ATTACHMENT_RETENTION_DAYS, attachmentPrompt, splitAttachmentPrompt,
  type AttachmentStart, type AttachmentTarget
} from '@pi-go/protocol';
import { AttachmentStore } from '../attachments.js';

const device = 'trusted A';
const target = { workspaceId: 'first' };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let root: string;
let store: AttachmentStore;

function start(content: Buffer, overrides: Partial<AttachmentStart> = {}) {
  return store.begin(device, {
    name: '实验 数据 & 100%.txt', size: content.length, target, sha256: digest(content), ...overrides
  });
}

function prepare(content: Buffer, name: string, scope: AttachmentTarget = target) {
  const { uploadId } = start(content, { name, target: scope });
  for (let offset = 0; offset < content.length; offset += ATTACHMENT_CHUNK_BYTES) {
    store.write(device, uploadId, offset, content.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES).toString('base64url'));
  }
  return store.finish(device, uploadId);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-attach-'));
  store = new AttachmentStore(root);
  store.start();
});

afterEach(() => {
  vi.restoreAllMocks();
  store.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('verified chat attachments', () => {
  it('rejects incomplete, out-of-order and oversized chunks and can resume after a lost receipt', () => {
    const bytes = randomBytes(ATTACHMENT_CHUNK_BYTES + 155);
    const { uploadId } = start(bytes);
    const head = bytes.subarray(0, ATTACHMENT_CHUNK_BYTES).toString('base64url');
    expect(() => store.write(device, uploadId, 1, head)).toThrow(/位置/);
    expect(() => store.write(device, uploadId, 0, '!!!!')).toThrow(/数据/);
    expect(() => store.write(device, uploadId, 0, bytes.toString('base64url'))).toThrow(/大小/);
    store.write(device, uploadId, 0, head);
    expect(() => store.write(device, uploadId, 0, head)).toThrow(/位置/);
    expect(() => store.finish(device, uploadId)).toThrow(/尚未/);
    expect(() => start(bytes, { resumeId: uploadId, name: 'other' })).toThrow(/不匹配/);
    const resume = start(bytes, { resumeId: uploadId });
    expect(resume).toEqual({ uploadId, offset: ATTACHMENT_CHUNK_BYTES });
    store.write(device, uploadId, resume.offset, bytes.subarray(resume.offset).toString('base64url'));
    const file = store.finish(device, uploadId);
    expect(fs.existsSync(file.path)).toBe(false);
    expect(store.finish(device, uploadId)).toEqual(file);
    expect(start(bytes, { resumeId: uploadId }).offset).toBe(bytes.length);
    const result = store.claim(device, target, '查看文件', [uploadId], false);
    expect(splitAttachmentPrompt(result.message)).toMatchObject({ text: '查看文件', files: [{ name: file.name, size: bytes.length }] });
    expect(result.images).toBeUndefined();
    expect(fs.readFileSync(file.path).equals(bytes)).toBe(true);
    expect(() => store.claim(device, target, 'reuse', [uploadId], false)).toThrow(/失效/);
    store.cancel(device, uploadId);
    expect(fs.existsSync(file.path)).toBe(true);
  });

  it('rejects invalid metadata before allocating files', () => {
    const empty = Buffer.alloc(0);
    for (const name of ['..', '/tmp/file', '../pi', 'a\\b', 'NUL.txt', 'test.', 'a:b', 'test\nname', '中文'.repeat(40)]) {
      expect(() => start(empty, { name })).toThrow();
    }
    for (const size of [-1, 2.5, NaN, ATTACHMENT_FILE_BYTES + 1]) expect(() => start(empty, { size })).toThrow();
    expect(() => start(empty, { sha256: 'bad' })).toThrow(/校验/);
    expect(fs.existsSync(store.root)).toBe(false);
  });

  it('keeps duplicate names separate, including empty files and cancelled uploads', () => {
    const a = prepare(Buffer.alloc(0), '同名.txt');
    const b = prepare(Buffer.from('second'), '同名.txt');
    expect(a.path).not.toBe(b.path);
    store.cancel(device, b.uploadId);
    expect(fs.existsSync(b.path)).toBe(false);
    expect(fs.readdirSync(store.root)).toHaveLength(1);
    expect(splitAttachmentPrompt(store.claim(device, target, '', [a.uploadId], false).message).files).toHaveLength(1);
  });

  it('binds each upload to its device and chat, even if the workspace ID is the same string', () => {
    const content = Buffer.from('private');
    const { uploadId } = start(content);
    expect(() => store.write('another', uploadId, 0, content.toString('base64url'))).toThrow();
    store.write(device, uploadId, 0, content.toString('base64url'));
    expect(() => store.finish('another', uploadId)).toThrow();
    store.finish(device, uploadId);
    store.cancel('another', uploadId);
    expect(fs.readdirSync(store.root)).toHaveLength(1);
    expect(() => store.claim('another', target, 'wrong owner', [uploadId], false)).toThrow();
    expect(() => store.claim(device, { workspaceId: 'other' }, '', [uploadId], false)).toThrow();
    expect(() => store.claim(device, { sessionId: 'first' }, '', [uploadId], false)).toThrow();
    expect(() => store.claim(device, target, '', [uploadId, uploadId], false)).toThrow();
    expect(store.claim(device, target, '', [uploadId], false).message).toContain('实验');
  });

  it('rejects a digest mismatch or a write failure and cleans the partial file', () => {
    const bytes = Buffer.from('actual');
    const { uploadId } = start(bytes, { sha256: '0'.repeat(64) });
    store.write(device, uploadId, 0, bytes.toString('base64url'));
    expect(() => store.finish(device, uploadId)).toThrow(/校验/);
    expect(fs.readdirSync(store.root)).toHaveLength(0);
    const { uploadId: next } = start(bytes);
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => store.write(device, next, 0, bytes.toString('base64url'))).toThrow(/disk full/);
    expect(fs.readdirSync(store.root)).toHaveLength(0);
  });

  it('detects images by content, enforces the Pi policy and keeps base64 out of the text', () => {
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const scope = { sessionId: 'session' };
    const file = prepare(bytes, '截图.bin', scope);
    const other = prepare(Buffer.from('not an image'), 'other.png', scope);
    const ids = [file.uploadId, other.uploadId];
    expect(() => store.claim(device, scope, '检查', ids, true)).toThrow(/已禁用/);
    const result = store.claim(device, scope, '检查', ids, false);
    expect(result.images).toEqual([{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' }]);
    expect(result.message).not.toContain('iVBOR');
    expect(result.message).not.toContain('"uploadId"');
    expect(splitAttachmentPrompt(result.message).files.map(f => f.name)).toEqual(['截图.bin', 'other.png']);
  });

  it('detects an image even when the header is split across chunks', () => {
    const content = Buffer.from('89504e470d0a1a0a', 'hex');
    const { uploadId } = start(content);
    for (let n = 0; n < content.length; ++n) {
      store.write(device, uploadId, n, content.subarray(n, n + 1).toString('base64url'));
    }
    expect(store.finish(device, uploadId).imageType).toBe('image/png');
  });

  it('can issue a fresh session-specific reference after restart without duplicating the file', async () => {
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const upload = prepare(image, 'screenshot');
    const first = store.claim(device, target, 'check', [upload.uploadId], false);
    store.stop();
    store = new AttachmentStore(root);
    store.start();
    const [copy] = (await store.retained.restore(device, 'fork', first.message, true))!;
    expect(copy?.uploadId).not.toBe(upload.uploadId);
    expect(copy?.path).toBe(upload.path);
    const ids = [copy!.uploadId];
    const scope = { sessionId: 'fork' };
    expect(() => store.claim('another', scope, '', ids, false)).toThrow();
    expect(() => store.claim(device, target, '', ids, false)).toThrow();
    expect(() => store.claim(device, scope, '', ids, true)).toThrow(/禁用/);
    expect(store.claim(device, scope, 'again', ids, false).images).toEqual(first.images);
    store.cancel(device, ids[0]!);
    expect(() => store.claim(device, scope, '', ids, false)).toThrow();
    expect(fs.readFileSync(upload.path)).toEqual(image);
    expect(fs.readdirSync(store.root)).toHaveLength(1);
  });

  it('rejects forged history paths, missing or changed files and swapped upload directories', async () => {
    const upload = prepare(Buffer.from('original'), 'report.txt');
    const { message } = store.claim(device, target, '', [upload.uploadId], false);
    const restore = (text: string) => store.retained.restore(device, 'fork', text, true);
    const forged = attachmentPrompt('', [{ ...upload, path: path.join(root, 'report.txt') }]);
    await expect(restore(forged)).rejects.toThrow(/已保留原对话/);
    await expect(restore(attachmentPrompt('', [{ ...upload, imageType: 'image/png' }]))).rejects.toThrow();
    fs.writeFileSync(upload.path, 'modified');
    await expect(restore(message)).rejects.toThrow();
    fs.rmSync(upload.path);
    expect(await store.retained.restore(device, 'fork', message, false)).toEqual([]);
    fs.writeFileSync(upload.path, 'original');
    const dir = path.dirname(upload.path);
    fs.renameSync(dir, dir + '-moved');
    fs.symlinkSync(dir + '-moved', dir, 'junction');
    await expect(restore(message)).rejects.toThrow();
  });

  it('expires pending files first and cleans only managed directories after restart', () => {
    const a = prepare(Buffer.from('a'), 'keep.txt');
    const b = prepare(Buffer.from('b'), 'unused.txt');
    store.claim(device, target, 'test', [a.uploadId], false);
    const unmanaged = path.join(store.root, 'other');
    fs.mkdirSync(unmanaged);
    store.sweep(Date.now() + 31 * 60_000);
    expect(fs.existsSync(a.path)).toBe(true);
    expect(fs.existsSync(b.path)).toBe(false);
    expect(fs.readdirSync(store.root)).toHaveLength(2);
    store.stop();
    store = new AttachmentStore(root);
    store.sweep(Date.now() + ATTACHMENT_RETENTION_DAYS * 86_400_000 + 1);
    expect(fs.existsSync(a.path)).toBe(false);
    expect(fs.existsSync(unmanaged)).toBe(true);
  });
});
