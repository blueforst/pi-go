// One base64url-encoded chunk fits in one encrypted 240 KiB plaintext frame.
export const ATTACHMENT_CHUNK_BYTES = 144 * 1024;
export const ATTACHMENT_FILE_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_BATCH_BYTES = 40 * 1024 * 1024;
export const ATTACHMENT_IMAGE_BYTES = 12 * 1024 * 1024;
export const ATTACHMENT_HEADER_BYTES = 12;
export const ATTACHMENT_COUNT = 8;
export const ATTACHMENT_RETENTION_DAYS = 7;

export type AttachmentTarget = { workspaceId: string; sessionId?: never } | { sessionId: string; workspaceId?: never };
export type AttachmentStart = {
  name: string;
  size: number;
  sha256: string;
  target: AttachmentTarget;
  /** Resume a specific transfer after losing the connection or a chunk receipt. */
  resumeId?: string;
};

export interface AttachmentProgress {
  uploadId: string;
  offset: number;
}

export interface AttachmentFile {
  name: string;
  path: string;
  size: number;
  imageType?: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
}

export interface AttachmentReceipt extends AttachmentFile {
  uploadId: string;
}

/** Same byte signatures on both sides. File extensions and browser MIME
 * types can be missing or inaccurate, especially after drag and drop. */
export function attachmentImageType(head: Uint8Array): AttachmentFile['imageType'] {
  const header = String.fromCharCode(...head.subarray(0, ATTACHMENT_HEADER_BYTES));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(header)) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
}

export function attachmentImageLimitError(bytes: number): string | null {
  return bytes > ATTACHMENT_IMAGE_BYTES
    ? `图片合计最多 ${ATTACHMENT_IMAGE_BYTES / 1024 / 1024} MB，请压缩或分开发送` : null;
}

export type AttachmentRequest =
  | { id: string; method: 'attachments.begin'; params: AttachmentStart }
  | { id: string; method: 'attachments.write'; params: { uploadId: string; offset: number; data: string } }
  | { id: string; method: 'attachments.finish' | 'attachments.cancel'; params: { uploadId: string } };

export function attachmentNameError(name: string): string | null {
  if (typeof name !== 'string' || !name.trim() || /[. ]$/.test(name) || /[\x00-\x1f\x7f<>:"/\\|?*]/.test(name)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    return '文件名不可用，请重命名后再添加';
  }
  return new TextEncoder().encode(name).length > 180 ? '文件名太长，请重命名后再添加' : null;
}

export function attachmentLimitError(files: readonly { name: string; size: number }[]): string | null {
  if (files.length > ATTACHMENT_COUNT) return `每条消息最多添加 ${ATTACHMENT_COUNT} 个附件`;
  let total = 0;
  for (const file of files) {
    const nameError = attachmentNameError(file.name);
    if (nameError) return nameError;
    if (!Number.isSafeInteger(file.size) || file.size < 0) return '无法识别附件大小';
    if (file.size > ATTACHMENT_FILE_BYTES) return `单个附件不能超过 ${ATTACHMENT_FILE_BYTES / 1024 / 1024} MB`;
    total += file.size;
  }
  if (total > ATTACHMENT_BATCH_BYTES) return `附件总大小不能超过 ${ATTACHMENT_BATCH_BYTES / 1024 / 1024} MB`;
  return null;
}

// A Pi transcript stores user text and optional images. Keep paths readable
// by local tools and carry file metadata across history loads and other clients.
// Parsing this suffix is for display only. The Host never opens paths from text.
const ATTACHMENT_MARKER = '[Pi-Go 附件 · 宿主机路径]\n';
const MAX_SUFFIX_LENGTH = 64 * 1024;

export function attachmentPrompt(text: string, files: readonly AttachmentFile[]): string {
  if (!files.length) return text;
  const rows = files.map(({ name, path, size, imageType }) => JSON.stringify({ name, path, size, imageType }));
  return (text ? text + '\n\n' : '') + ATTACHMENT_MARKER + rows.join('\n');
}

export function splitAttachmentPrompt(text: string): { text: string; files: AttachmentFile[] } {
  const plain = { text, files: [] };
  // This parser runs on user-controlled history, including multi-MB prompts.
  const offset = Math.max(0, text.length - MAX_SUFFIX_LENGTH);
  const index = text.slice(offset).lastIndexOf(ATTACHMENT_MARKER);
  const start = offset + index;
  if (index < 0 || (start > 0 && !text.endsWith('\n\n', start))) return plain;
  const rows = text.slice(start + ATTACHMENT_MARKER.length).trimEnd().split('\n', ATTACHMENT_COUNT + 1);
  if (rows.length > ATTACHMENT_COUNT) return plain;
  try {
    const files = rows.map(row => JSON.parse(row) as AttachmentFile);
    if (!files.every(file => file && typeof file.path === 'string' && file.path &&
      !/[\x00-\x1f]/.test(file.path) && typeof file.name === 'string' &&
      (file.imageType === undefined || (typeof file.imageType === 'string' && /^image\/(jpeg|png|webp|gif)$/.test(file.imageType))))) return plain;
    if (attachmentLimitError(files)) return plain;
    return { text: text.slice(0, start).trimEnd(), files };
  } catch {
    return plain;
  }
}

/** Human-readable user text for titles, previews and clipboard actions. */
export function attachmentSummary(message: string): string {
  const { text, files } = splitAttachmentPrompt(message);
  return text || files.map(file => file.name).join('、');
}
