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

async function prepare(content: Buffer, name: string, scope: AttachmentTarget = target) {
  const { uploadId } = await start(content, { name, target: scope });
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
  it('holds an update only while unsubmitted uploads are current or a claim is in progress', async () => {
    const { uploadId } = await start(Buffer.alloc(0));
    expect(store.hasPendingUploads()).toBe(true);
    store.finish(device, uploadId);
    expect(store.hasPendingUploads()).toBe(true);
    const expiry = Date.now() + 30 * 60_000;
    expect(store.hasPendingUploads(expiry)).toBe(false);
    await store.withVerified(device, target, '', [uploadId], false, publish => {
      publish();
      expect(store.hasPendingUploads(expiry)).toBe(true);
    });
    expect(store.hasPendingUploads()).toBe(false);
    const next = await start(Buffer.alloc(0));
    expect(store.hasPendingUploads()).toBe(true);
    store.cancel(device, next.uploadId);
    expect(store.hasPendingUploads()).toBe(false);
  });

  it('rejects incomplete, out-of-order and oversized chunks and can resume after a lost receipt', async () => {
    const bytes = randomBytes(ATTACHMENT_CHUNK_BYTES + 155);
    const { uploadId } = await start(bytes);
    const head = bytes.subarray(0, ATTACHMENT_CHUNK_BYTES).toString('base64url');
    expect(() => store.write(device, uploadId, 1, head)).toThrow(/位置/);
    expect(() => store.write(device, uploadId, 0, '!!!!')).toThrow(/数据/);
    expect(() => store.write(device, uploadId, 0, bytes.toString('base64url'))).toThrow(/大小/);
    store.write(device, uploadId, 0, head);
    expect(() => store.write(device, uploadId, 0, head)).toThrow(/位置/);
    expect(() => store.finish(device, uploadId)).toThrow(/尚未/);
    await expect(start(bytes, { resumeId: uploadId, name: 'other' })).rejects.toThrow(/不匹配/);
    const resume = await start(bytes, { resumeId: uploadId });
    expect(resume).toEqual({ uploadId, offset: ATTACHMENT_CHUNK_BYTES });
    store.write(device, uploadId, resume.offset, bytes.subarray(resume.offset).toString('base64url'));
    const file = store.finish(device, uploadId);
    expect(fs.existsSync(file.path)).toBe(false);
    expect(store.finish(device, uploadId)).toEqual(file);
    expect((await start(bytes, { resumeId: uploadId })).offset).toBe(bytes.length);
    const result = await store.claim(device, target, '查看文件', [uploadId], false);
    expect(splitAttachmentPrompt(result.message)).toMatchObject({ text: '查看文件', files: [{ name: file.name, size: bytes.length }] });
    expect(result.images).toBeUndefined();
    expect(fs.readFileSync(file.path).equals(bytes)).toBe(true);
    await expect(store.claim(device, target, 'reuse', [uploadId], false)).rejects.toThrow(/失效/);
    store.cancel(device, uploadId);
    expect(fs.existsSync(file.path)).toBe(true);
  });

  it('rejects invalid metadata before allocating files', async () => {
    const empty = Buffer.alloc(0);
    for (const name of ['..', '/tmp/file', '../pi', 'a\\b', 'NUL.txt', 'test.', 'a:b', 'test\nname', '中文'.repeat(40)]) {
      await expect(start(empty, { name })).rejects.toThrow();
    }
    for (const size of [-1, 2.5, NaN, ATTACHMENT_FILE_BYTES + 1]) await expect(start(empty, { size })).rejects.toThrow();
    await expect(start(empty, { sha256: 'bad' })).rejects.toThrow(/校验/);
    expect(fs.existsSync(store.root)).toBe(false);
  });

  it('keeps duplicate names separate, including empty files and cancelled uploads', async () => {
    const a = await prepare(Buffer.alloc(0), '同名.txt');
    const b = await prepare(Buffer.from('second'), '同名.txt');
    expect(a.path).not.toBe(b.path);
    store.cancel(device, b.uploadId);
    expect(fs.existsSync(b.path)).toBe(false);
    expect(fs.readdirSync(store.root)).toHaveLength(1);
    expect(splitAttachmentPrompt((await store.claim(device, target, '', [a.uploadId], false)).message).files).toHaveLength(1);
  });

  it('binds each upload to its device and chat, even if the workspace ID is the same string', async () => {
    const content = Buffer.from('private');
    const { uploadId } = await start(content);
    expect(() => store.write('another', uploadId, 0, content.toString('base64url'))).toThrow();
    store.write(device, uploadId, 0, content.toString('base64url'));
    expect(() => store.finish('another', uploadId)).toThrow();
    store.finish(device, uploadId);
    store.cancel('another', uploadId);
    expect(fs.readdirSync(store.root)).toHaveLength(1);
    await expect(store.claim('another', target, 'wrong owner', [uploadId], false)).rejects.toThrow();
    await expect(store.claim(device, { workspaceId: 'other' }, '', [uploadId], false)).rejects.toThrow();
    await expect(store.claim(device, { sessionId: 'first' }, '', [uploadId], false)).rejects.toThrow();
    await expect(store.claim(device, target, '', [uploadId, uploadId], false)).rejects.toThrow();
    expect((await store.claim(device, target, '', [uploadId], false)).message).toContain('实验');
  });

  it('rejects a digest mismatch or a write failure and cleans the partial file', async () => {
    const bytes = Buffer.from('actual');
    const { uploadId } = await start(bytes, { sha256: '0'.repeat(64) });
    store.write(device, uploadId, 0, bytes.toString('base64url'));
    expect(() => store.finish(device, uploadId)).toThrow(/校验/);
    expect(fs.readdirSync(store.root)).toHaveLength(0);
    const { uploadId: next } = await start(bytes);
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => store.write(device, next, 0, bytes.toString('base64url'))).toThrow(/disk full/);
    expect(fs.readdirSync(store.root)).toHaveLength(0);
  });

  it('detects images by content, enforces the Pi policy and keeps base64 out of the text', async () => {
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const scope = { sessionId: 'session' };
    const file = await prepare(bytes, '截图.bin', scope);
    const other = await prepare(Buffer.from('not an image'), 'other.png', scope);
    const ids = [file.uploadId, other.uploadId];
    await expect(store.claim(device, scope, '检查', ids, true)).rejects.toThrow(/已禁用/);
    const result = await store.claim(device, scope, '检查', ids, false);
    expect(result.images).toEqual([{ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' }]);
    expect(result.message).not.toContain('iVBOR');
    expect(result.message).not.toContain('"uploadId"');
    expect(splitAttachmentPrompt(result.message).files.map(f => f.name)).toEqual(['截图.bin', 'other.png']);
  });

  it('honors a change in image policy during setup and allows retry after re-enabling images', async () => {
    const image = await prepare(Buffer.from('89504e470d0a1a0a', 'hex'), 'screen.png');
    const ids = [image.uploadId];
    let blocked = false;
    await expect(store.withVerified(device, target, 'read', ids, () => blocked, publish => {
      blocked = true;
      return publish();
    })).rejects.toThrow(/已禁用/);
    expect(fs.existsSync(image.path)).toBe(false);
    blocked = false;
    const sent = await store.withVerified(device, target, 'read', ids, () => blocked, publish => publish());
    expect(sent.images).toHaveLength(1);
    expect(fs.existsSync(image.path)).toBe(true);
  });

  it('detects an image even when the header is split across chunks', async () => {
    const content = Buffer.from('89504e470d0a1a0a', 'hex');
    const { uploadId } = await start(content);
    for (let n = 0; n < content.length; ++n) {
      store.write(device, uploadId, n, content.subarray(n, n + 1).toString('base64url'));
    }
    expect(store.finish(device, uploadId).imageType).toBe('image/png');
  });

  it('can issue a fresh session-specific reference after restart without duplicating the file', async () => {
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const upload = await prepare(image, 'screenshot');
    const first = await store.claim(device, target, 'check', [upload.uploadId], false);
    store.stop();
    store = new AttachmentStore(root);
    store.start();
    const [copy] = (await store.retained.restore(device, 'fork', first.message, true))!;
    expect(store.hasPendingUploads()).toBe(true);
    expect(store.hasPendingUploads(Date.now() + 30 * 60_000)).toBe(false);
    expect(copy?.uploadId).not.toBe(upload.uploadId);
    expect(copy?.path).toBe(upload.path);
    const ids = [copy!.uploadId];
    const scope = { sessionId: 'fork' };
    await expect(store.claim('another', scope, '', ids, false)).rejects.toThrow();
    await expect(store.claim(device, target, '', ids, false)).rejects.toThrow();
    await expect(store.claim(device, scope, '', ids, true)).rejects.toThrow(/禁用/);
    expect((await store.claim(device, scope, 'again', ids, false)).images).toEqual(first.images);
    expect(store.hasPendingUploads()).toBe(false);
    store.cancel(device, ids[0]!);
    await expect(store.claim(device, scope, '', ids, false)).rejects.toThrow();
    expect(fs.readFileSync(upload.path)).toEqual(image);
    expect(fs.readdirSync(store.root)).toHaveLength(1);
  });

  it('rejects forged history paths, missing or changed files and swapped upload directories', async () => {
    const upload = await prepare(Buffer.from('original'), 'report.txt');
    const { message } = await store.claim(device, target, '', [upload.uploadId], false);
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

  it('rejects equal-size changes after upload and lets the client restart from zero', async () => {
    const bytes = Buffer.from('original');
    const upload = await prepare(bytes, 'report.txt');
    const staged = path.join(store.root, 'incoming-' + path.basename(path.dirname(upload.path)), upload.name);
    fs.writeFileSync(staged, 'modified');
    await expect(store.claim(device, target, '', [upload.uploadId], false)).rejects.toThrow(/改变/);
    expect(fs.existsSync(upload.path)).toBe(false);
    const retry = await start(bytes, { name: upload.name, resumeId: upload.uploadId });
    expect(retry.uploadId).not.toBe(upload.uploadId);
    expect(retry.offset).toBe(0);
  });

  it('checks the original file again when sending a restored attachment', async () => {
    const upload = await prepare(Buffer.from('original'), 'report.txt');
    const first = await store.claim(device, target, '', [upload.uploadId], false);
    const [copy] = (await store.retained.restore(device, 'fork', first.message, true))!;
    fs.writeFileSync(upload.path, 'modified');
    await expect(store.claim(device, { sessionId: 'fork' }, '', [copy!.uploadId], false))
      .rejects.toThrow(/改变/);
    expect(fs.readFileSync(upload.path, 'utf8')).toBe('modified');
  });

  it('expires publication callbacks after return and rechecks cancellation while resolving the target', async () => {
    const uploaded = await prepare(Buffer.from('defer publication'), 'wait.txt');
    const ids = [uploaded.uploadId];
    const publish = await store.withVerified(device, target, 'read', ids, false, submit => submit);
    expect(publish).toThrow(/过期/);
    await expect(store.withVerified(device, target, 'read', ids, false, async submit => {
      await Promise.resolve();
      store.cancel(device, uploaded.uploadId);
      return submit();
    })).rejects.toThrow(/失效/);
    expect(fs.existsSync(uploaded.path)).toBe(false);
  });

  it('rejects overlapping claims and aborts the entire batch if cancelled while checking', async () => {
    const first = await prepare(randomBytes(256 * 1024), 'first');
    const second = await prepare(Buffer.from('second'), 'second');
    const sending = store.claim(device, target, '', [first.uploadId, second.uploadId], false);
    await expect(store.claim(device, target, '', [first.uploadId], false)).rejects.toThrow(/正在发送/);
    store.cancel(device, second.uploadId);
    await expect(sending).rejects.toThrow();
    expect(fs.existsSync(first.path)).toBe(false);
    expect(fs.existsSync(second.path)).toBe(false);
    await store.claim(device, target, '', [first.uploadId], false);
    expect(fs.existsSync(first.path)).toBe(true);
  });

  it('rechecks an earlier file if replaced while verifying a later file', async () => {
    const first = await prepare(Buffer.from('original'), 'first');
    const second = await prepare(randomBytes(256 * 1024), 'second');
    const staged = path.join(store.root, 'incoming-' + path.basename(path.dirname(first.path)), first.name);
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (file, ...args) => {
      if (path.basename(String(file)) === second.name && fs.existsSync(staged)) {
        fs.renameSync(staged, staged + '.old');
        fs.writeFileSync(staged, 'modified');
      }
      return open(file, ...args);
    });
    await expect(store.claim(device, target, '', [first.uploadId, second.uploadId], false)).rejects.toThrow(/改变/);
    expect(fs.existsSync(first.path)).toBe(false);
    expect(fs.existsSync(second.path)).toBe(false);
    await store.claim(device, target, '', [second.uploadId], false);
    expect(fs.existsSync(second.path)).toBe(true);
  });

  it('never follows a replaced attachment root when saving or removing files', async () => {
    const upload = await prepare(Buffer.from('file'), 'note');
    const moved = path.join(root, 'moved');
    fs.renameSync(store.root, moved);
    fs.symlinkSync(moved, store.root, 'junction');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(store.claim(device, target, '', [upload.uploadId], false)).rejects.toThrow();
    await expect(start(Buffer.from('x'))).rejects.toThrow(/目录/);
    await store.sweep(Date.now() + 31 * 60_000);
    expect(fs.readdirSync(moved)).toHaveLength(1);
    expect(fs.existsSync(upload.path)).toBe(false);
  });

  function reserve(size: number, expired = false) {
    const timestamp = Date.now() - (expired ? (ATTACHMENT_RETENTION_DAYS + 1) * 86_400_000 : 0);
    const name = [timestamp, size, randomBytes(18).toString('base64url')].join('-');
    const dir = path.join(store.root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  it('discards only the removed target, including drafts waiting for cleanup', async () => {
    reserve(600_000_000, true);
    reserve(600_000_000, true);
    const cleanup = store.sweep();
    const waiting = start(Buffer.from('a'));
    const other = start(Buffer.from('b'), { target: { sessionId: target.workspaceId } });
    store.discardTarget(target);
    await expect(waiting).rejects.toThrow(/已移除/);
    await expect(other).resolves.toMatchObject({ offset: 0 });
    await cleanup;
    expect(fs.readdirSync(store.root)).toHaveLength(1);
    await expect(start(Buffer.from('new'))).resolves.toMatchObject({ offset: 0 });
  });

  it('retires only matching session handles and leaves published files available to forks', async () => {
    const upload = await prepare(Buffer.from('source'), 'source.txt');
    const first = await store.claim(device, target, 'read', [upload.uploadId], false);
    const [original] = (await store.retained.restore(device, 'old', first.message, true))!;
    const [fork] = (await store.retained.restore(device, 'copy', first.message, true))!;
    store.discardTarget({ sessionId: 'old' });
    expect(store.retained.get(original!.uploadId)).toBeUndefined();
    expect(store.retained.get(fork!.uploadId)?.file.path).toBe(upload.path);
    expect(fs.readFileSync(upload.path, 'utf8')).toBe('source');
  });

  it('shares one sweep and preserves quota for uploads that arrive between batches', async () => {
    const quota = 1024 ** 3;
    reserve(900_000_000);
    reserve(quota - 900_000_000 - 2);
    const old = reserve(1, true);
    const cleanup = store.sweep();
    expect(store.sweep()).toBe(cleanup);
    const first = await prepare(Buffer.from('a'), 'one.txt');
    expect(fs.existsSync(old)).toBe(true);
    const second = await prepare(Buffer.from('b'), 'two.txt');
    expect(fs.existsSync(old)).toBe(false);
    await expect(start(Buffer.from('c'))).rejects.toThrow(/存储已满/);
    await store.claim(device, target, '', [first.uploadId, second.uploadId], false);
    expect(fs.readFileSync(first.path, 'utf8')).toBe('a');
    expect(fs.readFileSync(second.path, 'utf8')).toBe('b');
  });

  it('cancels queued removals and waiting uploads when the Host stops', async () => {
    const old = reserve(600_000_000, true);
    reserve(600_000_000, true);
    const cleanup = store.sweep();
    const waiting = start(Buffer.from('a'));
    store.stop();
    await expect(waiting).rejects.toThrow(/已停止/);
    await cleanup;
    expect(fs.existsSync(old)).toBe(true);
    store.start();
    await store.sweep();
    expect(fs.readdirSync(store.root)).toHaveLength(0);
  });

  it('rechecks the attachment root after yielding before removing any files', async () => {
    const old = reserve(1, true);
    const cleanup = store.sweep();
    fs.renameSync(store.root, path.join(root, 'saved'));
    fs.mkdirSync(old, { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await cleanup;
    expect(warn).toHaveBeenCalled();
    expect(fs.existsSync(old)).toBe(true);
  });

  it('expires pending files first and cleans only managed directories after restart', async () => {
    const a = await prepare(Buffer.from('a'), 'keep.txt');
    const b = await prepare(Buffer.from('b'), 'unused.txt');
    await store.claim(device, target, 'test', [a.uploadId], false);
    const unmanaged = path.join(store.root, 'other');
    fs.mkdirSync(unmanaged);
    await store.sweep(Date.now() + 31 * 60_000);
    expect(fs.existsSync(a.path)).toBe(true);
    expect(fs.existsSync(b.path)).toBe(false);
    expect(fs.readdirSync(store.root)).toHaveLength(2);
    store.stop();
    store = new AttachmentStore(root);
    await store.sweep(Date.now() + ATTACHMENT_RETENTION_DAYS * 86_400_000 + 1);
    expect(fs.existsSync(a.path)).toBe(false);
    expect(fs.existsSync(unmanaged)).toBe(true);
  });
});
