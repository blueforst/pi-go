import {
  ATTACHMENT_CHUNK_BYTES, ATTACHMENT_IMAGE_BYTES, attachmentLimitError, bytesToBase64Url, bytesToHex, sha256Hex,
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

async function readFile(file: File) {
  try {
    const data = await file.arrayBuffer();
    if (data.byteLength !== file.size) throw new Error();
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

/** Read one bounded file at a time. Wait for each receipt before sending the
 * next chunk so large files cannot saturate the chat WebSocket send buffer. */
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
    const { uploadId } = progress;
    let offset = progress.offset;
    if (!uploadId || !Number.isSafeInteger(offset) || offset < 0 || offset > size) throw new Error('宿主机返回了无效的上传进度');
    if (signal.aborted) {
      if (transport.isConnected && transport.targetHostId === hostId) {
        void transport.rpc({ method: 'attachments.cancel', params: { uploadId } }).catch(() => {});
      }
      throw new Error('上传已取消');
    }
    handles.set(item, uploadId);
    completedFiles.delete(item);
    check();
    report(offset);
    while (offset < size) {
      check();
      const length = Math.min(ATTACHMENT_CHUNK_BYTES, size - offset);
      const data = bytesToBase64Url(new Uint8Array(buffer, offset, length));
      const ack = await transport.rpc<AttachmentProgress>({ method: 'attachments.write', params: { uploadId, offset, data } });
      check();
      if (ack.uploadId !== uploadId || ack.offset !== offset + length) throw new Error('附件上传位置不匹配，请重试');
      offset = ack.offset;
      report(offset);
    }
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
    if (images > ATTACHMENT_IMAGE_BYTES) throw new Error(`图片合计最多 ${ATTACHMENT_IMAGE_BYTES / 1024 / 1024} MB，请压缩或分开发送`);
    result.push(receipt);
    completed += receipt.size;
  }
  return result;
}
