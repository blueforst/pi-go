import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AttachmentFile } from '@pi-go/protocol';

const CHUNK_BYTES = 128 * 1024;

export function checkAttachmentDir(dir: string) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('附件目录已改变，请检查附件目录');
  return stat;
}

function sameFile(a: fs.Stats, b: fs.Stats) {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Hash the actual file before handing its path to Pi. Bound the amount read
 * even if it grows while open. Only images being sent need a full buffer. */
export async function verifyAttachmentFile(
  root: string, dir: string, file: AttachmentFile, expected: string, captureImage = false
) {
  const local = path.join(dir, file.name);
  const current = () => {
    checkAttachmentDir(root);
    checkAttachmentDir(dir);
    return fs.lstatSync(local);
  };
  const before = current();
  if (!before.isFile() || before.size !== file.size) throw new Error('File changed');
  const image = captureImage && file.imageType ? Buffer.allocUnsafe(file.size) : undefined;
  const chunk = image ?? Buffer.allocUnsafe(Math.min(CHUNK_BYTES, file.size));
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const handle = await fs.promises.open(local, flags);
  try {
    if (!sameFile(before, await handle.stat())) throw new Error('File replaced');
    const hash = createHash('sha256');
    for (let offset = 0; offset < file.size;) {
      const start = image ? offset : 0;
      const length = Math.min(CHUNK_BYTES, file.size - offset);
      const { bytesRead } = await handle.read(chunk, start, length, offset);
      if (!bytesRead) throw new Error('Incomplete file');
      hash.update(chunk.subarray(start, start + bytesRead));
      offset += bytesRead;
    }
    if (hash.digest('hex') !== expected) throw new Error('File changed');
  } finally {
    await handle.close();
  }
  // Recheck previously read entries before committing a multi-file batch.
  const check = () => {
    if (!sameFile(before, current())) throw new Error('File replaced');
  };
  check();
  return { check, image };
}
