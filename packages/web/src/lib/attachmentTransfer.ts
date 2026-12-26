import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_HEADER_BYTES, ATTACHMENT_IMAGE_BYTES, attachmentImageLimitError,
  attachmentImageType, attachmentLimitError, bytesToBase64Url, bytesToHex, sha256Hex,
  type AttachmentProgress, type AttachmentReceipt, type AttachmentTarget
} from '@pi-go/protocol';
import type { PiGoTransport } from './transport';

type Transport = Pick<PiGoTransport, 'rpc' | 'isConnected' | 'targetHostId'> &
  Partial<Pick<PiGoTransport, 'hasUnconfirmedUpload'>>;

export interface LocalAttachment {
  readonly key: number;
  readonly file: File | AttachmentReceipt;
}

export interface UploadProgress {
  name: string;
  index: number;
  sent: number;
  total: number;
}

// Transfer handles stay in memory for manual retry. Removing a draft releases
// its handle, and a File selected again is always a separate upload.
const handles = new WeakMap<LocalAttachment, string>();
const completedFiles = new WeakMap<LocalAttachment, AttachmentReceipt>();

export function discardUploads(transport: Transport, hostId: string, files: readonly LocalAttachment[]) {
  for (const item of files) {
    const uploadId = 'uploadId' in item.file ? item.file.uploadId : handles.get(item);
    handles.delete(item);
    completedFiles.delete(item);
    if (!uploadId || !transport.isConnected || transport.targetHostId !== hostId) continue;
    void transport.rpc({ method: 'attachments.cancel', params: { uploadId } }, { timeoutMs: 5000 }).catch(() => {});
  }
}

interface TransferOptions {
  transport: Transport;
  hostId: string;
  target: AttachmentTarget;
  text?: string;
  files: readonly LocalAttachment[];
  signal: AbortSignal;
  onProgress: (progress: UploadProgress) => void;
}

async function readFile(file: File, limit = file.size) {
  try {
    const data = await (limit < file.size ? file.slice(0, limit) : file).arrayBuffer();
    if (data.byteLength !== Math.min(limit, file.size)) throw new Error();
    return data;
  } catch {
    throw new Error(`无法读取「${file.name}」，请重新选择文件`);
  }
}

async function digest(buffer: ArrayBuffer) {
  if (globalThis.crypto?.subtle) {
    return bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buffer)));
  }
  // Some LAN deployments use an HTTP origin without SubtleCrypto.
  return sha256Hex(new Uint8Array(buffer));
}

// A write fits in one frame. Even on a slow connection keep less than 1 MiB
// of encoded attachment data queued on the same WebSocket as chat traffic.
const MAX_PENDING_WRITES = 4;
const PIPELINE_AFTER_MS = 25;

async function writeChunks(
  transport: Transport, buffer: ArrayBuffer, { uploadId, offset }: AttachmentProgress,
  check: () => void, report: (offset: number) => void
) {
  // The WebSocket delivers writes in order and the Host appends
  // synchronously. Wait for replies in offset order even if one is late.
  const size = buffer.byteLength;
  let failed = false;
  const write = async (start: number, end: number) => {
    try {
      check();
      const data = bytesToBase64Url(new Uint8Array(buffer, start, end - start));
      const response = transport.rpc<AttachmentProgress>({
        method: 'attachments.write', params: { uploadId, offset: start, data }
      });
      const sent = performance.now();
      const ack = await response;
      if (ack.uploadId !== uploadId || ack.offset !== end) throw new Error('附件上传位置不匹配，请重试');
      return { end, delayed: performance.now() - sent >= PIPELINE_AFTER_MS };
    } catch (error) {
      // Observe every rejection, including later replies after cancellation.
      failed = true;
      return { error };
    }
  };
  const pending: ReturnType<typeof write>[] = [];
  let next = offset;
  let windowSize = 1;
  while (offset < size) {
    check();
    while (!failed && next < size && pending.length < windowSize) {
      const end = Math.min(size, next + ATTACHMENT_CHUNK_BYTES);
      pending.push(write(next, end));
      next = end;
    }
    const ack = await pending.shift()!;
    check();
    if ('error' in ack) throw ack.error;
    offset = ack.end;
    report(offset);
    // Avoid bursts of encoding and rendering on fast local connections.
    windowSize = ack.delayed ? Math.min(windowSize + 1, MAX_PENDING_WRITES) : 1;
  }
}

/** Read one bounded file at a time. Resume from the Host's confirmed offset. */
export async function uploadAttachments(options: TransferOptions): Promise<AttachmentReceipt[]> {
  const { transport, hostId, target, files, signal, onProgress } = options;
  const problem = attachmentLimitError(files.map(item => item.file));
  if (problem) throw new Error(problem);
  function check() {
    if (signal.aborted) throw new Error('上传已取消');
    if (!transport.isConnected || hostId !== transport.targetHostId) throw new Error('连接已断开，请重连后继续上传');
  }

  check();
  const cached = files.map(item => 'uploadId' in item.file ? item.file : completedFiles.get(item));
  if (cached.every((r): r is AttachmentReceipt => !!r) &&
      transport.hasUnconfirmedUpload?.(target, options.text ?? '', cached.map(r => r.uploadId))) {
    // The delivery layer will check the operation before allowing a write.
    return cached;
  }
  const total = files.reduce((n, item) => n + item.file.size, 0);
  // Check only batches that could exceed the image allowance. Read at
  // most 12 bytes per file before hashing or opening any remote uploads.
  if (total > ATTACHMENT_IMAGE_BYTES) {
    onProgress({ index: 0, name: files[0]!.file.name, sent: 0, total });
    const sizes = await Promise.all(files.map(async ({ file }) => {
      const image = 'uploadId' in file ? file.imageType
        : attachmentImageType(new Uint8Array(await readFile(file, ATTACHMENT_HEADER_BYTES)));
      return image ? file.size : 0;
    }));
    check();
    const error = attachmentImageLimitError(sizes.reduce((a, b) => a + b, 0));
    if (error) throw new Error(error);
  }
  const result: AttachmentReceipt[] = [];
  let completed = 0;
  let images = 0;
  async function uploadOne(item: LocalAttachment, index: number) {
    check();
    const { name, size } = item.file;
    const report = (offset: number) => onProgress({ name, index, sent: completed + offset, total });
    if ('uploadId' in item.file) {
      report(size);
      return item.file;
    }
    report(0);
    const buffer = await readFile(item.file);
    check();
    const sha256 = await digest(buffer);
    check();
    const resumeId = handles.get(item);
    const progress = await transport.rpc<AttachmentProgress>({
      method: 'attachments.begin', params: { target, name, size, sha256, ...(resumeId ? { resumeId } : {}) }
    });
    const { uploadId, offset } = progress;
    if (!uploadId || !Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new Error('宿主机返回了无效的上传进度');
    if (signal.aborted) {
      // A late resume reply may refer to the same draft already being
      // retried. Explicit removal/cancel releases known handles separately.
      if (uploadId !== resumeId && transport.isConnected && transport.targetHostId === hostId) {
        void transport.rpc({ method: 'attachments.cancel', params: { uploadId } }).catch(() => {});
      }
      throw new Error('上传已取消');
    }
    handles.set(item, uploadId);
    completedFiles.delete(item);
    check();
    report(offset);
    await writeChunks(transport, buffer, progress, check, report);
    check();
    const receipt = await transport.rpc<AttachmentReceipt>({ method: 'attachments.finish', params: { uploadId } });
    check();
    if (receipt.uploadId !== uploadId || receipt.name !== name || receipt.size !== size || !receipt.path) {
      throw new Error('附件与宿主机接收结果不匹配');
    }
    completedFiles.set(item, receipt);
    return receipt;
  }
  for (const [index, item] of files.entries()) {
    const receipt = await uploadOne(item, index);
    if (receipt.imageType) images += receipt.size;
    const imageError = attachmentImageLimitError(images);
    if (imageError) throw new Error(imageError);
    result.push(receipt);
    completed += receipt.size;
  }
  return result;
}
