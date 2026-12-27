import { createHash, randomBytes, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { checkAttachmentDir, verifyAttachmentFile } from './attachment-file.js';
import { MANAGED_DIR, RETENTION_MS, RetainedAttachments, saveAttachmentRecord } from './retained-attachments.js';
import {
  ATTACHMENT_BATCH_BYTES, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_COUNT, ATTACHMENT_HEADER_BYTES,
  attachmentImageLimitError, attachmentImageType, attachmentLimitError, attachmentPrompt,
  type AttachmentProgress, type AttachmentReceipt,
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
  private readonly waitingForSpace = new Set<{ target: string; removed: boolean }>();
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

  // Upload IDs and restored draft references only exist in this process.
  // An abandoned draft must not hold a rolling update indefinitely.
  hasPendingUploads(now = Date.now()): boolean {
    if (this.claiming.size || this.waitingForSpace.size) return true;
    for (const upload of this.pending.values()) if (now - upload.touched < PENDING_MS) return true;
    return this.retained.hasPendingSince(now - PENDING_MS, now);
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
      const waiting = { target, removed: false };
      this.waitingForSpace.add(waiting);
      try {
        await this.cleanup;
      } finally {
        this.waitingForSpace.delete(waiting);
      }
      if (generation !== this.generation) throw new Error('宿主机已停止，请重新上传');
      if (waiting.removed) throw new Error('附件所属的会话或工作区已移除');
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
    if (offset < ATTACHMENT_HEADER_BYTES) {
      upload.head = Buffer.concat([upload.head, bytes.subarray(0, ATTACHMENT_HEADER_BYTES - offset)]);
    }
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
        upload.file.imageType = attachmentImageType(upload.head);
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

  /** Deletion affects every device. Retire only unpublished uploads and
   * handles for this destination. Published files can be shared by forks. */
  discardTarget(target: AttachmentTarget) {
    const key = attachmentTargetKey(target);
    for (const waiter of this.waitingForSpace) if (waiter.target === key) waiter.removed = true;
    for (const upload of this.pending.values()) if (upload.target === key) this.drop(upload);
    this.retained.discardTarget(key);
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
    const imageError = attachmentImageLimitError(pictures.reduce((n, f) => n + f.size, 0));
    if (imageError) throw new Error(imageError);
    return { uploads, files };
  }

  /** Check rewind inputs without consuming the handles for the next prompt. */
  validate(owner: string, target: AttachmentTarget, ids: string[], blockImages: boolean) {
    this.select(owner, target, ids, blockImages);
  }

  claim(
    owner: string, target: AttachmentTarget, text: string, ids: string[], blockImages: boolean
  ): Promise<AttachmentMessage> {
    return this.withVerified(owner, target, text, ids, blockImages, publish => publish());
  }

  /** The caller can resolve the destination after the slow file reads.
   * Publication stays synchronous and is valid only inside this callback. */
  async withVerified<T>(
    owner: string, target: AttachmentTarget, text: string, ids: string[], blockImages: boolean | (() => boolean),
    use: (publish: () => AttachmentMessage) => T | Promise<T>
  ): Promise<T> {
    const select = () => this.select(owner, target, ids, typeof blockImages === 'function' ? blockImages() : blockImages);
    const { uploads, files } = select();
    if (ids.some(id => this.claiming.has(id))) throw new Error('附件正在发送，请稍后重试');
    for (const id of ids) this.claiming.add(id);
    let available = true;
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
      return await use(() => {
        if (!available) throw new Error('附件校验已过期，请重新发送');
        available = false;
        // A cancellation, expiry or file replacement may have occurred
        // during verification or session lookup.
        select();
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
        for (const id of ids) {
          if (!this.pending.delete(id)) this.retained.submitted(id);
        }
        return { message: attachmentPrompt(text, files), ...(images.length ? { images } : {}) };
      });
    } finally {
      available = false;
      for (const id of ids) this.claiming.delete(id);
    }
  }
}
