import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyAttachmentFile } from './attachment-file.js';
import {
  ATTACHMENT_RETENTION_DAYS, splitAttachmentPrompt, type AttachmentFile, type AttachmentReceipt
} from '@pi-go/protocol';

export const MANAGED_DIR = /^(incoming-)?(\d{13})-(\d{1,9})-([\w-]{24})$/;
export const RETENTION_MS = ATTACHMENT_RETENTION_DAYS * 86_400_000;
const MAX_REFERENCES = 512;

interface Retained {
  dir: string;
  expected: string;
  file: AttachmentReceipt;
  target: string;
  owner: string;
  expires: number;
  pendingSince?: number;
  fd: null;
}

// Keep the upload digest outside the Pi transcript. A companion record moves
// and expires together with the random, private directory containing the file.
function receiptName(id: string, name: string) {
  const meta = '.pi-go-' + id + '.json';
  return name.toLowerCase() === meta.toLowerCase() ? meta + '.meta' : meta;
}

export function saveAttachmentRecord(dir: string, file: AttachmentReceipt, sha256: string) {
  const { name, imageType } = file;
  fs.writeFileSync(path.join(dir, receiptName(file.uploadId, name)), JSON.stringify({ name, imageType, sha256 }),
    { mode: 0o600, flag: 'wx' });
}

/** Rewind/fork may grant a reference to an already committed file. Never open
 * a supplied path. Resolve only Host-generated keys under our own directory,
 * match the original record, and issue fresh device- and session-bound IDs. */
export class RetainedAttachments {
  private readonly references = new Map<string, Retained>();

  constructor(private readonly root: string) {}

  clear() { this.references.clear(); }
  hasPendingSince(since: number, now: number): boolean {
    for (const item of this.references.values()) {
      if (item.pendingSince !== undefined && item.pendingSince > since && item.expires > now) return true;
    }
    return false;
  }
  submitted(id: string) {
    const item = this.references.get(id);
    if (item) item.pendingSince = undefined;
  }
  discardTarget(key: string) {
    for (const [id, item] of this.references) if (item.target === key) this.references.delete(id);
  }
  sweep(now: number) {
    for (const [key, item] of this.references) if (item.expires <= now) this.references.delete(key);
  }
  cancel(owner: string, id: string) {
    if (this.references.get(id)?.owner === owner) this.references.delete(id);
  }
  get(id: string) {
    const item = this.references.get(id);
    if (item && item.expires <= Date.now()) this.references.delete(id);
    return this.references.get(id);
  }

  async restore(owner: string, sessionId: string, message: string, required: boolean): Promise<AttachmentReceipt[] | undefined> {
    const { files } = splitAttachmentPrompt(message);
    if (!files.length) return;
    try {
      const items: Retained[] = [];
      for (const file of files) items.push(await this.verify(file, owner, sessionId));
      for (const item of items) {
        if (this.references.size >= MAX_REFERENCES) this.references.delete(this.references.keys().next().value!);
        this.references.set(item.file.uploadId, item);
      }
      return items.map(item => item.file);
    } catch {
      // Editing is still useful after expiry. Regeneration must not remove
      // the old turn when we already know its input cannot be reconstructed.
      if (required) throw new Error('原附件已过期或已改变，已保留原对话。请重新选择文件后再发送');
      return [];
    }
  }

  private async verify(file: AttachmentFile, owner: string, sessionId: string): Promise<Retained> {
    const key = path.basename(path.dirname(file.path));
    const match = MANAGED_DIR.exec(key);
    if (!match || match[1] || Number(match[3]) !== file.size) throw new Error('Unknown attachment');
    const expires = Number(match[2]) + RETENTION_MS;
    const dir = path.join(this.root, key);
    const local = path.join(dir, file.name);
    if (file.path !== local || expires <= Date.now() || !fs.lstatSync(this.root).isDirectory() ||
        !fs.lstatSync(dir).isDirectory()) throw new Error('Invalid attachment directory');
    const meta = path.join(dir, receiptName(match[4]!, file.name));
    const stat = fs.lstatSync(meta);
    if (!stat.isFile() || stat.size > 1024) throw new Error('No upload record');
    const record = JSON.parse(fs.readFileSync(meta, 'utf8'));
    if (file.name !== record.name || file.imageType !== record.imageType ||
        typeof record.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.sha256)) throw new Error('Invalid upload record');
    await verifyAttachmentFile(this.root, dir, file, record.sha256);
    const uploadId = 'ref-' + randomBytes(18).toString('base64url');
    return {
      dir, owner, expires, pendingSince: Date.now(), target: 'session:' + sessionId, expected: record.sha256, fd: null,
      file: { uploadId, name: file.name, path: local, size: file.size, imageType: record.imageType }
    };
  }
}
