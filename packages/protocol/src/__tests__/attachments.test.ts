import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_BATCH_BYTES, ATTACHMENT_COUNT, ATTACHMENT_FILE_BYTES,
  attachmentImageType, attachmentLimitError, attachmentPrompt, attachmentSummary, splitAttachmentPrompt
} from '../attachments.js';
import { bytesToBase64Url } from '../encoding.js';

it('encodes just the chunk view without padding with and without native base64', () => {
  const bytes = new Uint8Array([0, 251, 255, 255, 0]);
  for (const [length, expected] of [[1, '-w'], [2, '-_8'], [3, '-___']] as const) {
    const view = bytes.subarray(1, 1 + length);
    Object.defineProperty(view, 'toBase64', { value: undefined, configurable: true });
    expect(bytesToBase64Url(view)).toBe(expected);
    Object.defineProperty(view, 'toBase64', { value(options: unknown) {
      expect(options).toEqual({ alphabet: 'base64url', omitPadding: true });
      return Buffer.from(this).toString('base64url');
    } });
    expect(bytesToBase64Url(view)).toBe(expected);
  }
});

it('recognizes the same image signatures from a header or an entire byte view', () => {
  for (const [header, type] of [
    ['\x89PNG\r\n\x1a\n', 'image/png'], ['\xff\xd8\xff', 'image/jpeg'],
    ['GIF87a', 'image/gif'], ['GIF89a', 'image/gif'], ['RIFF\0\0\0\0WEBP', 'image/webp']
  ] as const) {
    const view = new Uint8Array(Buffer.from('!' + header + 'payload', 'latin1')).subarray(1);
    expect(attachmentImageType(view)).toBe(type);
    expect(attachmentImageType(view.subarray(0, header.length))).toBe(type);
    expect(attachmentImageType(view.subarray(0, header.length - 1))).toBeUndefined();
  }
  expect(attachmentImageType(Buffer.from('RIFFabcdWAVE'))).toBeUndefined();
});

describe('structured prompts', () => {
  const files = [
    { name: '图片 #1.jpg', path: 'C:\\用户 1\\图片 #1.jpg', size: 32, imageType: 'image/jpeg' },
    { name: 'LICENSE', path: '/data/LICENSE', size: 0 }
  ] as const;
  it('round-trips only file metadata and summarizes file-only prompts', () => {
    const input = 'a'.repeat(100_000);
    const text = attachmentPrompt(input, files);
    expect(splitAttachmentPrompt(text)).toEqual({ text: input, files });
    expect(attachmentSummary(text)).toBe(input);
    expect(attachmentSummary(attachmentPrompt('', files))).toBe('图片 #1.jpg、LICENSE');
    expect(attachmentPrompt('plain', [])).toBe('plain');
  });

  it('leaves malformed suffixes visible and avoids decoding an unbounded list', () => {
    const suffix = attachmentPrompt('', files);
    for (const text of [
      'inline ' + suffix, suffix + '\ninvalid', suffix.replace('image/jpeg', 'unknown'),
      suffix.replace('32', '-1'), suffix.replace('LICENSE', '../other'),
      suffix + '\n{}'.repeat(100_000)
    ]) {
      expect(splitAttachmentPrompt(text)).toEqual({ text, files: [] });
      expect(attachmentSummary(text)).toBe(text);
    }
  });

  it('permits arbitrary extensions but enforces cross-platform names and aggregate size', () => {
    const file = { name: '文档.bin.001', size: ATTACHMENT_FILE_BYTES };
    expect(attachmentLimitError([file, file])).toBeNull();
    expect(attachmentLimitError([file, file, { ...file, size: 1 }])).toMatch(/总大小/);
    expect(ATTACHMENT_BATCH_BYTES).toBe(2 * ATTACHMENT_FILE_BYTES);
    expect(attachmentLimitError(Array(ATTACHMENT_COUNT + 1).fill({ ...file, size: 0 }))).toMatch(/最多/);
    for (const invalid of ['..', 'folder/data', 'dir\\file', 'CON.txt', 'NUL', 'bad\nname']) {
      expect(attachmentLimitError([{ ...file, name: invalid }])).toMatch(/文件名/);
    }
  });
});
