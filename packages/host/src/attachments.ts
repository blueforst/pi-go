import { createHash, randomBytes, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { checkAttachmentDir, verifyAttachmentFile } from './attachment-file.js';
import { MANAGED_DIR, RETENTION_MS, RetainedAttachments, saveAttachmentRecord } from './retained-attachments.js';
import {
  ATTACHMENT_BATCH_BYTES, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_COUNT, ATTACHMENT_IMAGE_BYTES,
  attachmentLimitError, attachmentPrompt,
  type AttachmentFile, type AttachmentProgress, type AttachmentReceipt,
  type AttachmentStart, type AttachmentTarget
} from '@pi-go/protocol';

const PENDING_MS = 30 * 60_000;
const MAX_STORAGE = 1024 * 1024 * 1024;
const MAX_FILES = 4096;

export function attachmentTargetKey(target: AttachmentTarget): string {
  if (target && typeof target.sessionId === 'string' && target.sessionId && target.workspaceId === undefined) {
    return 'session:' + target.sessionId;
  }
  if (target && typeof target.workspaceId === 'string' && target.workspaceId && target.sessionId === undefined) {
    return 'workspace:' + target.workspaceId;
  }
  throw new Error('请先选择附件所属的工作区或会话');
}

function imageType(head: Buffer): AttachmentFile['imageType'] {
  if (head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(head.toString('latin1', 0, 6))) return 'image/gif';
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

interface Upload {
  owner: string;
  target: string;
  file: AttachmentReceipt;
  dir: string;
  expected: string;
  hash: Hash;
  head: Buffer;
  offset: number;
  touched: number;
  fd: number | null;
}

interface PiImage {
  type: 'image';
  mimeType: string;
  data: string;
}

export interface AttachmentMessage {
  message: string;
  images?: PiImage[];
}

/** A device may reference only its own verified uploads for this exact target.
 * Local paths are always constructed here. The Relay only sees encrypted frames. */
export class AttachmentStore {
  readonly root: string;
  readonly retained: RetainedAttachments;
  private readonly pending = new Map<string, Upload>();
  private readonly claiming = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private reserved = 0;
  private count = 0;
  private ready = false;
  private cleanup?: Promise<void>;
  private generation = 0;

  constructor(configDir: string) {
    this.root = path.resolve(configDir, 'attachments');
    this.retained = new RetainedAttachments(this.root);
  }

  start() {
    if (this.timer) return;
    if (fs.existsSync(this.root)) this.sweep();
    this.timer = setInterval(() => this.sweep(), 5 * 60_000);
    this.timer.unref();
  }

  stop() {
    this.generation++;
    this.cleanup = undefined;
    this.ready = false;
    clearInterval(this.timer);
    this.timer = undefined;
    this.retained.clear();
    for (const upload of this.pending.values()) this.drop(upload);
  }

  sweep(now = Date.now()): Promise<void> {
    if (this.cleanup) return this.cleanup;
    this.retained.sweep(now);
    for (const upload of this.pending.values()) {
      if (now - upload.touched < PENDING_MS) continue;
      // A partially published batch has already lost its incoming- prefix.
      if (upload.dir === path.dirname(upload.file.path)) this.drop(upload);
      else this.release(upload);
    }
    let names: string[];
    let root: fs.Stats | undefined;
    try {
      root = checkAttachmentDir(this.root);
      names = fs.readdirSync(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.ready = false;
        console.warn('[pi-go] 无法读取附件目录', String(error));
        return Promise.resolve();
      }
      names = [];
    }
    let reserved = 0;
    let count = 0;
    const expired: { name: string; size: number }[] = [];
    for (const name of names) {
      const match = MANAGED_DIR.exec(name);
      if (!match) continue;
      const size = Number(match[3]);
      if (now - Number(match[2]) >= (match[1] ? PENDING_MS : RETENTION_MS) && !this.pending.has(match[4]!)) {
        expired.push({ name, size });
      }
      reserved += size;
      count++;
    }
    this.reserved = reserved;
    this.count = count;
    this.ready = true;
    if (!root || !expired.length) return Promise.resolve();
    // Account for the whole snapshot before yielding. Uploads and cancels
    // between slices then adjust the same totals as successful removals.
    const generation = this.generation;
    this.cleanup = this.removeExpired(root, expired, generation).catch(error => {
      if (generation !== this.generation) return;
      this.ready = false;
      console.warn('[pi-go] 无法读取附件目录', String(error));
    }).finally(() => {
      if (generation === this.generation) this.cleanup = undefined;
    });
    return this.cleanup;
  }

  private async removeExpired(root: fs.Stats, expired: { name: string; size: number }[], generation: number) {
    let deadline = 0;
    for (const { name, size } of expired) {
      if (performance.now() >= deadline) {
        await yieldToHost();
        if (generation !== this.generation) return;
        const current = checkAttachmentDir(this.root);
        if (current.dev !== root.dev || current.ino !== root.ino) throw new Error('附件目录已改变');
        deadline = performance.now() + 4;
      }
      try {
        fs.rmSync(path.join(this.root, name), { recursive: true, force: true });
        this.reserved -= size;
        this.count--;
      } catch (error) {
        console.warn('[pi-go] 无法清理过期附件', String(error));
      }
    }
  }

  private get(owner: string, id: string) {
    const upload = this.pending.get(id);
    if (!upload || upload.owner !== owner) throw new Error('附件不存在或已失效，请重新上传');
    return upload;
  }

  private release(upload: Upload) {
    this.pending.delete(upload.file.uploadId);
    if (upload.fd !== null) {
      try { fs.closeSync(upload.fd); } catch { /* already closed */ }
      upload.fd = null;
    }
  }

  private drop(upload: Upload) {
    this.release(upload);
    try {
      checkAttachmentDir(this.root);
      fs.rmSync(upload.dir, { recursive: true, force: true });
      this.reserved -= upload.file.size;
      this.count--;
    } catch (error) {
      console.warn('[pi-go] 无法清理临时附件', String(error));
    }
  }

  private full(size: number) {
    return this.count >= MAX_FILES || this.reserved + size > MAX_STORAGE;
  }

  async begin(owner: string, params: AttachmentStart): Promise<AttachmentProgress> {
    const { name, size, sha256, resumeId } = params;
    const target = attachmentTargetKey(params.target);
    const problem = attachmentLimitError([params]);
    if (problem) throw new Error(problem);
    if (typeof sha256 !== 'string' || !/^[\da-f]{64}$/.test(sha256)) throw new Error('附件校验信息无效');
    if (resumeId && this.pending.has(resumeId)) {
      const prev = this.get(owner, resumeId);
      if (prev.target !== target || prev.expected !== sha256 || prev.file.name !== name || prev.file.size !== size) {
        throw new Error('附件与上次上传不匹配');
      }
      prev.touched = Date.now();
      return { uploadId: resumeId, offset: prev.offset };
    }
    if (!this.ready) this.sweep();
    if (this.cleanup && this.full(size)) {
      const generation = this.generation;
      await this.cleanup;
      if (generation !== this.generation) throw new Error('宿主机已停止，请重新上传');
    }
    if (!this.ready || this.full(size)) {
      throw new Error('宿主机附件存储已满或不可用，请检查附件目录');
    }
    const own = [...this.pending.values()].filter(u => u.owner === owner);
    if (this.pending.size >= 64 || own.length >= ATTACHMENT_COUNT * 2 ||
        own.reduce((n, u) => n + u.file.size, size) > ATTACHMENT_BATCH_BYTES * 2) {
      throw new Error('待发送的附件过多，请先完成或取消其他上传');
    }

    const uploadId = randomBytes(18).toString('base64url');
    const storageKey = `${Date.now()}-${size}-${uploadId}`;
    const dir = path.join(this.root, 'incoming-' + storageKey);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    checkAttachmentDir(this.root);
    fs.mkdirSync(dir, { mode: 0o700 });
    // Publish the final name only when a prompt has claimed this upload.
    const file = { uploadId, name, size, path: path.join(this.root, storageKey, name) };
    let fd: number;
    try {
      fd = fs.openSync(path.join(dir, name), 'wx', 0o600);
    } catch (err) {
      fs.rmdirSync(dir);
      throw err;
    }
    this.reserved += size;
    this.count++;
    this.pending.set(uploadId, {
      owner, target, file, dir, expected: sha256, hash: createHash('sha256'),
      fd, offset: 0, head: Buffer.alloc(0), touched: Date.now()
    });
    return { uploadId, offset: 0 };
  }

  write(owner: string, id: string, offset: number, data: string): AttachmentProgress {
    const upload = this.get(owner, id);
    if (upload.fd === null || upload.offset !== offset) throw new Error('附件上传位置不匹配，请重试');
    if (typeof data !== 'string' || !data || data.length > ATTACHMENT_CHUNK_BYTES / 3 * 4) {
      throw new Error('附件分块大小无效');
    }
    const bytes = Buffer.from(data, 'base64url');
    if (bytes.toString('base64url') !== data || offset + bytes.length > upload.file.size) {
      throw new Error('附件数据不完整或超出文件大小');
    }
    try {
      fs.writeFileSync(upload.fd, bytes);
    } catch (err) {
      this.drop(upload);
      throw err;
    }
    if (offset < 12) upload.head = Buffer.concat([upload.head, bytes.subarray(0, 12 - offset)]);
    upload.hash.update(bytes);
    upload.offset += bytes.length;
    upload.touched = Date.now();
    return { uploadId: id, offset: upload.offset };
  }

  finish(owner: string, id: string): AttachmentReceipt {
    const upload = this.get(owner, id);
    if (upload.offset !== upload.file.size) throw new Error('附件尚未上传完成');
    if (upload.fd !== null) {
      try {
        fs.closeSync(upload.fd);
        upload.fd = null;
        if (upload.hash.digest('hex') !== upload.expected) throw new Error('附件校验失败，请重新上传');
        upload.file.imageType = imageType(upload.head);
        checkAttachmentDir(this.root);
        checkAttachmentDir(upload.dir);
        saveAttachmentRecord(upload.dir, upload.file, upload.expected);
      } catch (err) {
        this.drop(upload);
        throw err;
      }
    }
    upload.touched = Date.now();
    return upload.file;
  }

  cancel(owner: string, id: string) {
    this.retained.cancel(owner, id);
    const upload = this.pending.get(id);
    if (upload?.owner === owner) this.drop(upload);
    return { ok: true };
  }

  private select(owner: string, target: AttachmentTarget, ids: string[], blockImages: boolean) {
    if (!Array.isArray(ids) || !ids.length || ids.length > ATTACHMENT_COUNT || new Set(ids).size !== ids.length) {
      throw new Error('无效或重复的附件');
    }
    const key = attachmentTargetKey(target);
    const uploads = ids.map(id => {
      const upload = this.retained.get(id) ?? this.get(owner, id);
      if (upload.owner !== owner || upload.target !== key || upload.fd !== null) {
        throw new Error('附件尚未完成或属于另一个会话');
      }
      return upload;
    });
    const files = uploads.map(u => u.file);
    const error = attachmentLimitError(files);
    if (error) throw new Error(error);
    const pictures = files.filter(file => file.imageType);
    if (pictures.length && blockImages) throw new Error('宿主机已禁用图片输入，请先在 Pi 设置中启用或移除图片');
    if (pictures.reduce((n, f) => n + f.size, 0) > ATTACHMENT_IMAGE_BYTES) {
      throw new Error(`一条消息中的图片不能超过 ${ATTACHMENT_IMAGE_BYTES / 1024 / 1024} MB`);
    }
    return { uploads, files };
  }

  /** Validate before spawning Pi, but keep the upload resumable while model
   * and thinking settings are being applied. Claim rechecks ownership. */
  validate(owner: string, target: AttachmentTarget, ids: string[], blockImages: boolean) {
    this.select(owner, target, ids, blockImages);
  }

  async claim(
    owner: string, target: AttachmentTarget, text: string, ids: string[], blockImages: boolean
  ): Promise<AttachmentMessage> {
    const { uploads, files } = this.select(owner, target, ids, blockImages);
    if (ids.some(id => this.claiming.has(id))) throw new Error('附件正在发送，请稍后重试');
    for (const id of ids) this.claiming.add(id);
    try {
      const images: PiImage[] = [];
      const checks: (() => void)[] = [];
      const changed = (id: string) => {
        // A retry must upload a fresh copy. Cancelling a restored reference
        // only retires its handle, never the original conversation's file.
        this.cancel(owner, id);
        return new Error('附件已改变或无法读取，请重新上传');
      };
      for (const { file, expected, dir } of uploads) {
        const verified = await verifyAttachmentFile(this.root, dir, file, expected, true)
          .catch(() => { throw changed(file.uploadId); });
        checks.push(() => {
          try { verified.check(); } catch { throw changed(file.uploadId); }
        });
        if (file.imageType && verified.image) {
          images.push({ type: 'image', data: verified.image.toString('base64'), mimeType: file.imageType });
        }
      }
      // An upload may have been cancelled or expired during the async reads.
      // From here to publication there must be no more async gaps.
      this.select(owner, target, ids, blockImages);
      for (const check of checks) check();
      for (const upload of uploads) {
        const finalDir = path.dirname(upload.file.path);
        // If a previous attempt failed midway, already moved files still
        // belong to this pending batch and can be retried or cancelled.
        if (upload.dir !== finalDir) {
          fs.renameSync(upload.dir, finalDir);
          upload.dir = finalDir;
        }
      }
      for (const id of ids) this.pending.delete(id);
      return { message: attachmentPrompt(text, files), ...(images.length ? { images } : {}) };
    } finally {
      for (const id of ids) this.claiming.delete(id);
    }
  }
}
